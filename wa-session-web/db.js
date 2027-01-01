import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DB_PATH = process.env.DB_PATH || "./data/sessions.db";
fs.mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    owner_key_hash TEXT NOT NULL,
    phone_masked TEXT NOT NULL,
    encrypted_bundle TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_key_hash);
`);

function getMasterKey() {
  const hex = process.env.SESSION_ENC_KEY_HEX || "";
  const key = Buffer.from(hex, "hex");
  if (key.length !== 32) {
    throw new Error("SESSION_ENC_KEY_HEX must be a 64-char hex string (32 bytes)");
  }
  return key;
}

export function hashApiKey(apiKey) {
  return crypto.createHash("sha256").update(apiKey, "utf8").digest("hex");
}

export function maskPhone(digits) {
  if (digits.length <= 4) return "****";
  return `${digits.slice(0, 3)}***${digits.slice(-2)}`;
}

export function encryptBundle(plaintext) {
  const key = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64url");
}

export function decryptBundle(token) {
  const key = getMasterKey();
  const buf = Buffer.from(token, "base64url");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

const insertStmt = db.prepare(`
  INSERT INTO sessions (session_id, owner_key_hash, phone_masked, encrypted_bundle)
  VALUES (?, ?, ?, ?)
`);

const listStmt = db.prepare(`
  SELECT session_id, phone_masked, status, created_at, last_used_at
  FROM sessions
  WHERE owner_key_hash = ?
  ORDER BY created_at DESC
`);

const getOwnedStmt = db.prepare(`
  SELECT session_id, owner_key_hash, phone_masked, encrypted_bundle, status, created_at, last_used_at
  FROM sessions
  WHERE session_id = ? AND owner_key_hash = ?
`);

const touchStmt = db.prepare(`
  UPDATE sessions SET last_used_at = datetime('now') WHERE session_id = ?
`);

const revokeStmt = db.prepare(`
  UPDATE sessions SET status = 'revoked'
  WHERE session_id = ? AND owner_key_hash = ?
`);

export function saveSession({ ownerKey, phoneDigits, bundleObj }) {
  const sessionId = `wa_sess_${crypto.randomBytes(18).toString("hex")}`;
  const ownerHash = hashApiKey(ownerKey);
  const encrypted = encryptBundle(JSON.stringify(bundleObj));
  insertStmt.run(sessionId, ownerHash, maskPhone(phoneDigits), encrypted);
  return sessionId;
}

export function listSessions(ownerKey) {
  return listStmt.all(hashApiKey(ownerKey));
}

export function getSessionBundle(ownerKey, sessionId) {
  const row = getOwnedStmt.get(sessionId, hashApiKey(ownerKey));
  if (!row || row.status !== "active") return null;
  touchStmt.run(sessionId);
  return {
    sessionId: row.session_id,
    phoneMasked: row.phone_masked,
    createdAt: row.created_at,
    bundle: JSON.parse(decryptBundle(row.encrypted_bundle)),
  };
}

export function revokeSession(ownerKey, sessionId) {
  const res = revokeStmt.run(sessionId, hashApiKey(ownerKey));
  return res.changes > 0;
}
