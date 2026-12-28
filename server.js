import express from 'express';
import { rateLimit } from 'express-rate-limit';
import QRCode from 'qrcode';
import { makeWASocket, useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import pino from 'pino';
import zlib from 'node:zlib';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const sessions = new Map();
const TTL_MS = Number(process.env.SESSION_TTL_MS || 12 * 60 * 1000);
const MAX_ACTIVE = Number(process.env.MAX_ACTIVE_PAIRINGS || 10);
const appOrigin = process.env.APP_ORIGIN || '';

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '8kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (appOrigin && req.headers.origin === appOrigin) {
    res.setHeader('Access-Control-Allow-Origin', appOrigin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return res.sendStatus(204);
  }
  next();
});
app.use(express.static(path.join(process.cwd(), 'public'), { maxAge: '1h' }));

const createLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many pairing requests. Please wait and try again.' } });
const pollLimit = rateLimit({ windowMs: 60 * 1000, limit: 90, standardHeaders: 'draft-7', legacyHeaders: false });

function normalizePhone(value) {
  const phone = String(value || '').replace(/[^0-9]/g, '');
  if (phone.length < 8 || phone.length > 15 || phone.startsWith('0')) return null;
  return phone;
}
function makeId() { return crypto.randomBytes(18).toString('hex'); }
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function getSession(req) {
  const id = req.params.id;
  const token = req.get('authorization')?.replace(/^Bearer\s+/i, '') || req.query.token;
  const item = sessions.get(id);
  if (!item || !token || !safeEqual(token, item.token)) return null;
  return item;
}
function exportSage1(authDir) {
  const files = {};
  for (const name of fs.readdirSync(authDir)) {
    if (!/^[a-zA-Z0-9._-]+\.json$/.test(name)) continue;
    const fullPath = path.join(authDir, name);
    if (fs.statSync(fullPath).isFile()) files[name] = fs.readFileSync(fullPath).toString('base64');
  }
  if (!files['creds.json']) throw new Error('creds.json is missing; authentication is not ready to export.');
  const payload = Buffer.from(JSON.stringify({ version: 1, files }));
  return 'SAGE1:' + zlib.gzipSync(payload, { level: 9 }).toString('base64url');
}
async function dispose(item) {
  if (item.timer) clearTimeout(item.timer);
  try { item.sock?.end?.(new Error('Pairing session closed')); } catch {}
  try { await fs.promises.rm(item.authDir, { recursive: true, force: true }); } catch {}
  sessions.delete(item.id);
}
function scheduleExpiry(item) {
  item.timer = setTimeout(() => dispose(item), TTL_MS);
  item.timer.unref?.();
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'SAGE-BOT LINK', version: '1.0.0' }));

app.post('/api/pair', createLimit, async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'Enter your full WhatsApp number with country code, digits only. Do not include a leading local zero.' });
  if (sessions.size >= MAX_ACTIVE) return res.status(503).json({ error: 'The linking service is busy. Please try again shortly.' });

  const id = makeId();
  const token = makeId() + makeId();
  const authDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sage-link-'));
  const item = { id, token, phone, authDir, status: 'starting', code: null, qr: null, session: null, error: null, createdAt: Date.now(), retrieved: false, sock: null, timer: null };
  sessions.set(id, item);
  scheduleExpiry(item);
  res.status(202).json({ id, token, expiresInSeconds: Math.floor(TTL_MS / 1000) });

  try {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const sock = makeWASocket({ auth: state, printQRInTerminal: false, logger: pino({ level: 'silent' }) });
    item.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async (update) => {
      try {
        if (update.qr) {
          item.qr = await QRCode.toDataURL(update.qr, { margin: 1, width: 260, color: { dark: '#15120d', light: '#ffffff' } });
          if (item.status === 'starting') item.status = 'qr';
        }
        if (update.connection === 'open') {
          item.status = 'connected';
          item.qr = null;
          item.code = null;
          // Allow Baileys a moment to flush the final credential/key writes.
          setTimeout(() => {
            try { item.session = exportSage1(authDir); item.status = 'ready'; }
            catch (err) { item.status = 'error'; item.error = err.message; }
          }, 1200);
        }
        if (update.connection === 'close' && item.status !== 'ready' && item.status !== 'error') {
          const statusCode = new Boom(update.lastDisconnect?.error)?.output?.statusCode;
          item.status = 'error';
          item.error = statusCode === DisconnectReason.loggedOut ? 'WhatsApp logged out this connection. Start a new pairing.' : 'WhatsApp connection closed before pairing completed. Start a new pairing.';
        }
      } catch (err) { item.status = 'error'; item.error = 'Could not process the WhatsApp connection update.'; }
    });

    if (typeof sock.requestPairingCode === 'function') {
      const code = await sock.requestPairingCode(phone);
      item.code = String(code).match(/.{1,4}/g)?.join('-') || String(code);
      item.status = 'waiting';
    } else {
      item.status = 'qr';
      item.error = 'This Baileys build does not expose pairing-code support. Use the QR code instead.';
    }
  } catch (err) {
    item.status = 'error';
    item.error = /bitbucket|git|repository|install/i.test(err.message) ? 'WhatsApp connection could not start. Check the Baileys dependency and server logs.' : 'Could not start pairing. Please try again.';
  }
});

app.get('/api/pair/:id', pollLimit, (req, res) => {
  const item = getSession(req);
  if (!item) return res.status(404).json({ error: 'Pairing request not found or expired.' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: item.status, code: item.code, qr: item.qr, error: item.error, expiresInSeconds: Math.max(0, Math.ceil((item.createdAt + TTL_MS - Date.now()) / 1000)) });
});

app.post('/api/pair/:id/session', pollLimit, async (req, res) => {
  const item = getSession(req);
  if (!item) return res.status(404).json({ error: 'Pairing request not found or expired.' });
  if (item.status !== 'ready' || !item.session) return res.status(409).json({ error: 'Your WhatsApp connection is not ready yet.' });
  if (item.retrieved) return res.status(410).json({ error: 'This session has already been retrieved. Start a new pairing if you need another one.' });
  item.retrieved = true;
  const session = item.session;
  res.setHeader('Cache-Control', 'no-store');
  res.json({ session, format: 'SAGE1', warning: 'Treat this as a password. Anyone with this session may access your linked WhatsApp account.' });
  // Keep the socket briefly after export, then remove temporary credentials.
  setTimeout(() => dispose(item), 30000).unref?.();
});

app.use((err, _req, res, _next) => {
  console.error('[SAGE-BOT LINK] Request error:', err?.message || 'unknown');
  res.status(500).json({ error: 'An unexpected server error occurred.' });
});

const server = app.listen(PORT, HOST, () => console.log(`SAGE-BOT LINK listening on ${HOST}:${PORT}`));
process.on('SIGTERM', () => { server.close(); for (const item of sessions.values()) dispose(item); });
process.on('SIGINT', () => { server.close(); for (const item of sessions.values()) dispose(item); });
