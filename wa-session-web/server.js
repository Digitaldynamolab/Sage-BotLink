import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import pino from "pino";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import {
  getSessionBundle,
  listSessions,
  revokeSession,
  saveSession,
} from "./db.js";

const app = express();
app.use(express.json());
app.use(express.static(path.resolve("./public")));

const PORT = Number(process.env.PORT || 3000);
const WORK_DIR = path.resolve("./tmp_pairings");
const JOB_TTL_MS = 5 * 60 * 1000;
const logger = pino({ level: "silent" });

const jobs = new Map();
const activeByPhone = new Map();

function normalizePhone(input = "") {
  return String(input).replace(/\D/g, "");
}

function getOwnerKey(req) {
  const key = req.header("x-api-key")?.trim();
  return key && key.length >= 12 ? key : null;
}

function requireOwner(req, res, next) {
  const ownerKey = getOwnerKey(req);
  if (!ownerKey) {
    return res.status(401).json({
      error: "Provide an x-api-key header (at least 12 characters)",
    });
  }
  req.ownerKey = ownerKey;
  next();
}

function emitJob(job, event, payload) {
  job.lastEvent = { event, payload };
  for (const client of job.clients) {
    client.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  }
}

async function cleanupJob(jobId, { keepCompletedMeta = false } = {}) {
  const job = jobs.get(jobId);
  if (!job) return;
  clearTimeout(job.timer);
  job.cancelled = true;
  try {
    job.sock?.end(undefined);
  } catch {}
  await fs.rm(job.authDir, { recursive: true, force: true }).catch(() => {});
  if (activeByPhone.get(job.phone) === jobId) {
    activeByPhone.delete(job.phone);
  }
  if (!keepCompletedMeta) {
    jobs.delete(jobId);
  }
}

async function readAuthBundle(authDir) {
  const files = await fs.readdir(authDir);
  const bundle = {};
  for (const file of files) {
    bundle[file] = await fs.readFile(path.join(authDir, file), "utf8");
  }
  return bundle;
}

async function runPairingSocket(job, { isRetry = false } = {}) {
  const { state, saveCreds } = await useMultiFileAuthState(job.authDir);

  const sock = makeWASocket({
    auth: state,
    logger,
    browser: Browsers.ubuntu("Chrome"),
    markOnlineOnConnect: false,
    printQRInTerminal: false,
  });

  job.sock = sock;
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, qr, lastDisconnect } = update;

    if (qr && !state.creds.registered && !job.codeRequested && !job.cancelled) {
      job.codeRequested = true;
      emitJob(job, "status", { stage: "requesting_code" });
      try {
        const code = await sock.requestPairingCode(job.phone);
        emitJob(job, "pairing_code", { code, phone: job.phone });
      } catch (err) {
        job.codeRequested = false;
        emitJob(job, "error", {
          code: "PAIRING_CODE_REJECTED",
          message: err?.message || "WhatsApp rejected the pairing code request",
        });
      }
    }

    if (connection === "open") {
      try {
        await saveCreds();
        const bundleObj = await readAuthBundle(job.authDir);
        const sessionId = saveSession({
          ownerKey: job.ownerKey,
          phoneDigits: job.phone,
          bundleObj,
        });

        job.completedSessionId = sessionId;
        emitJob(job, "paired", { sessionId });
      } catch (err) {
        emitJob(job, "error", {
          code: "SAVE_FAILED",
          message: err?.message || "Failed to encrypt and save session",
        });
      } finally {
        await cleanupJob(job.id, { keepCompletedMeta: true });
      }
      return;
    }

    if (connection === "close") {
      if (job.cancelled || job.completedSessionId) return;
      const statusCode = lastDisconnect?.error?.output?.statusCode;

      if (statusCode === DisconnectReason.loggedOut) {
        emitJob(job, "error", {
          code: "LOGGED_OUT",
          message: "Account rejected or logged out during linking",
        });
        await cleanupJob(job.id);
        return;
      }

      if (
        !isRetry &&
        (statusCode === 515 || statusCode === DisconnectReason.restartRequired)
      ) {
        emitJob(job, "status", { stage: "restarting_after_approval" });
        await runPairingSocket(job, { isRetry: true });
        return;
      }

      emitJob(job, "error", {
        code: "DISCONNECTED",
        statusCode: statusCode ?? null,
        message: "Pairing socket closed before completion",
      });
      await cleanupJob(job.id);
    }
  });
}

app.post("/api/pair/start", requireOwner, async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({
      error: "Enter country code + phone digits only (no +, spaces, or dashes)",
    });
  }

  if (activeByPhone.has(phone)) {
    return res.status(409).json({
      error: "A pairing attempt is already in progress for this phone number",
    });
  }

  const jobId = crypto.randomUUID();
  const streamToken = crypto.randomBytes(24).toString("hex");
  const authDir = path.join(WORK_DIR, jobId);
  await fs.mkdir(authDir, { recursive: true });

  const job = {
    id: jobId,
    streamToken,
    ownerKey: req.ownerKey,
    phone,
    authDir,
    codeRequested: false,
    cancelled: false,
    completedSessionId: null,
    clients: new Set(),
    lastEvent: { event: "status", payload: { stage: "initializing" } },
    sock: null,
    timer: setTimeout(() => {
      emitJob(job, "error", { code: "TIMEOUT", message: "Pairing expired" });
      cleanupJob(jobId);
    }, JOB_TTL_MS),
  };

  jobs.set(jobId, job);
  activeByPhone.set(phone, jobId);

  runPairingSocket(job).catch((err) => {
    emitJob(job, "error", {
      code: "INIT_FAILED",
      message: err?.message || "Failed to start pairing socket",
    });
    cleanupJob(jobId);
  });

  res.status(202).json({
    jobId,
    streamUrl: `/api/pair/${jobId}/stream?token=${encodeURIComponent(streamToken)}`,
  });
});

// Authenticates using the scoped, short-lived streamToken instead of the main API key
app.get("/api/pair/:jobId/stream", (req, res) => {
  const job = jobs.get(req.params.jobId);
  const token = String(req.query.token || "");

  if (!job || !token || token !== job.streamToken) {
    return res.status(401).json({ error: "Invalid or expired stream token" });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  job.clients.add(res);
  if (job.lastEvent) {
    res.write(
      `event: ${job.lastEvent.event}\ndata: ${JSON.stringify(job.lastEvent.payload)}\n\n`
    );
  }

  req.on("close", () => {
    job.clients.delete(res);
  });
});

app.post("/api/pair/:jobId/cancel", requireOwner, async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.ownerKey !== req.ownerKey) {
    return res.status(404).json({ error: "Pairing job not found" });
  }
  await cleanupJob(job.id);
  res.json({ ok: true });
});

app.get("/api/sessions", requireOwner, (req, res) => {
  res.json({ sessions: listSessions(req.ownerKey) });
});

app.get("/api/sessions/:sessionId/bundle", requireOwner, (req, res) => {
  const data = getSessionBundle(req.ownerKey, req.params.sessionId);
  if (!data) {
    return res.status(404).json({ error: "Session not found or revoked" });
  }
  res.json(data);
});

app.post("/api/sessions/:sessionId/revoke", requireOwner, (req, res) => {
  const ok = revokeSession(req.ownerKey, req.params.sessionId);
  if (!ok) {
    return res.status(404).json({ error: "Session not found" });
  }
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`WA Session Generator running on http://localhost:${PORT}`);
});
