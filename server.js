#!/usr/bin/env node
"use strict";
/**
 * Kost Tracker v3 — aplikasi web untuk pemilik kost (boarding house).
 *
 * Zero npm dependencies: only Node built-ins (http, crypto) + global fetch.
 * Data lives in a Turso (libSQL) database, reached over its HTTP API.
 *
 * v2 adds:
 *   - Multi-kost per owner (one owner, many kost locations/cities)
 *   - Automatic monthly payment generation (per tenant due_day)
 *   - Automatic WhatsApp due-date notifications TO THE OWNER via WAHA or
 *     Fonnte (env WA_PROVIDER; dry-run mode when no provider is configured:
 *     messages are only logged)
 *   - Owner-configurable reminder offset (H-3, H-1, H0, H+1, H+3, custom)
 *
 * v3 adds:
 *   - Automatic WhatsApp due-date reminders TO THE TENANT (per-owner
 *     on/off toggle + own offset list, default H-3 and H-1, plus a
 *     free-text "payment instructions" line included in the message)
 *   - Automatic WhatsApp receipt (kwitansi) to the tenant when a payment
 *     is marked paid — exactly once per payment — plus a printable
 *     receipt page at /payments/:id/receipt
 *   - notifications_log gains recipient ('owner'|'tenant') and kind
 *     ('reminder'|'receipt') columns; uniqueness covers all four keys so
 *     owner alerts, tenant reminders, and receipts dedupe independently
 *
 * v3.1 is a presentation-only pass: an elegant design system (brand mark,
 * sticky header, refined cards/tiles/pills, 44px targets, tasteful empty
 * states, matching printable receipt). No behavior changes.
 *
 * Env vars:
 *   SERVER_PORT or PORT (default 3000; SERVER_PORT is the host-assigned port, e.g. on Botkeep)
 *   TURSO_DATABASE_URL e.g. https://<db>-<org>.turso.io  (libsql:// also works)
 *   TURSO_AUTH_TOKEN   per-database auth token (secret — set on the host only)
 *   ADMIN_WHATSAPP     admin login (WhatsApp number)
 *   ADMIN_PASSWORD     admin password
 *   SESSION_SECRET     secret used to sign session cookies
 *   (A .env file next to server.js is also read at startup, for hosts that
 *   write env vars to .env instead of exporting them; real env vars win.)
 *   WA_PROVIDER        (optional) WhatsApp gateway for automatic owner
 *                      notifications: "waha" or "fonnte". Unset/other =
 *                      dry-run mode (messages are only logged, not sent).
 *   FONNTE_TOKEN       Fonnte device token (when WA_PROVIDER=fonnte).
 *   WAHA_BASE_URL      WAHA server base URL (when WA_PROVIDER=waha),
 *                      e.g. http://localhost:3000 on the WAHA host.
 *   WAHA_API_KEY       WAHA API key (when WA_PROVIDER=waha).
 *   WAHA_SESSION       (optional) WAHA session name, default "default".
 *   CRON_SECRET        (optional) shared secret for POST /internal/run-checks.
 *                      Unset = that endpoint does not exist (404).
 */

const http = require("http");
const crypto = require("crypto");

// Load a local .env file (if present) into process.env — some hosts
// (Botkeep) write environment variables to a .env file in the app directory
// instead of exporting them, and without this the app exits immediately on
// its TURSO check below. Only fills variables that are not already set, so
// real host environment variables always win. Zero dependencies.
try {
  const fs = require("fs");
  const path = require("path");
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      let trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("export ")) trimmed = trimmed.slice(7).trim();
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
         (value.startsWith("'") && value.endsWith("'")))) {
        value = value.slice(1, -1);
      }
      if (key && !(key in process.env)) process.env[key] = value;
    }
  }
} catch {
  // No .env or unreadable — host environment variables still apply.
}

const PORT = parseInt(process.env.SERVER_PORT || process.env.PORT || "3000", 10);
const DB_URL = (process.env.TURSO_DATABASE_URL || "").replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
const DB_TOKEN = process.env.TURSO_AUTH_TOKEN || "";
const ADMIN_WHATSAPP = normalizeWa(process.env.ADMIN_WHATSAPP || "");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const WA_PROVIDER = (process.env.WA_PROVIDER || "").trim().toLowerCase();
const FONNTE_TOKEN = process.env.FONNTE_TOKEN || "";
const WAHA_BASE_URL = (process.env.WAHA_BASE_URL || "").replace(/\/$/, "");
const WAHA_API_KEY = process.env.WAHA_API_KEY || "";
const WAHA_SESSION = process.env.WAHA_SESSION || "default";
const CRON_SECRET = process.env.CRON_SECRET || "";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly tick; the check itself is date-based + deduped

if (!DB_URL || !DB_TOKEN) {
  console.error("TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be set");
  process.exit(1);
}

// Accent colors an owner can pick for a kost (validated server-side).
const KOST_COLORS = ["#e07856", "#1d9d63", "#3e7cb1", "#e0a458", "#8e6cc8", "#d45d7a", "#3aa6a0", "#7a8b5a"];
const OFFSET_PRESETS = [-3, -1, 0, 1, 3];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function normalizeWa(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("0")) d = "62" + d.slice(1);
  else if (d.startsWith("8")) d = "62" + d;
  return d;
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function rp(n) {
  return "Rp" + Number(n || 0).toLocaleString("id-ID");
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

const MONTH_NAMES = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli",
  "Agustus", "September", "Oktober", "November", "Desember"];

function currentPeriod() {
  const d = new Date();
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1);
}

function periodLabel(period) {
  const [y, m] = period.split("-");
  return MONTH_NAMES[parseInt(m, 10) - 1] + " " + y;
}

// Local calendar date of a Date object, as YYYY-MM-DD.
function isoDate(d) {
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
}

function todayISO() {
  return isoDate(new Date());
}

// Add days to a YYYY-MM-DD string (UTC math, immune to local DST).
function addDaysISO(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + days * 86400000);
  return t.getUTCFullYear() + "-" + pad2(t.getUTCMonth() + 1) + "-" + pad2(t.getUTCDate());
}

// Whole days from a to b (b - a), both YYYY-MM-DD.
function diffDaysISO(a, b) {
  const pa = a.split("-").map(Number);
  const pb = b.split("-").map(Number);
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
}

// "2026-12-17" -> "17 Desember 2026"
function dateLabel(iso) {
  if (!iso) return "-";
  const [y, m, d] = iso.split("-").map(Number);
  return d + " " + MONTH_NAMES[m - 1] + " " + y;
}

// Human label for a reminder offset: -1 -> "H-1", 0 -> "H0", 1 -> "H+1"
function offsetLabel(offset) {
  if (offset === 0) return "H0";
  return offset < 0 ? "H" + offset : "H+" + offset;
}

// Payment status presentation for one unpaid/paid row.
function paymentBadge(payStatus, dueDate, today) {
  if (payStatus === "paid") return { cls: "paid", label: "Lunas" };
  if (!dueDate) return { cls: "unpaid", label: "Belum Bayar" };
  const diff = diffDaysISO(today, dueDate);
  if (diff < 0) return { cls: "overdue", label: "Telat " + Math.abs(diff) + " hari" };
  if (diff === 0) return { cls: "duesoon", label: "Jatuh tempo hari ini" };
  if (diff <= 3) return { cls: "duesoon", label: "Tempo " + diff + " hari lagi" };
  return { cls: "pending", label: "Belum Bayar" };
}

function greeting() {
  const h = new Date().getHours();
  if (h < 11) return "Selamat pagi";
  if (h < 15) return "Selamat siang";
  if (h < 19) return "Selamat sore";
  return "Selamat malam";
}

// ---------------------------------------------------------------------------
// libSQL (Turso) HTTP client — pipeline API with parameterized args
// ---------------------------------------------------------------------------

function toArg(v) {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "number") {
    return Number.isInteger(v)
      ? { type: "integer", value: String(v) }
      : { type: "float", value: v };
  }
  return { type: "text", value: String(v) };
}

function fromCell(cell) {
  if (!cell || cell.type === "null") return null;
  if (cell.type === "integer" || cell.type === "float") return Number(cell.value);
  return cell.value;
}

async function dbExecute(sql, args = []) {
  const res = await fetch(DB_URL + "/v2/pipeline", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + DB_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      requests: [
        { type: "execute", stmt: { sql, args: args.map(toArg) } },
        { type: "close" },
      ],
    }),
  });
  if (!res.ok) throw new Error("DB HTTP " + res.status + ": " + (await res.text()).slice(0, 300));
  const data = await res.json();
  const first = data.results && data.results[0];
  if (!first || first.type === "error") {
    throw new Error("DB error: " + JSON.stringify(first && first.error).slice(0, 300));
  }
  const result = first.response.result;
  const cols = result.cols.map((c) => c.name);
  const rows = result.rows.map((row) => {
    const obj = {};
    cols.forEach((name, i) => { obj[name] = fromCell(row[i]); });
    return obj;
  });
  return { rows, affected: result.affected_row_count, lastId: result.last_insert_rowid };
}

async function dbQuery(sql, args = []) {
  const { rows } = await dbExecute(sql, args);
  return rows;
}

// ---------------------------------------------------------------------------
// Password hashing (scrypt + per-user salt, stored as "salt:hash" hex)
// ---------------------------------------------------------------------------

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return salt + ":" + hash;
}

function verifyPassword(password, stored) {
  const parts = String(stored || "").split(":");
  if (parts.length !== 2) return false;
  const [salt, expected] = parts;
  const actual = crypto.scryptSync(password, salt, 64);
  const exp = Buffer.from(expected, "hex");
  return actual.length === exp.length && crypto.timingSafeEqual(actual, exp);
}

// ---------------------------------------------------------------------------
// Signed session cookie (HMAC-SHA256)
// ---------------------------------------------------------------------------

function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return body + "." + sig;
}

function readSession(req) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)kost_session=([^;]+)/);
  if (!match) return null;
  const [body, sig] = decodeURIComponent(match[1]).split(".");
  if (!body || !sig) return null;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function sessionCookie(value) {
  return "kost_session=" + encodeURIComponent(value) +
    "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + Math.floor(SESSION_TTL_MS / 1000);
}

// ---------------------------------------------------------------------------
// Schema migration — idempotent, runs on every startup.
// Safe on a fresh database, on the v1 schema, and when run repeatedly.
// ---------------------------------------------------------------------------

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS owners(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     whatsapp TEXT NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS kosts(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     owner_id INTEGER NOT NULL REFERENCES owners(id),
     name TEXT NOT NULL,
     city TEXT NOT NULL DEFAULT '',
     address TEXT NOT NULL DEFAULT '',
     color TEXT NOT NULL DEFAULT '#e07856',
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS rooms(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     owner_id INTEGER NOT NULL REFERENCES owners(id),
     name TEXT NOT NULL,
     price INTEGER NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS tenants(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     owner_id INTEGER NOT NULL REFERENCES owners(id),
     room_id INTEGER REFERENCES rooms(id),
     name TEXT NOT NULL,
     whatsapp TEXT NOT NULL,
     due_day INTEGER NOT NULL,
     active INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS payments(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     owner_id INTEGER NOT NULL REFERENCES owners(id),
     tenant_id INTEGER NOT NULL REFERENCES tenants(id),
     period TEXT NOT NULL,
     amount INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'unpaid',
     paid_at TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE(tenant_id, period)
   )`,
  `CREATE TABLE IF NOT EXISTS notifications_log(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     owner_id INTEGER NOT NULL REFERENCES owners(id),
     payment_id INTEGER NOT NULL REFERENCES payments(id),
     offset_days INTEGER NOT NULL,
     recipient TEXT NOT NULL DEFAULT 'owner',
     kind TEXT NOT NULL DEFAULT 'reminder',
     status TEXT NOT NULL,
     provider TEXT NOT NULL DEFAULT 'dry_run',
     message TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE(payment_id, offset_days, recipient, kind)
   )`,
];

async function addColumnIfMissing(table, column, ddl) {
  const cols = await dbQuery("PRAGMA table_info(" + table + ")");
  if (!cols.some((c) => c.name === column)) {
    await dbExecute("ALTER TABLE " + table + " ADD COLUMN " + ddl);
  }
}

// v3: notifications_log needs recipient + kind columns AND a uniqueness
// rule covering them — SQLite cannot alter a UNIQUE constraint in place,
// so a pre-v3 table is rebuilt: every existing row is copied across and
// marked recipient='owner', kind='reminder' (all pre-v3 rows are owner
// reminder rows), preserving ids and history exactly. Idempotent: once
// both columns exist this is a no-op.
async function migrateNotificationsLogV3() {
  const cols = await dbQuery("PRAGMA table_info(notifications_log)");
  const hasRecipient = cols.some((c) => c.name === "recipient");
  const hasKind = cols.some((c) => c.name === "kind");
  if (hasRecipient && hasKind) return;
  if (hasRecipient) {
    await addColumnIfMissing("notifications_log", "kind",
      "kind TEXT NOT NULL DEFAULT 'reminder'");
    return;
  }
  await dbExecute("DROP TABLE IF EXISTS notifications_log_v3");
  await dbExecute(
    `CREATE TABLE notifications_log_v3(
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       owner_id INTEGER NOT NULL REFERENCES owners(id),
       payment_id INTEGER NOT NULL REFERENCES payments(id),
       offset_days INTEGER NOT NULL,
       recipient TEXT NOT NULL DEFAULT 'owner',
       kind TEXT NOT NULL DEFAULT 'reminder',
       status TEXT NOT NULL,
       provider TEXT NOT NULL DEFAULT 'dry_run',
       message TEXT NOT NULL,
       created_at TEXT NOT NULL DEFAULT (datetime('now')),
       UNIQUE(payment_id, offset_days, recipient, kind)
     )`);
  await dbExecute(
    `INSERT INTO notifications_log_v3
       (id, owner_id, payment_id, offset_days, recipient, kind, status, provider, message, created_at)
     SELECT id, owner_id, payment_id, offset_days, 'owner', 'reminder',
            status, provider, message, created_at
       FROM notifications_log`);
  await dbExecute("DROP TABLE notifications_log");
  await dbExecute("ALTER TABLE notifications_log_v3 RENAME TO notifications_log");
}

async function migrate() {
  for (const sql of SCHEMA_STATEMENTS) await dbExecute(sql);
  await addColumnIfMissing("rooms", "kost_id", "kost_id INTEGER REFERENCES kosts(id)");
  await addColumnIfMissing("owners", "reminder_offset_days",
    "reminder_offset_days INTEGER NOT NULL DEFAULT -1");
  // v3 owner settings: tenant reminders on/off, tenant reminder offsets
  // (comma-separated day offsets), and free-text payment instructions.
  await addColumnIfMissing("owners", "tenant_reminders_enabled",
    "tenant_reminders_enabled INTEGER NOT NULL DEFAULT 1");
  await addColumnIfMissing("owners", "tenant_reminder_offsets",
    "tenant_reminder_offsets TEXT NOT NULL DEFAULT '-3,-1'");
  await addColumnIfMissing("owners", "payment_info",
    "payment_info TEXT NOT NULL DEFAULT ''");
  await addColumnIfMissing("payments", "due_date", "due_date TEXT");
  await addColumnIfMissing("payments", "paid_at", "paid_at TEXT");
  await addColumnIfMissing("notifications_log", "provider",
    "provider TEXT NOT NULL DEFAULT 'dry_run'");
  await migrateNotificationsLogV3();
  // Backfill due_date for any legacy payment rows that predate the column.
  await dbExecute(
    `UPDATE payments
        SET due_date = period || '-' || printf('%02d',
              (SELECT due_day FROM tenants WHERE tenants.id = payments.tenant_id))
      WHERE due_date IS NULL`);
  await backfillDefaultKosts();
}

// Owners who already had rooms before kosts existed (kost_id IS NULL) get a
// default kost named "Kost Utama" and their loose rooms are assigned to it,
// so no room is ever left orphaned. Idempotent: once assigned, no room has a
// NULL kost_id anymore; a pre-existing "Kost Utama" is reused, not duplicated.
async function backfillDefaultKosts() {
  const owners = await dbQuery(
    "SELECT DISTINCT owner_id FROM rooms WHERE kost_id IS NULL");
  for (const row of owners) {
    const ownerId = row.owner_id;
    const existing = await dbQuery(
      "SELECT id FROM kosts WHERE owner_id = ? AND name = 'Kost Utama' ORDER BY id LIMIT 1",
      [ownerId]);
    let kostId;
    if (existing.length) {
      kostId = existing[0].id;
    } else {
      const ins = await dbExecute(
        "INSERT INTO kosts (owner_id, name, city, address, color) VALUES (?, 'Kost Utama', '', '', ?)",
        [ownerId, KOST_COLORS[0]]);
      kostId = Number(ins.lastId);
    }
    await dbExecute(
      "UPDATE rooms SET kost_id = ? WHERE owner_id = ? AND kost_id IS NULL",
      [kostId, ownerId]);
  }
}

// ---------------------------------------------------------------------------
// Monthly payment generation
// ---------------------------------------------------------------------------

// Ensure a payment row exists for every active tenant (with a room) for the
// given period "YYYY-MM". Amount snapshots the room's current monthly price;
// due_date is the tenant's due_day within that period. Returns rows created.
async function ensurePaymentsForPeriod(ownerId, period) {
  const sql =
    `INSERT OR IGNORE INTO payments (owner_id, tenant_id, period, amount, status, due_date)
     SELECT t.owner_id, t.id, ?, r.price, 'unpaid', ? || '-' || printf('%02d', t.due_day)
       FROM tenants t
       JOIN rooms r ON r.id = t.room_id
      WHERE t.active = 1` + (ownerId ? " AND t.owner_id = ?" : "");
  const args = ownerId ? [period, period, ownerId] : [period, period];
  const { affected } = await dbExecute(sql, args);
  return affected;
}

// ---------------------------------------------------------------------------
// WhatsApp gateway + daily due-date check
//
// Provider is selected by env WA_PROVIDER:
//   "waha"   -> self-hosted WAHA server (WAHA_BASE_URL / WAHA_API_KEY)
//   "fonnte" -> Fonnte cloud API (FONNTE_TOKEN)
//   unset/other, or the chosen provider's credentials are incomplete,
//   -> dry-run mode: messages are logged, never sent.
// ---------------------------------------------------------------------------

function activeWaProvider() {
  if (WA_PROVIDER === "waha" && WAHA_BASE_URL && WAHA_API_KEY) return "waha";
  if (WA_PROVIDER === "fonnte" && FONNTE_TOKEN) return "fonnte";
  return null;
}

async function sendWhatsApp(provider, target, message) {
  if (provider === "waha") {
    const res = await fetch(WAHA_BASE_URL + "/api/sendText", {
      method: "POST",
      headers: {
        "X-Api-Key": WAHA_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        session: WAHA_SESSION,
        chatId: normalizeWa(target) + "@c.us",
        text: message,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error("WAHA send failed: HTTP " + res.status + " " + JSON.stringify(data).slice(0, 200));
    }
    return data;
  }
  if (provider === "fonnte") {
    const res = await fetch("https://api.fonnte.com/send", {
      method: "POST",
      headers: {
        Authorization: FONNTE_TOKEN,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ target: normalizeWa(target), message }).toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.status === false) {
      throw new Error("Fonnte send failed: HTTP " + res.status + " " + JSON.stringify(data).slice(0, 200));
    }
    return data;
  }
  throw new Error("No WhatsApp provider configured");
}

function buildOwnerMessage(row) {
  const offset = row.offset_days;
  let timing;
  if (offset < 0) timing = "akan jatuh tempo " + Math.abs(offset) + " hari lagi (" + offsetLabel(offset) + ")";
  else if (offset === 0) timing = "jatuh tempo HARI INI (" + offsetLabel(offset) + ")";
  else timing = "sudah lewat " + offset + " hari dari jatuh tempo (" + offsetLabel(offset) + ")";
  return (
    "Pengingat pembayaran kost\n" +
    "Halo " + row.owner_name + ", penyewa " + row.tenant_name +
    " (" + (row.kost_name || "Kost") + (row.room_name ? ", " + row.room_name : "") + ") " +
    "belum membayar sewa sebesar " + rp(row.amount) + ".\n" +
    "Jatuh tempo: " + dateLabel(row.due_date) + " — " + timing + ".\n" +
    "— Kost Tracker"
  );
}

// A WhatsApp number is usable when, after normalization, it is an
// Indonesian number: "62" followed by 8–13 digits.
function isValidWaNumber(raw) {
  return /^62\d{8,13}$/.test(normalizeWa(raw));
}

// Parse the owner's tenant-reminder offset list ("-3,-1") into an array of
// unique integers in [-30, 30], ascending. Garbage entries are dropped.
function parseTenantOffsets(raw) {
  const out = [];
  for (const part of String(raw == null ? "" : raw).split(",")) {
    const n = parseInt(part.trim(), 10);
    if (Number.isFinite(n) && n >= -30 && n <= 30 && !out.includes(n)) out.push(n);
  }
  return out.sort((a, b) => a - b);
}

// Send one message through the active gateway (or dry-run log it), then
// record it in notifications_log. `target` may be null/invalid, in which
// case the notification is logged with status "skipped" and nothing is
// sent. Returns the recorded status: sent | dry_run | failed | skipped.
async function deliverNotification({ ownerId, paymentId, offsetDays, recipient, kind, target, message }) {
  const provider = activeWaProvider();
  let status;
  if (!isValidWaNumber(target)) {
    status = "skipped";
    console.log("[notify:skipped] no valid WhatsApp number for payment " + paymentId +
      " (" + recipient + "/" + kind + ")");
  } else if (provider) {
    try {
      await sendWhatsApp(provider, target, message);
      status = "sent";
    } catch (err) {
      console.error("[notify] " + provider + " send failed for payment " + paymentId +
        " (" + recipient + "/" + kind + "): " + err.message);
      status = "failed";
    }
  } else {
    status = "dry_run";
    console.log("[notify:dry-run] to " + recipient + " " + normalizeWa(target) +
      " (payment " + paymentId + "):\n" + message);
  }
  await dbExecute(
    `INSERT OR IGNORE INTO notifications_log
       (owner_id, payment_id, offset_days, recipient, kind, status, provider, message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [ownerId, paymentId, offsetDays, recipient, kind, status,
     provider || "dry_run", message]);
  return status;
}

function buildTenantMessage(row, offset) {
  let timing;
  if (offset < 0) timing = "akan jatuh tempo " + Math.abs(offset) + " hari lagi, pada " + dateLabel(row.due_date);
  else if (offset === 0) timing = "jatuh tempo HARI INI, " + dateLabel(row.due_date);
  else timing = "sudah jatuh tempo pada " + dateLabel(row.due_date) + " (" + offset + " hari yang lalu)";
  let msg =
    "Halo " + row.tenant_name + ", semoga sehat selalu.\n" +
    "Ini pengingat pembayaran dari " + (row.kost_name || "Kost") +
    (row.room_name ? " (" + row.room_name + ")" : "") + ".\n" +
    "Tagihan sewa periode " + periodLabel(row.period) + " sebesar " + rp(row.amount) +
    " " + timing + ".\n";
  if (row.payment_info) msg += "Info pembayaran: " + row.payment_info + "\n";
  msg += "Mohon pembayaran dilakukan tepat waktu. Terima kasih.\n" +
    "— " + (row.kost_name || "Kost") + " via Kost Tracker";
  return msg;
}

// Receipt number for a payment, e.g. payment 7 in period 2026-12 ->
// "KW-202612-0007". Derived from payment id + period, so it is stable
// across reprints and matches the printed kwitansi.
function receiptNumber(paymentId, period) {
  return "KW-" + String(period || "").replace("-", "") + "-" + String(paymentId).padStart(4, "0");
}

function buildReceiptMessage(row) {
  return (
    "*KWITANSI / BUKTI PEMBAYARAN*\n" +
    "No: " + receiptNumber(row.payment_id, row.period) + "\n\n" +
    "Kost: " + (row.kost_name || "Kost") + "\n" +
    "Kamar: " + (row.room_name || "-") + "\n" +
    "Penyewa: " + row.tenant_name + "\n" +
    "Periode: " + periodLabel(row.period) + "\n" +
    "Jumlah: " + rp(row.amount) + "\n" +
    "Tanggal bayar: " + dateLabel(row.paid_at ? String(row.paid_at).slice(0, 10) : null) + "\n\n" +
    "Status: *LUNAS*\n" +
    "Terima kasih atas pembayaran Anda.\n" +
    "— " + (row.kost_name || "Kost") + " via Kost Tracker"
  );
}

// Send the WhatsApp receipt for a payment that has just been marked paid.
// Exactly-once: a notifications_log row with recipient='tenant' and
// kind='receipt' is the guard — un-marking and re-marking never resends.
// Never throws: a gateway problem must not break the mark-paid flow.
async function sendReceiptForPayment(paymentId) {
  try {
    const rows = await dbQuery(
      `SELECT p.id AS payment_id, p.owner_id, p.period, p.amount, p.status, p.paid_at,
              t.name AS tenant_name, t.whatsapp AS tenant_wa,
              r.name AS room_name, k.name AS kost_name
         FROM payments p
         JOIN tenants t ON t.id = p.tenant_id
         LEFT JOIN rooms r ON r.id = t.room_id
         LEFT JOIN kosts k ON k.id = r.kost_id
        WHERE p.id = ?`, [paymentId]);
    if (!rows.length) return null;
    const row = rows[0];
    if (row.status !== "paid") return null;
    const dup = await dbQuery(
      "SELECT id FROM notifications_log WHERE payment_id = ? AND recipient = 'tenant' AND kind = 'receipt'",
      [paymentId]);
    if (dup.length) return null;
    return await deliverNotification({
      ownerId: row.owner_id, paymentId, offsetDays: 0,
      recipient: "tenant", kind: "receipt",
      target: row.tenant_wa, message: buildReceiptMessage(row),
    });
  } catch (err) {
    console.error("[receipt] failed for payment " + paymentId + ": " + err.message);
    return null;
  }
}

// The daily check. `now` is injectable for testing.
//   1. Generate any missing payments for the current month.
//   2. OWNER alerts: unpaid payments where today == due_date + the
//      owner's own reminder offset -> notify the owner.
//   3. TENANT reminders (v3): unpaid payments of ACTIVE tenants where
//      today == due_date + one of the owner's tenant-reminder offsets
//      (and the owner has tenant reminders enabled) -> notify the tenant
//      directly, including the owner's payment instructions when set.
//   4. Every notification is recorded in notifications_log; the
//      UNIQUE(payment_id, offset_days, recipient, kind) guard means the
//      same message is never sent twice for the same payment.
async function runDailyChecks(now = new Date()) {
  const today = isoDate(now);
  const period = today.slice(0, 7);
  const generated = await ensurePaymentsForPeriod(null, period);

  const rows = await dbQuery(
    `SELECT p.id AS payment_id, p.amount, p.due_date,
            o.id AS owner_id, o.name AS owner_name, o.whatsapp AS owner_wa,
            o.reminder_offset_days AS offset_days,
            t.name AS tenant_name, r.name AS room_name, k.name AS kost_name
       FROM payments p
       JOIN owners o ON o.id = p.owner_id
       JOIN tenants t ON t.id = p.tenant_id
       LEFT JOIN rooms r ON r.id = t.room_id
       LEFT JOIN kosts k ON k.id = r.kost_id
      WHERE p.status = 'unpaid' AND p.due_date IS NOT NULL`);

  let sent = 0, dryRun = 0, failed = 0;
  for (const row of rows) {
    if (addDaysISO(row.due_date, row.offset_days) !== today) continue;
    const dup = await dbQuery(
      `SELECT id FROM notifications_log
        WHERE payment_id = ? AND offset_days = ? AND recipient = 'owner' AND kind = 'reminder'`,
      [row.payment_id, row.offset_days]);
    if (dup.length) continue;

    const status = await deliverNotification({
      ownerId: row.owner_id, paymentId: row.payment_id, offsetDays: row.offset_days,
      recipient: "owner", kind: "reminder",
      target: row.owner_wa, message: buildOwnerMessage(row),
    });
    if (status === "sent") sent++;
    else if (status === "dry_run") dryRun++;
    else if (status === "failed") failed++;
  }

  // TENANT reminders: same unpaid payments, but only for ACTIVE tenants
  // whose owner enabled tenant reminders. Each owner has their own list
  // of tenant offsets (default H-3 and H-1).
  const tenantRows = await dbQuery(
    `SELECT p.id AS payment_id, p.amount, p.due_date, p.period,
            o.id AS owner_id, o.tenant_reminder_offsets, o.payment_info,
            t.name AS tenant_name, t.whatsapp AS tenant_wa,
            r.name AS room_name, k.name AS kost_name
       FROM payments p
       JOIN owners o ON o.id = p.owner_id
       JOIN tenants t ON t.id = p.tenant_id
       LEFT JOIN rooms r ON r.id = t.room_id
       LEFT JOIN kosts k ON k.id = r.kost_id
      WHERE p.status = 'unpaid' AND p.due_date IS NOT NULL
        AND t.active = 1 AND o.tenant_reminders_enabled = 1`);

  let tSent = 0, tDryRun = 0, tFailed = 0, tSkipped = 0;
  for (const row of tenantRows) {
    const offsets = parseTenantOffsets(row.tenant_reminder_offsets);
    for (const offset of offsets) {
      if (addDaysISO(row.due_date, offset) !== today) continue;
      const dup = await dbQuery(
        `SELECT id FROM notifications_log
          WHERE payment_id = ? AND offset_days = ? AND recipient = 'tenant' AND kind = 'reminder'`,
        [row.payment_id, offset]);
      if (dup.length) continue;

      const status = await deliverNotification({
        ownerId: row.owner_id, paymentId: row.payment_id, offsetDays: offset,
        recipient: "tenant", kind: "reminder",
        target: row.tenant_wa, message: buildTenantMessage(row, offset),
      });
      if (status === "sent") tSent++;
      else if (status === "dry_run") tDryRun++;
      else if (status === "failed") tFailed++;
      else tSkipped++;
    }
  }

  const summary = {
    date: today, generated, sent, dryRun, failed,
    tenantSent: tSent, tenantDryRun: tDryRun, tenantFailed: tFailed, tenantSkipped: tSkipped,
  };
  console.log("[checks] " + JSON.stringify(summary));
  return summary;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function sendHtml(res, status, html) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1e6) req.destroy();
    });
    req.on("end", () => resolve(new URLSearchParams(data)));
    req.on("error", reject);
  });
}

// Brand mark: a small inline-SVG house, used in the header and on the
// login card. The favicon is the same mark as a data URI. Zero assets.
const BRAND_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11.2 12 4.5l8 6.7"/><path d="M6.2 9.8V19a1 1 0 0 0 1 1h9.6a1 1 0 0 0 1-1V9.8"/><path d="M10 20v-4.6h4V20"/></svg>`;
const FAVICON = `<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='6' fill='%230a5430'/%3E%3Cpath d='M5 12.4 12 6.2l7 6.2M7.4 10.8V18h9.2v-7.2' stroke='white' stroke-width='1.7' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">`;
const EMPTY_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11.2 12 4.5l8 6.7"/><path d="M6.2 9.8V19a1 1 0 0 0 1 1h9.6a1 1 0 0 0 1-1V9.8"/></svg>`;
function emptyState(text) {
  return `<div class="empty-state">${EMPTY_ICON}<p>${esc(text)}</p></div>`;
}

function layout(title, session, content) {
  const nav = session ? `
    <nav>
      ${session.role === "admin"
        ? `<a href="/admin">Admin</a>`
        : `<a href="/">Dashboard</a><a href="/rooms">Kamar</a><a href="/tenants">Penyewa</a><a href="/payments">Pembayaran</a><a href="/settings">Pengaturan</a>`}
      <form method="post" action="/logout" class="inline"><button type="submit" class="linkbtn">Keluar (${esc(session.name)})</button></form>
    </nav>` : "";
  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0a5430">
<title>${esc(title)} — Kost Tracker</title>
${FAVICON}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #faf6ef; --surface: #ffffff; --ink: #2c2115; --ink-2: #57493a;
    --muted: #77654f; --line: #e7d8bf; --line-soft: #f0e5d2;
    --green: #0e7a43; --green-dark: #0a5c32; --green-ink: #0b6b39;
    --radius: 16px;
    --shadow: 0 1px 2px rgba(93,64,28,.05), 0 12px 32px rgba(93,64,28,.07);
    --shadow-sm: 0 1px 2px rgba(93,64,28,.05), 0 4px 14px rgba(93,64,28,.05);
    --ring: 0 0 0 3px rgba(14,122,67,.22);
  }
  * { box-sizing: border-box; }
  body { font-family: "Plus Jakarta Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
         margin: 0; background: var(--bg); color: var(--ink); line-height: 1.5;
         font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; }
  header { position: sticky; top: 0; z-index: 20; color: #fff;
           background: linear-gradient(120deg, #0a5430, #12834a 58%, #dd7452 135%);
           box-shadow: 0 6px 20px rgba(10,84,48,.22); }
  @media (max-width: 719px) { header { position: static; } }
  .header-in { max-width: 880px; margin: 0 auto; padding: 12px 16px 14px; }
  .brand { display: flex; align-items: center; gap: 10px; }
  .brandmark { display: inline-flex; align-items: center; justify-content: center; flex: none;
               width: 34px; height: 34px; border-radius: 10px;
               background: rgba(255,255,255,.16); box-shadow: inset 0 0 0 1px rgba(255,255,255,.28); }
  .brandmark svg { width: 20px; height: 20px; }
  .brandname { font-size: 19px; font-weight: 800; letter-spacing: -.01em; }
  .brandname .dot { color: #ffd9a0; }
  nav { display: flex; gap: 6px; align-items: center; margin-top: 10px; flex-wrap: wrap; }
  nav a { color: #fff; text-decoration: none; font-weight: 600; font-size: 13.5px;
          min-height: 40px; display: inline-flex; align-items: center;
          padding: 8px 13px; border-radius: 999px; background: rgba(255,255,255,.14);
          transition: background .15s ease; }
  nav a:hover { background: rgba(255,255,255,.28); }
  nav a:focus-visible, .linkbtn:focus-visible { outline: none; box-shadow: 0 0 0 3px rgba(255,255,255,.55); }
  .linkbtn { background: rgba(255,255,255,.14); border: none; color: #fff; font-weight: 600;
             font-size: 13.5px; cursor: pointer; min-height: 40px; display: inline-flex; align-items: center;
             padding: 8px 13px; border-radius: 999px; font-family: inherit; transition: background .15s ease; }
  .linkbtn:hover { background: rgba(255,255,255,.28); }
  main { max-width: 880px; margin: 0 auto; padding: 24px 16px 48px; }
  main.auth { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px; }
  .authcard { width: 100%; max-width: 400px; background: var(--surface); border: 1px solid var(--line-soft);
              border-radius: 20px; box-shadow: var(--shadow); padding: 34px 30px 30px; }
  .authhero { text-align: center; margin-bottom: 24px; }
  .authhero .brandmark { width: 58px; height: 58px; border-radius: 17px;
              background: linear-gradient(135deg, #0a5430, #12834a 60%, #dd7452 145%);
              box-shadow: 0 10px 22px rgba(10,84,48,.28); }
  .authhero .brandmark svg { width: 31px; height: 31px; }
  .authhero h2 { font-size: 25px; margin: 15px 0 5px; letter-spacing: -.02em; }
  .authhero .tagline { color: var(--muted); font-size: 14px; margin: 0; line-height: 1.55; }
  .greet { margin: 2px 0 4px; }
  .greet h2 { font-size: 25px; margin: 0 0 3px; font-weight: 800; letter-spacing: -.02em; }
  .greet .sub { color: var(--muted); font-size: 14px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin: 18px 0 10px; }
  .card { background: var(--surface); border-radius: var(--radius); padding: 18px 16px;
          box-shadow: var(--shadow-sm); border: 1px solid var(--line-soft); }
  .card .num { font-size: clamp(21px, 6vw, 27px); font-weight: 800; line-height: 1.15; letter-spacing: -.02em; }
  .card .lbl { font-size: 12.5px; color: var(--muted); margin-top: 4px; font-weight: 600; }
  .card.warn .num { color: #b02a1e; }
  .card.good .num { color: var(--green-ink); }
  .kostcard { display: block; background: var(--surface); border-radius: var(--radius); padding: 18px; margin-bottom: 12px;
              box-shadow: var(--shadow-sm); border: 1px solid var(--line-soft); border-left: 5px solid #ccc;
              text-decoration: none; color: inherit; transition: box-shadow .15s ease; }
  .kostcard:hover { box-shadow: var(--shadow); }
  .kostcard .row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; flex-wrap: wrap; }
  .kostcard h3 { margin: 0; font-size: 18px; font-weight: 800; letter-spacing: -.01em; }
  .citybadge { font-size: 11.5px; padding: 4px 10px; border-radius: 999px; font-weight: 700;
               background: #fdf0e2; color: #a8541c; white-space: nowrap; }
  .koststats { display: flex; gap: 18px; flex-wrap: wrap; margin-top: 10px; font-size: 13px; color: var(--ink-2); }
  .koststats b { color: var(--ink); }
  .item { background: var(--surface); border-radius: 14px; padding: 14px 16px; margin-bottom: 10px;
          box-shadow: var(--shadow-sm); border: 1px solid var(--line-soft); }
  .item .row { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
  .item .row > div:first-child { min-width: 0; }
  .badge { font-size: 11.5px; padding: 4px 10px; border-radius: 999px; font-weight: 700;
           letter-spacing: .01em; white-space: nowrap; }
  .paid { background: #e2f3e9; color: #0b6b39; }
  .duesoon { background: #faf0d3; color: #86600a; }
  .overdue, .unpaid { background: #fae7e3; color: #9c2b1d; }
  .pending { background: #e8eef4; color: #3c5a75; }
  .empty { background: #efede7; color: #6f6a5c; }
  .roomgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 12px; }
  .roomtile { border-radius: var(--radius); padding: 16px; border: 1px solid var(--line-soft);
              background: var(--surface); box-shadow: var(--shadow-sm); }
  .roomtile .rname { font-weight: 800; font-size: 15.5px; margin-bottom: 2px; letter-spacing: -.01em; }
  .roomtile .rprice { font-size: 12.5px; color: var(--muted); margin-bottom: 10px; }
  .roomtile .rtenant { font-size: 13px; margin-top: 9px; }
  .roomtile.st-paid { border-color: #cde7d6; background: #f4faf6; }
  .roomtile.st-duesoon { border-color: #ecdcae; background: #fdf9ec; }
  .roomtile.st-overdue { border-color: #f0c8c0; background: #fdf4f2; }
  .roomtile.st-empty { border-color: #e4ded0; background: #fbfaf7; }
  .roomtile.st-pending { border-color: #cfdce8; background: #f5f8fb; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px;
         min-height: 44px; background: var(--green); color: #fff; border: 1px solid transparent;
         border-radius: 12px; padding: 10px 18px; font-size: 14.5px; font-weight: 700;
         text-decoration: none; cursor: pointer; font-family: inherit;
         transition: background .15s ease, transform .05s ease, box-shadow .15s ease; }
  .btn:hover { background: var(--green-dark); }
  .btn:active { transform: translateY(1px); }
  .btn:focus-visible { outline: none; box-shadow: var(--ring); }
  .btn.secondary { background: #f3ecdd; color: #4a3a28; }
  .btn.secondary:hover { background: #e9dfc9; }
  .btn.wa { background: #20bd5a; color: #04330f; }
  .btn.wa:hover { background: #1aa64e; }
  .btn.small { min-height: 44px; padding: 8px 13px; font-size: 13px; border-radius: 10px; }
  form.inline { display: inline; }
  .formbox { background: var(--surface); border-radius: var(--radius); padding: 20px;
             box-shadow: var(--shadow-sm); border: 1px solid var(--line-soft); }
  label { display: block; font-size: 13px; font-weight: 700; margin: 14px 0 6px; color: #4a3a28; }
  input, select, textarea { width: 100%; min-height: 48px; padding: 11px 13px; border: 1px solid #ddd0ba;
                            border-radius: 12px; font-size: 15px; font-family: inherit; background: #fff;
                            color: var(--ink); transition: border-color .15s ease, box-shadow .15s ease; }
  textarea { min-height: 0; }
  input[type="checkbox"], input[type="radio"] { width: auto; min-height: 0; accent-color: var(--green); }
  input:focus, select:focus, textarea:focus { outline: none; border-color: var(--green); box-shadow: var(--ring); }
  .error { background: #fae7e3; color: #9c2b1d; padding: 12px 14px; border-radius: 12px; margin-bottom: 12px; font-size: 14px; }
  .okbox { background: #e2f3e9; color: #0b6b39; padding: 12px 14px; border-radius: 12px; margin-bottom: 12px; font-size: 14px; }
  .muted { color: var(--muted); font-size: 13px; }
  h2 { font-size: 17.5px; margin: 26px 0 12px; font-weight: 800; letter-spacing: -.01em; }
  h2:first-child { margin-top: 0; }
  .empty-state { text-align: center; color: var(--muted); font-size: 14px; padding: 24px 16px;
                 background: var(--surface); border: 1px dashed #ddd0ba; border-radius: var(--radius);
                 margin-bottom: 12px; }
  .empty-state svg { width: 26px; height: 26px; opacity: .5; margin-bottom: 7px; }
  .empty-state p { margin: 0; }
  .swatches { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
  .swatches label { margin: 0; cursor: pointer; }
  .swatches input { position: absolute; opacity: 0; width: auto; }
  .swatch { display: inline-block; width: 34px; height: 34px; border-radius: 50%; border: 3px solid transparent; }
  .swatches input:checked + .swatch { border-color: #2b2118; }
  .radios label { display: flex; gap: 9px; align-items: center; font-weight: 600; margin: 4px 0;
                  min-height: 36px; cursor: pointer; }
  .radios input { width: auto; flex: none; }
  .logmsg { white-space: pre-wrap; font-size: 13px; color: var(--ink-2); margin-top: 6px; line-height: 1.55; }
  .backlink { font-size: 13.5px; font-weight: 700; color: var(--green-dark); text-decoration: none; }
  .backlink:hover { text-decoration: underline; }
  a:focus-visible { outline: none; box-shadow: var(--ring); border-radius: 6px; }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
</style>
</head>
<body>
${session ? `<header><div class="header-in"><div class="brand"><span class="brandmark">${BRAND_SVG}</span><span class="brandname">Kost<span class="dot">•</span>Tracker</span></div>${nav}</div></header>` : ""}
<main${session ? "" : ` class="auth"`}>${content}</main>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function loginPage(error) {
  return layout("Masuk", null, `
    <div class="authcard">
      <div class="authhero">
        <span class="brandmark">${BRAND_SVG}</span>
        <h2>Kost Tracker</h2>
        <p class="tagline">Kelola kost Anda dengan tenang — tagihan, pengingat, dan kwitansi berjalan otomatis.</p>
      </div>
      ${error ? `<div class="error">${esc(error)}</div>` : ""}
      <form method="post" action="/login">
        <label>Nomor WhatsApp</label>
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" autocomplete="username" required>
        <label>Kata Sandi</label>
        <input name="password" type="password" autocomplete="current-password" required>
        <p style="margin:20px 0 0;"><button class="btn" type="submit" style="width:100%;">Masuk</button></p>
      </form>
    </div>`);
}

// Shared: unpaid-payment action buttons (WhatsApp reminder to tenant + mark paid).
function unpaidActions(t, period) {
  const msg =
    `Halo ${t.tenant_name}, semoga sehat selalu. ` +
    `Ini pengingat pembayaran kost ${t.kost_name ? t.kost_name + " " : ""}${t.room_name || ""} ` +
    `untuk periode ${periodLabel(period)} sebesar ${rp(t.amount)}. ` +
    `Jatuh tempo tanggal ${t.due_date ? t.due_date.split("-")[2].replace(/^0/, "") : t.due_day} (${dateLabel(t.due_date)}). Terima kasih.`;
  const waLink = "https://wa.me/" + normalizeWa(t.tenant_wa) + "?text=" + encodeURIComponent(msg);
  return `
    <a class="btn wa small" href="${esc(waLink)}" target="_blank" rel="noopener">Ingatkan via WhatsApp</a>
    <form method="post" action="/payments/mark" class="inline">
      <input type="hidden" name="tenant_id" value="${t.tenant_id}">
      <input type="hidden" name="period" value="${esc(period)}">
      <button class="btn secondary small" type="submit">Tandai Lunas</button>
    </form>`;
}

async function dashboardPage(session) {
  const ownerId = session.uid;
  const period = currentPeriod();
  const today = todayISO();
  await ensurePaymentsForPeriod(ownerId, period);

  const [kostCount] = await dbQuery("SELECT COUNT(*) AS c FROM kosts WHERE owner_id = ?", [ownerId]);
  const [roomCount] = await dbQuery("SELECT COUNT(*) AS c FROM rooms WHERE owner_id = ?", [ownerId]);
  const [occ] = await dbQuery(
    "SELECT COUNT(DISTINCT room_id) AS c FROM tenants WHERE owner_id = ? AND active = 1 AND room_id IS NOT NULL",
    [ownerId]);
  const [collected] = await dbQuery(
    "SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE owner_id = ? AND period = ? AND status = 'paid'",
    [ownerId, period]);
  const [overdue] = await dbQuery(
    "SELECT COUNT(*) AS c FROM payments WHERE owner_id = ? AND status = 'unpaid' AND due_date < ?",
    [ownerId, today]);
  const occupancy = roomCount.c ? Math.round((occ.c / roomCount.c) * 100) : 0;

  const kosts = await dbQuery(
    `SELECT k.*,
            (SELECT COUNT(*) FROM rooms r WHERE r.kost_id = k.id) AS room_count,
            (SELECT COUNT(*) FROM rooms r WHERE r.kost_id = k.id
               AND EXISTS (SELECT 1 FROM tenants t WHERE t.room_id = r.id AND t.active = 1)) AS occupied_count,
            (SELECT COALESCE(SUM(p.amount), 0) FROM payments p
               JOIN tenants t ON t.id = p.tenant_id JOIN rooms r ON r.id = t.room_id
              WHERE r.kost_id = k.id AND p.period = ? AND p.status = 'paid') AS collected,
            (SELECT COUNT(*) FROM payments p
               JOIN tenants t ON t.id = p.tenant_id JOIN rooms r ON r.id = t.room_id
              WHERE r.kost_id = k.id AND p.status = 'unpaid' AND p.due_date < ?) AS overdue_count
       FROM kosts k WHERE k.owner_id = ? ORDER BY k.created_at`, [period, today, ownerId]);

  const kostCards = kosts.map((k) => `
    <a class="kostcard" href="/kost/${k.id}" style="border-left-color:${esc(k.color)}">
      <div class="row">
        <h3>${esc(k.name)}</h3>
        ${k.city ? `<span class="citybadge">${esc(k.city)}</span>` : ""}
      </div>
      ${k.address ? `<div class="muted" style="margin-top:2px;">${esc(k.address)}</div>` : ""}
      <div class="koststats">
        <span><b>${k.room_count}</b> kamar</span>
        <span><b>${k.occupied_count}</b> terisi</span>
        <span><b>${rp(k.collected)}</b> terkumpul bulan ini</span>
        ${k.overdue_count ? `<span style="color:#b02a1e;"><b>${k.overdue_count}</b> telat bayar</span>` : ""}
      </div>
    </a>`).join("");

  const attention = await dbQuery(
    `SELECT p.amount, p.due_date, p.status AS pay_status, p.period,
            t.id AS tenant_id, t.name AS tenant_name, t.whatsapp AS tenant_wa, t.due_day,
            r.name AS room_name, k.name AS kost_name
       FROM payments p
       JOIN tenants t ON t.id = p.tenant_id
       LEFT JOIN rooms r ON r.id = t.room_id
       LEFT JOIN kosts k ON k.id = r.kost_id
      WHERE p.owner_id = ? AND p.status = 'unpaid'
      ORDER BY p.due_date ASC LIMIT 20`, [ownerId]);
  const attentionItems = attention.map((t) => {
    const b = paymentBadge(t.pay_status, t.due_date, today);
    return `
    <div class="item">
      <div class="row">
        <div>
          <strong>${esc(t.tenant_name)}</strong><br>
          <span class="muted">${esc(t.kost_name || "Tanpa kost")} • ${esc(t.room_name || "Tanpa kamar")} • ${rp(t.amount)} • tempo ${dateLabel(t.due_date)}</span>
        </div>
        <span class="badge ${b.cls}">${b.label}</span>
      </div>
      <div style="margin-top:10px; display:flex; gap:8px; flex-wrap:wrap;">${unpaidActions(t, t.period)}</div>
    </div>`;
  }).join("");

  const swatches = KOST_COLORS.map((c, i) => `
    <label><input type="radio" name="color" value="${c}" ${i === 0 ? "checked" : ""}><span class="swatch" style="background:${c}"></span></label>`).join("");

  const now = new Date();
  const dateLine = now.getDate() + " " + MONTH_NAMES[now.getMonth()] + " " + now.getFullYear();

  return layout("Dashboard", session, `
    <div class="greet">
      <h2>${greeting()}, ${esc(session.name)}!</h2>
      <div class="sub">${dateLine} • Ringkasan semua kost Anda — ${esc(periodLabel(period))}</div>
    </div>
    <div class="cards">
      <div class="card"><div class="num">${kostCount.c}</div><div class="lbl">Total Kost</div></div>
      <div class="card"><div class="num">${roomCount.c}</div><div class="lbl">Total Kamar</div></div>
      <div class="card"><div class="num">${occupancy}%</div><div class="lbl">Okupansi</div></div>
      <div class="card good"><div class="num">${rp(collected.s)}</div><div class="lbl">Terkumpul Bulan Ini</div></div>
      <div class="card ${overdue.c ? "warn" : ""}"><div class="num">${overdue.c}</div><div class="lbl">Telat Bayar</div></div>
    </div>
    <h2>Kost Saya</h2>
    ${kostCards || emptyState("Belum ada kost. Tambahkan kost pertama Anda di bawah ini — Anda bisa punya beberapa kost di kota berbeda.")}
    <div class="formbox">
      <form method="post" action="/kosts">
        <label>Nama Kost</label>
        <input name="name" required placeholder="cth: Kost Melati">
        <label>Kota</label>
        <input name="city" placeholder="cth: Jakarta">
        <label>Alamat</label>
        <input name="address" placeholder="cth: Jl. Margonda Raya No. 12, Depok">
        <label>Warna Aksen</label>
        <div class="swatches">${swatches}</div>
        <p><button class="btn" type="submit">Tambah Kost</button></p>
      </form>
    </div>
    <h2>Perlu Perhatian — Belum Bayar</h2>
    ${attentionItems || emptyState("Semua penyewa sudah membayar. Kerja bagus!")}`);
}

async function kostPage(session, kostId) {
  const ownerId = session.uid;
  const period = currentPeriod();
  const today = todayISO();
  const rows = await dbQuery("SELECT * FROM kosts WHERE id = ? AND owner_id = ?", [kostId, ownerId]);
  if (!rows.length) return null;
  const kost = rows[0];
  await ensurePaymentsForPeriod(ownerId, period);

  const rooms = await dbQuery(
    `SELECT r.id, r.name, r.price,
            t.id AS tenant_id, t.name AS tenant_name, t.whatsapp AS tenant_wa, t.due_day,
            p.status AS pay_status, p.due_date, p.amount
       FROM rooms r
       LEFT JOIN tenants t ON t.room_id = r.id AND t.active = 1
       LEFT JOIN payments p ON p.tenant_id = t.id AND p.period = ?
      WHERE r.kost_id = ? AND r.owner_id = ?
      ORDER BY r.name`, [period, kostId, ownerId]);

  const tiles = rooms.map((r) => {
    if (!r.tenant_id) {
      return `<div class="roomtile st-empty">
        <div class="rname">${esc(r.name)}</div><div class="rprice">${rp(r.price)} / bulan</div>
        <span class="badge empty">Kosong</span></div>`;
    }
    const b = paymentBadge(r.pay_status, r.due_date, today);
    const stCls = b.cls === "paid" ? "st-paid" : b.cls === "duesoon" ? "st-duesoon"
      : b.cls === "overdue" ? "st-overdue" : "st-pending";
    const actions = r.pay_status === "paid" ? "" : `
      <div style="margin-top:9px; display:flex; gap:6px; flex-wrap:wrap;">
        ${unpaidActions({ tenant_id: r.tenant_id, tenant_name: r.tenant_name, tenant_wa: r.tenant_wa,
          room_name: r.name, kost_name: kost.name, amount: r.amount != null ? r.amount : r.price,
          due_date: r.due_date, due_day: r.due_day }, period)}
      </div>`;
    return `<div class="roomtile ${stCls}">
      <div class="rname">${esc(r.name)}</div><div class="rprice">${rp(r.price)} / bulan</div>
      <span class="badge ${b.cls}">${b.label}</span>
      <div class="rtenant">${esc(r.tenant_name)}<br><span class="muted">tempo tgl ${r.due_day}</span></div>
      ${actions}</div>`;
  }).join("");

  const roomOptions = rooms.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join("");
  const occupied = rooms.filter((r) => r.tenant_id).length;
  const collectedHere = rooms.reduce((s, r) => s + (r.pay_status === "paid" ? (r.amount || 0) : 0), 0);

  return layout(kost.name, session, `
    <p><a class="backlink" href="/">← Kembali ke Dashboard</a></p>
    <div class="greet">
      <h2><span style="display:inline-block; width:14px; height:14px; border-radius:50%; background:${esc(kost.color)}; margin-right:7px;"></span>${esc(kost.name)} ${kost.city ? `<span class="citybadge">${esc(kost.city)}</span>` : ""}</h2>
      ${kost.address ? `<div class="sub">${esc(kost.address)}</div>` : ""}
    </div>
    <div class="cards">
      <div class="card"><div class="num">${rooms.length}</div><div class="lbl">Kamar</div></div>
      <div class="card"><div class="num">${occupied}</div><div class="lbl">Terisi</div></div>
      <div class="card"><div class="num">${rooms.length - occupied}</div><div class="lbl">Kosong</div></div>
      <div class="card good"><div class="num">${rp(collectedHere)}</div><div class="lbl">Terkumpul — ${esc(periodLabel(period))}</div></div>
    </div>
    <h2>Peta Kamar</h2>
    ${tiles ? `<div class="roomgrid">${tiles}</div>` : emptyState("Belum ada kamar di kost ini.")}
    <h2>Tambah Kamar di ${esc(kost.name)}</h2>
    <div class="formbox">
      <form method="post" action="/rooms">
        <input type="hidden" name="kost_id" value="${kost.id}">
        <label>Nama / Nomor Kamar</label>
        <input name="name" required placeholder="cth: Kamar 1">
        <label>Harga per Bulan (Rp)</label>
        <input name="price" type="number" min="0" step="1000" required placeholder="750000">
        <p><button class="btn" type="submit">Tambah Kamar</button></p>
      </form>
    </div>
    <h2>Tambah Penyewa di ${esc(kost.name)}</h2>
    <div class="formbox">
      <form method="post" action="/tenants">
        <label>Nama Penyewa</label>
        <input name="name" required>
        <label>Nomor WhatsApp</label>
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" required>
        <label>Kamar</label>
        <select name="room_id"><option value="">— Tanpa kamar —</option>${roomOptions}</select>
        <label>Tanggal Jatuh Tempo (1–28)</label>
        <input name="due_day" type="number" min="1" max="28" value="1" required>
        <p><button class="btn" type="submit">Tambah Penyewa</button></p>
      </form>
    </div>`);
}

async function roomsPage(session) {
  const ownerId = session.uid;
  const period = currentPeriod();
  const today = todayISO();
  await ensurePaymentsForPeriod(ownerId, period);
  const kosts = await dbQuery("SELECT id, name, city, color FROM kosts WHERE owner_id = ? ORDER BY created_at", [ownerId]);
  const rooms = await dbQuery(
    `SELECT r.id, r.name, r.price, r.kost_id,
            t.id AS tenant_id, t.name AS tenant_name, t.due_day,
            p.status AS pay_status, p.due_date
       FROM rooms r
       LEFT JOIN tenants t ON t.room_id = r.id AND t.active = 1
       LEFT JOIN payments p ON p.tenant_id = t.id AND p.period = ?
      WHERE r.owner_id = ? ORDER BY r.name`, [period, ownerId]);

  function tile(r) {
    if (!r.tenant_id) {
      return `<div class="roomtile st-empty">
        <div class="rname">${esc(r.name)}</div><div class="rprice">${rp(r.price)} / bulan</div>
        <span class="badge empty">Kosong</span></div>`;
    }
    const b = paymentBadge(r.pay_status, r.due_date, today);
    const stCls = b.cls === "paid" ? "st-paid" : b.cls === "duesoon" ? "st-duesoon"
      : b.cls === "overdue" ? "st-overdue" : "st-pending";
    return `<div class="roomtile ${stCls}">
      <div class="rname">${esc(r.name)}</div><div class="rprice">${rp(r.price)} / bulan</div>
      <span class="badge ${b.cls}">${b.label}</span>
      <div class="rtenant">${esc(r.tenant_name)}<br><span class="muted">tempo tgl ${r.due_day}</span></div></div>`;
  }

  let sections = "";
  for (const k of kosts) {
    const kr = rooms.filter((r) => r.kost_id === k.id);
    sections += `<h2><span style="display:inline-block; width:12px; height:12px; border-radius:50%; background:${esc(k.color)}; margin-right:6px;"></span>${esc(k.name)}${k.city ? ` <span class="citybadge">${esc(k.city)}</span>` : ""}</h2>
      ${kr.length ? `<div class="roomgrid">${kr.map(tile).join("")}</div>` : emptyState("Belum ada kamar.")}`;
  }
  const orphans = rooms.filter((r) => !r.kost_id);
  if (orphans.length) {
    sections += `<h2>Tanpa Kost</h2><div class="roomgrid">${orphans.map(tile).join("")}</div>`;
  }
  const kostOptions = kosts.map((k) => `<option value="${k.id}">${esc(k.name)}${k.city ? " — " + esc(k.city) : ""}</option>`).join("");

  return layout("Kamar", session, `
    <h2>Semua Kamar</h2>
    ${sections || emptyState("Belum ada kamar. Buat kost dulu di Dashboard, lalu tambahkan kamar.")}
    <h2>Tambah Kamar</h2>
    <div class="formbox">
      <form method="post" action="/rooms">
        <label>Kost</label>
        <select name="kost_id"><option value="">— Tanpa kost —</option>${kostOptions}</select>
        <label>Nama / Nomor Kamar</label>
        <input name="name" required placeholder="cth: Kamar 1">
        <label>Harga per Bulan (Rp)</label>
        <input name="price" type="number" min="0" step="1000" required placeholder="750000">
        <p><button class="btn" type="submit">Tambah Kamar</button></p>
      </form>
    </div>`);
}

async function tenantsPage(session) {
  const ownerId = session.uid;
  const kosts = await dbQuery("SELECT id, name, city FROM kosts WHERE owner_id = ? ORDER BY created_at", [ownerId]);
  const rooms = await dbQuery(
    "SELECT id, name, kost_id FROM rooms WHERE owner_id = ? ORDER BY name", [ownerId]);
  const tenants = await dbQuery(
    `SELECT t.id, t.name, t.whatsapp, t.due_day, t.active, r.name AS room_name, k.name AS kost_name
       FROM tenants t
       LEFT JOIN rooms r ON r.id = t.room_id
       LEFT JOIN kosts k ON k.id = r.kost_id
      WHERE t.owner_id = ? ORDER BY t.active DESC, t.name`, [ownerId]);
  const items = tenants.map((t) => `
    <div class="item"><div class="row">
      <div><strong>${esc(t.name)}</strong><br>
      <span class="muted">${esc(t.kost_name || "Tanpa kost")} • ${esc(t.room_name || "Tanpa kamar")} • WA ${esc(t.whatsapp)} • tempo tgl ${t.due_day}</span></div>
      ${t.active
        ? `<form method="post" action="/tenants/deactivate" class="inline">
             <input type="hidden" name="tenant_id" value="${t.id}">
             <button class="btn secondary small" type="submit">Nonaktifkan</button>
           </form>`
        : `<span class="badge unpaid">Nonaktif</span>`}
    </div></div>`).join("");

  let options = "";
  for (const k of kosts) {
    const kr = rooms.filter((r) => r.kost_id === k.id);
    if (kr.length) {
      options += `<optgroup label="${esc(k.name)}${k.city ? " — " + esc(k.city) : ""}">` +
        kr.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join("") + `</optgroup>`;
    }
  }
  const orphans = rooms.filter((r) => !r.kost_id);
  if (orphans.length) {
    options += `<optgroup label="Tanpa kost">` +
      orphans.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join("") + `</optgroup>`;
  }

  return layout("Penyewa", session, `
    <h2>Daftar Penyewa</h2>
    ${items || emptyState("Belum ada penyewa.")}
    <h2>Tambah Penyewa</h2>
    <div class="formbox">
      <form method="post" action="/tenants">
        <label>Nama Penyewa</label>
        <input name="name" required>
        <label>Nomor WhatsApp</label>
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" required>
        <label>Kamar</label>
        <select name="room_id"><option value="">— Tanpa kamar —</option>${options}</select>
        <label>Tanggal Jatuh Tempo (1–28)</label>
        <input name="due_day" type="number" min="1" max="28" value="1" required>
        <p><button class="btn" type="submit">Tambah Penyewa</button></p>
      </form>
    </div>`);
}

async function paymentsPage(session) {
  const ownerId = session.uid;
  const period = currentPeriod();
  const today = todayISO();
  await ensurePaymentsForPeriod(ownerId, period);
  const rows = await dbQuery(
    `SELECT p.id, p.period, p.amount, p.status AS pay_status, p.due_date, p.paid_at,
            t.id AS tenant_id, t.name AS tenant_name, t.whatsapp AS tenant_wa, t.due_day,
            r.name AS room_name, k.name AS kost_name
       FROM payments p
       JOIN tenants t ON t.id = p.tenant_id
       LEFT JOIN rooms r ON r.id = t.room_id
       LEFT JOIN kosts k ON k.id = r.kost_id
      WHERE p.owner_id = ?
      ORDER BY p.period DESC, p.due_date ASC, t.name`, [ownerId]);

  let html = "";
  let lastPeriod = null;
  for (const p of rows) {
    if (p.period !== lastPeriod) {
      lastPeriod = p.period;
      html += `<h2>${esc(periodLabel(p.period))}</h2>`;
    }
    const b = paymentBadge(p.pay_status, p.due_date, today);
    const actions = p.pay_status === "paid"
      ? `<span class="muted">Dibayar ${p.paid_at ? esc(dateLabel(String(p.paid_at).slice(0, 10))) : ""}</span>
         <a class="btn secondary small" href="/payments/${p.id}/receipt" target="_blank" rel="noopener">Kwitansi</a>`
      : `<div style="margin-top:10px; display:flex; gap:8px; flex-wrap:wrap;">${unpaidActions(p, p.period)}</div>`;
    html += `
    <div class="item">
      <div class="row">
        <div>
          <strong>${esc(p.tenant_name)}</strong><br>
          <span class="muted">${esc(p.kost_name || "Tanpa kost")} • ${esc(p.room_name || "Tanpa kamar")} • ${rp(p.amount)} • tempo ${dateLabel(p.due_date)}</span>
        </div>
        <span class="badge ${b.cls}">${b.label}</span>
      </div>
      ${actions}
    </div>`;
  }
  return layout("Pembayaran", session, `
    <h2>Riwayat Pembayaran</h2>
    ${html || emptyState("Belum ada data pembayaran. Tagihan bulan ini dibuat otomatis untuk setiap penyewa aktif yang punya kamar.")}`);
}

// Printable kwitansi for one paid payment (owner-only). Standalone clean
// document (not the app layout) so the browser's Print / "Save as PDF"
// produces a proper receipt. Content mirrors the WhatsApp receipt.
async function receiptPage(session, paymentId) {
  const rows = await dbQuery(
    `SELECT p.id AS payment_id, p.period, p.amount, p.status, p.paid_at,
            o.name AS owner_name,
            t.name AS tenant_name,
            r.name AS room_name,
            k.name AS kost_name, k.city AS kost_city, k.address AS kost_address
       FROM payments p
       JOIN owners o ON o.id = p.owner_id
       JOIN tenants t ON t.id = p.tenant_id
       LEFT JOIN rooms r ON r.id = t.room_id
       LEFT JOIN kosts k ON k.id = r.kost_id
      WHERE p.id = ? AND p.owner_id = ?`, [paymentId, session.uid]);
  if (!rows.length || rows[0].status !== "paid") return null;
  const p = rows[0];
  const paidDate = p.paid_at ? dateLabel(String(p.paid_at).slice(0, 10)) : "-";
  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kwitansi ${esc(receiptNumber(p.payment_id, p.period))} — Kost Tracker</title>
${FAVICON}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  * { box-sizing: border-box; }
  body { font-family: "Plus Jakarta Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
         margin: 0; background: #faf6ef; color: #2c2115; line-height: 1.5;
         font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; }
  .sheet { max-width: 640px; margin: 32px auto 20px; background: #fff; padding: 38px 42px;
           border: 1px solid #f0e5d2; border-radius: 18px;
           box-shadow: 0 1px 2px rgba(93,64,28,.05), 0 12px 32px rgba(93,64,28,.07); }
  .head { text-align: center; padding-bottom: 18px; margin-bottom: 22px;
          border-bottom: 2px solid #f0e5d2; position: relative; }
  .head::after { content: ""; position: absolute; left: 0; right: 0; bottom: -2px; height: 2px;
          background: linear-gradient(90deg, #0a5430, #12834a 60%, #dd7452); opacity: .85; }
  .brandmark { display: inline-flex; align-items: center; justify-content: center;
          width: 46px; height: 46px; border-radius: 13px; margin-bottom: 12px;
          background: linear-gradient(135deg, #0a5430, #12834a 60%, #dd7452 145%);
          box-shadow: 0 8px 18px rgba(10,84,48,.25); }
  .brandmark svg { width: 25px; height: 25px; }
  .head h1 { margin: 0; font-size: 21px; letter-spacing: .04em; font-weight: 800; }
  .head .kost { font-size: 17px; font-weight: 700; margin-top: 10px; }
  .head .addr { font-size: 13px; color: #77654f; margin-top: 2px; }
  .head .no { font-size: 13px; color: #77654f; margin-top: 8px; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; font-size: 15px; }
  td { padding: 9px 4px; vertical-align: top; border-bottom: 1px solid #f4ecdc; }
  tr:last-child td { border-bottom: none; }
  td.k { width: 170px; color: #77654f; font-weight: 600; }
  .amount { font-size: 22px; font-weight: 800; letter-spacing: -.01em; color: #0b6b39; }
  .stamp { display: inline-block; margin-top: 24px; padding: 8px 24px; border: 2.5px solid #0e7a43;
           color: #0b6b39; font-weight: 800; font-size: 19px; letter-spacing: 3px;
           border-radius: 10px; transform: rotate(-4deg); background: #f4faf6; }
  .foot { margin-top: 30px; font-size: 13px; color: #77654f; text-align: center; line-height: 1.6; }
  .actions { max-width: 640px; margin: 0 auto 34px; text-align: center; }
  .actions button, .actions a { display: inline-flex; align-items: center; justify-content: center;
           min-height: 44px; font-size: 14px; font-weight: 700; padding: 10px 18px; margin: 0 4px;
           cursor: pointer; border-radius: 12px; font-family: inherit; text-decoration: none; }
  .actions button { background: #0e7a43; color: #fff; border: 1px solid transparent; }
  .actions button:hover { background: #0a5c32; }
  .actions a { background: #f3ecdd; color: #4a3a28; }
  .actions a:hover { background: #e9dfc9; }
  @media print {
    body { background: #fff; }
    .sheet { margin: 0; border: none; border-radius: 0; box-shadow: none; }
    .noprint { display: none !important; }
  }
</style>
</head>
<body>
<div class="sheet">
  <div class="head">
    <span class="brandmark">${BRAND_SVG}</span>
    <h1>KWITANSI / BUKTI PEMBAYARAN</h1>
    <div class="kost">${esc(p.kost_name || "Kost")}</div>
    ${p.kost_address || p.kost_city ? `<div class="addr">${esc([p.kost_address, p.kost_city].filter(Boolean).join(", "))}</div>` : ""}
    <div class="no">No: ${esc(receiptNumber(p.payment_id, p.period))}</div>
  </div>
  <table>
    <tr><td class="k">Penyewa</td><td><strong>${esc(p.tenant_name)}</strong></td></tr>
    <tr><td class="k">Kamar</td><td>${esc(p.room_name || "-")}</td></tr>
    <tr><td class="k">Periode</td><td>${esc(periodLabel(p.period))}</td></tr>
    <tr><td class="k">Jumlah</td><td class="amount">${esc(rp(p.amount))}</td></tr>
    <tr><td class="k">Tanggal bayar</td><td>${esc(paidDate)}</td></tr>
  </table>
  <div class="stamp">LUNAS</div>
  <div class="foot">Terima kasih atas pembayaran Anda.<br>Diterima oleh: ${esc(p.owner_name)} — Kost Tracker</div>
</div>
<div class="actions noprint">
  <button onclick="window.print()">Cetak / Simpan PDF</button>
  <a href="/payments">Kembali ke Pembayaran</a>
</div>
</body>
</html>`;
}

async function settingsPage(session, message) {
  const ownerId = session.uid;
  const [owner] = await dbQuery(
    `SELECT name, whatsapp, reminder_offset_days,
            tenant_reminders_enabled, tenant_reminder_offsets, payment_info
       FROM owners WHERE id = ?`, [ownerId]);
  const offset = owner ? owner.reminder_offset_days : -1;
  const tenantOn = owner ? Number(owner.tenant_reminders_enabled) !== 0 : true;
  const tenantOffsets = parseTenantOffsets(owner ? owner.tenant_reminder_offsets : "-3,-1");
  const paymentInfo = owner ? (owner.payment_info || "") : "";
  const provider = activeWaProvider();
  const providerNote = provider
    ? `<div class="okbox">Notifikasi WhatsApp otomatis: <b>AKTIF</b> via ${provider === "waha" ? "WAHA" : "Fonnte"}. Pesan pengingat dikirim ke nomor WhatsApp Anda (${esc(owner ? owner.whatsapp : "")}) dan — bila diaktifkan — langsung ke WhatsApp penyewa, sesuai pengaturan di bawah.</div>`
    : `<div class="error" style="background:#fdf0d0; color:#9a6a00;">Notifikasi WhatsApp otomatis: <b>mode kering (dry-run)</b>. Pesan pengingat hanya dicatat di log, belum terkirim, karena gateway WhatsApp belum diatur oleh admin. Pengaturan tempo di bawah tetap disimpan dan akan langsung berlaku saat gateway aktif.</div>`;

  const presetRadios = OFFSET_PRESETS.map((p) => `
    <label><input type="radio" name="preset" value="${p}" ${offset === p ? "checked" : ""}> ${offsetLabel(p)} — ${p < 0 ? Math.abs(p) + " hari sebelum jatuh tempo" : p === 0 ? "tepat di hari jatuh tempo" : p + " hari setelah jatuh tempo"}</label>`).join("");
  const isCustom = !OFFSET_PRESETS.includes(offset);

  const tenantPresetBoxes = OFFSET_PRESETS.map((p) => `
    <label><input type="checkbox" name="tenant_offset" value="${p}" ${tenantOffsets.includes(p) ? "checked" : ""}> ${offsetLabel(p)} — ${p < 0 ? Math.abs(p) + " hari sebelum jatuh tempo" : p === 0 ? "tepat di hari jatuh tempo" : p + " hari setelah jatuh tempo"}</label>`).join("");
  const tenantCustom = tenantOffsets.filter((o) => !OFFSET_PRESETS.includes(o)).join(", ");

  const logs = await dbQuery(
    `SELECT n.created_at, n.status, n.provider, n.offset_days, n.recipient, n.kind, n.message, t.name AS tenant_name
       FROM notifications_log n
       JOIN payments p ON p.id = n.payment_id
       JOIN tenants t ON t.id = p.tenant_id
      WHERE n.owner_id = ? ORDER BY n.id DESC LIMIT 10`, [ownerId]);
  const logItems = logs.map((l) => {
    const what = l.kind === "receipt"
      ? "Kwitansi ke penyewa"
      : (l.recipient === "tenant" ? "Pengingat ke penyewa " : "Pengingat ke pemilik ") + offsetLabel(l.offset_days);
    const statusLabel = l.status === "sent" ? "Terkirim" : l.status === "failed" ? "Gagal"
      : l.status === "skipped" ? "Dilewati" : "Dry-run";
    return `
    <div class="item">
      <div class="row">
        <div><strong>${esc(l.tenant_name)}</strong> <span class="muted">• ${esc(String(l.created_at).slice(0, 16))} • ${esc(what)}</span></div>
        <span class="badge ${l.status === "sent" ? "paid" : l.status === "failed" ? "overdue" : "pending"}">${statusLabel} • ${esc(l.provider)}</span>
      </div>
      <div class="logmsg">${esc(l.message)}</div>
    </div>`;
  }).join("");

  return layout("Pengaturan", session, `
    <h2>Pengaturan Pengingat Otomatis</h2>
    ${message ? `<div class="okbox">${esc(message)}</div>` : ""}
    ${providerNote}
    <div class="formbox">
      <form method="post" action="/settings">
        <label>Kapan saya diingatkan soal penyewa yang belum bayar?</label>
        <div class="radios">
          ${presetRadios}
          <label><input type="radio" name="preset" value="custom" ${isCustom ? "checked" : ""}> Lainnya (isi angka hari di bawah)</label>
        </div>
        <label>Angka hari khusus (negatif = sebelum tempo, mis. -5 atau 2)</label>
        <input name="custom_offset" type="number" min="-30" max="30" value="${isCustom ? offset : ""}" placeholder="cth: -5">
        <label style="margin-top:20px;">Pengingat langsung ke penyewa (WhatsApp)</label>
        <div class="radios">
          <label><input type="checkbox" name="tenant_reminders_enabled" value="1" ${tenantOn ? "checked" : ""}> Aktifkan pengingat otomatis ke WhatsApp penyewa</label>
        </div>
        <label>Kapan penyewa diingatkan? (boleh lebih dari satu)</label>
        <div class="radios">
          ${tenantPresetBoxes}
        </div>
        <label>Offset lain untuk penyewa (pisahkan dengan koma, mis. -5, 2)</label>
        <input name="tenant_offsets_custom" type="text" value="${esc(tenantCustom)}" placeholder="cth: -5, 2">
        <label>Info pembayaran (ditampilkan di pengingat penyewa)</label>
        <textarea name="payment_info" rows="3" maxlength="500" placeholder="cth: Transfer BCA 1234567890 a.n. Budi, atau tunai ke penjaga kost.">${esc(paymentInfo)}</textarea>
        <p><button class="btn" type="submit">Simpan Pengaturan</button></p>
      </form>
      <p class="muted">Saat ini: Anda diingatkan pada <b>${offsetLabel(offset)}</b> dari tanggal jatuh tempo setiap penyewa. Pengingat ke penyewa: <b>${tenantOn ? "AKTIF pada " + tenantOffsets.map(offsetLabel).join(", ") : "NONAKTIF"}</b>. Tagihan setiap bulan dibuat otomatis oleh sistem. Saat penyewa ditandai lunas, kwitansi WhatsApp otomatis terkirim ke penyewa (satu kali per tagihan).</p>
    </div>
    <h2>Log Notifikasi Terakhir</h2>
    ${logItems || emptyState("Belum ada notifikasi tercatat.")}`);
}

async function adminPage(session, message) {
  const owners = await dbQuery(
    `SELECT o.id, o.name, o.whatsapp, o.created_at, o.reminder_offset_days,
            (SELECT COUNT(*) FROM kosts k WHERE k.owner_id = o.id) AS kost_count,
            (SELECT COUNT(*) FROM rooms r WHERE r.owner_id = o.id) AS room_count,
            (SELECT COUNT(*) FROM tenants t WHERE t.owner_id = o.id AND t.active = 1) AS tenant_count
       FROM owners o ORDER BY o.created_at`);
  const items = owners.map((o) => `
    <div class="item"><div class="row">
      <div><strong>${esc(o.name)}</strong><br><span class="muted">WA ${esc(o.whatsapp)} • pengingat ${offsetLabel(o.reminder_offset_days)}</span></div>
      <span class="muted">${o.kost_count} kost • ${o.room_count} kamar • ${o.tenant_count} penyewa aktif</span>
    </div></div>`).join("");
  const provider = activeWaProvider();
  return layout("Admin", session, `
    <h2>Admin — Pemilik Kost</h2>
    ${message ? `<div class="okbox">${esc(message)}</div>` : ""}
    <div class="item"><div class="row"><div>Gateway WhatsApp otomatis</div>
      <span class="badge ${provider ? "paid" : "pending"}">${provider ? "Aktif: " + provider : "Dry-run (belum diatur)"}</span></div></div>
    ${items || emptyState("Belum ada pemilik terdaftar.")}
    <h2>Buat Akun Pemilik</h2>
    <div class="formbox">
      <form method="post" action="/admin/owners">
        <label>Nama Pemilik</label>
        <input name="name" required>
        <label>Nomor WhatsApp (untuk login)</label>
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" required>
        <label>Kata Sandi</label>
        <input name="password" type="text" required>
        <p><button class="btn" type="submit">Buat Akun</button></p>
      </form>
    </div>`);
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleLogin(req, res) {
  const form = await readBody(req);
  const whatsapp = normalizeWa(form.get("whatsapp"));
  const password = form.get("password") || "";

  if (ADMIN_WHATSAPP && whatsapp === ADMIN_WHATSAPP && password === ADMIN_PASSWORD) {
    const cookie = signSession({ uid: 0, role: "admin", name: "Admin", exp: Date.now() + SESSION_TTL_MS });
    res.writeHead(302, { Location: "/admin", "Set-Cookie": sessionCookie(cookie) });
    return res.end();
  }

  const rows = await dbQuery("SELECT id, name, password_hash FROM owners WHERE whatsapp = ?", [whatsapp]);
  const owner = rows[0];
  if (owner && verifyPassword(password, owner.password_hash)) {
    const cookie = signSession({ uid: owner.id, role: "owner", name: owner.name, exp: Date.now() + SESSION_TTL_MS });
    res.writeHead(302, { Location: "/", "Set-Cookie": sessionCookie(cookie) });
    return res.end();
  }
  return sendHtml(res, 401, loginPage("Nomor WhatsApp atau kata sandi salah."));
}

async function handleCreateKost(req, res, session) {
  const form = await readBody(req);
  const name = (form.get("name") || "").trim();
  const city = (form.get("city") || "").trim();
  const address = (form.get("address") || "").trim();
  let color = form.get("color") || "";
  if (!KOST_COLORS.includes(color)) color = KOST_COLORS[0];
  if (name) {
    await dbExecute(
      "INSERT INTO kosts (owner_id, name, city, address, color) VALUES (?, ?, ?, ?, ?)",
      [session.uid, name, city, address, color]);
  }
  return redirect(res, "/");
}

async function handleMarkPaid(req, res, session) {
  const form = await readBody(req);
  const tenantId = parseInt(form.get("tenant_id"), 10);
  let period = form.get("period") || currentPeriod();
  if (!/^\d{4}-\d{2}$/.test(period)) period = currentPeriod();
  const rows = await dbQuery(
    `SELECT t.id, t.due_day, r.price AS price FROM tenants t
       LEFT JOIN rooms r ON r.id = t.room_id
      WHERE t.id = ? AND t.owner_id = ? AND t.active = 1`, [tenantId, session.uid]);
  if (rows.length) {
    const dueDate = period + "-" + pad2(rows[0].due_day || 1);
    await dbExecute(
      `INSERT INTO payments (owner_id, tenant_id, period, amount, status, paid_at, due_date)
       VALUES (?, ?, ?, ?, 'paid', datetime('now'), ?)
       ON CONFLICT(tenant_id, period)
       DO UPDATE SET status = 'paid', paid_at = datetime('now'),
                     amount = excluded.amount, due_date = excluded.due_date`,
      [session.uid, tenantId, period, rows[0].price || 0, dueDate]);
    // v3: send the tenant their WhatsApp receipt (exactly once per
    // payment — sendReceiptForPayment dedupes and never throws).
    const pay = await dbQuery(
      "SELECT id FROM payments WHERE tenant_id = ? AND period = ? AND owner_id = ?",
      [tenantId, period, session.uid]);
    if (pay.length) await sendReceiptForPayment(pay[0].id);
  }
  let back = "/";
  try {
    const ref = new URL(req.headers.referer || "");
    if (ref.pathname.startsWith("/")) back = ref.pathname;
  } catch { /* keep default */ }
  return redirect(res, back);
}

async function handleAddRoom(req, res, session) {
  const form = await readBody(req);
  const name = (form.get("name") || "").trim();
  const price = parseInt(form.get("price"), 10);
  const kostRaw = form.get("kost_id");
  let kostId = kostRaw ? parseInt(kostRaw, 10) : null;
  if (kostId) {
    const ok = await dbQuery("SELECT id FROM kosts WHERE id = ? AND owner_id = ?", [kostId, session.uid]);
    if (!ok.length) kostId = null;
  }
  if (name && Number.isFinite(price) && price >= 0) {
    await dbExecute("INSERT INTO rooms (owner_id, kost_id, name, price) VALUES (?, ?, ?, ?)",
      [session.uid, kostId, name, price]);
  }
  return redirect(res, kostId ? "/kost/" + kostId : "/rooms");
}

async function handleAddTenant(req, res, session) {
  const form = await readBody(req);
  const name = (form.get("name") || "").trim();
  const whatsapp = normalizeWa(form.get("whatsapp"));
  const roomRaw = form.get("room_id");
  const roomId = roomRaw ? parseInt(roomRaw, 10) : null;
  let dueDay = parseInt(form.get("due_day"), 10);
  if (!Number.isFinite(dueDay) || dueDay < 1) dueDay = 1;
  if (dueDay > 28) dueDay = 28;
  let back = "/tenants";
  if (name && whatsapp) {
    if (roomId) {
      const ok = await dbQuery("SELECT id, kost_id FROM rooms WHERE id = ? AND owner_id = ?", [roomId, session.uid]);
      if (!ok.length) return redirect(res, "/tenants");
      if (ok[0].kost_id) back = "/kost/" + ok[0].kost_id;
    }
    await dbExecute(
      "INSERT INTO tenants (owner_id, room_id, name, whatsapp, due_day) VALUES (?, ?, ?, ?, ?)",
      [session.uid, roomId, name, whatsapp, dueDay]);
  }
  return redirect(res, back);
}

async function handleDeactivateTenant(req, res, session) {
  const form = await readBody(req);
  const tenantId = parseInt(form.get("tenant_id"), 10);
  if (Number.isFinite(tenantId)) {
    await dbExecute("UPDATE tenants SET active = 0 WHERE id = ? AND owner_id = ?",
      [tenantId, session.uid]);
  }
  return redirect(res, "/tenants");
}

async function handleSaveSettings(req, res, session) {
  const form = await readBody(req);
  const preset = form.get("preset");
  let offset;
  if (preset === "custom") {
    offset = parseInt(form.get("custom_offset"), 10);
    if (!Number.isFinite(offset)) offset = -1;
  } else {
    offset = parseInt(preset, 10);
    if (!OFFSET_PRESETS.includes(offset)) offset = -1;
  }
  if (offset < -30) offset = -30;
  if (offset > 30) offset = 30;

  // v3 tenant-reminder settings: toggle, offset list (preset checkboxes +
  // free comma-separated extras), and payment instructions.
  const tenantEnabled = form.get("tenant_reminders_enabled") === "1" ? 1 : 0;
  const picked = form.getAll("tenant_offset").map((v) => parseInt(v, 10));
  const extras = parseTenantOffsets(form.get("tenant_offsets_custom") || "");
  let tenantOffsets = [...new Set([...picked, ...extras])]
    .filter((n) => Number.isFinite(n) && n >= -30 && n <= 30)
    .sort((a, b) => a - b);
  if (!tenantOffsets.length) tenantOffsets = [-3, -1];
  const paymentInfo = (form.get("payment_info") || "").trim().slice(0, 500);

  await dbExecute(
    `UPDATE owners
        SET reminder_offset_days = ?, tenant_reminders_enabled = ?,
            tenant_reminder_offsets = ?, payment_info = ?
      WHERE id = ?`,
    [offset, tenantEnabled, tenantOffsets.join(","), paymentInfo, session.uid]);
  return sendHtml(res, 200, await settingsPage(session,
    "Pengaturan disimpan. Pengingat untuk Anda pada " + offsetLabel(offset) +
    "; pengingat ke penyewa " + (tenantEnabled
      ? "AKTIF pada " + tenantOffsets.map(offsetLabel).join(", ")
      : "NONAKTIF") + "."));
}

async function handleCreateOwner(req, res, session) {
  const form = await readBody(req);
  const name = (form.get("name") || "").trim();
  const whatsapp = normalizeWa(form.get("whatsapp"));
  const password = form.get("password") || "";
  let message = "";
  if (name && whatsapp && password) {
    const existing = await dbQuery("SELECT id FROM owners WHERE whatsapp = ?", [whatsapp]);
    if (existing.length) {
      message = "Nomor WhatsApp sudah terdaftar.";
    } else {
      await dbExecute("INSERT INTO owners (name, whatsapp, password_hash) VALUES (?, ?, ?)",
        [name, whatsapp, hashPassword(password)]);
      message = "Akun pemilik " + name + " berhasil dibuat.";
    }
  }
  return sendHtml(res, 200, await adminPage(session, message));
}

// Protected on-demand trigger for an external scheduler (e.g. cron-job.org).
// Only exists when CRON_SECRET is set; constant-shape behavior otherwise.
async function handleRunChecks(req, res) {
  if (!CRON_SECRET) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Tidak ditemukan");
  }
  const given = req.headers["x-cron-secret"] || "";
  const a = Buffer.from(String(given));
  const b = Buffer.from(CRON_SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: false, error: "forbidden" }));
  }
  const summary = await runDailyChecks();
  res.writeHead(200, { "Content-Type": "application/json" });
  return res.end(JSON.stringify({ ok: true, ...summary }));
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const method = req.method;

    if (path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (path === "/internal/run-checks" && method === "POST") {
      return await handleRunChecks(req, res);
    }

    if (path === "/login" && method === "GET") {
      if (readSession(req)) return redirect(res, "/");
      return sendHtml(res, 200, loginPage());
    }
    if (path === "/login" && method === "POST") return await handleLogin(req, res);
    if (path === "/logout" && method === "POST") {
      res.writeHead(302, {
        Location: "/login",
        "Set-Cookie": "kost_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0",
      });
      return res.end();
    }

    const session = readSession(req);
    if (!session) return redirect(res, "/login");

    if (session.role === "admin") {
      if (path === "/admin" && method === "GET") return sendHtml(res, 200, await adminPage(session));
      if (path === "/admin/owners" && method === "POST") return await handleCreateOwner(req, res, session);
      return redirect(res, "/admin");
    }

    // Owner routes
    if (path === "/" && method === "GET") return sendHtml(res, 200, await dashboardPage(session));
    const kostMatch = path.match(/^\/kost\/(\d+)$/);
    if (kostMatch && method === "GET") {
      const page = await kostPage(session, parseInt(kostMatch[1], 10));
      if (page) return sendHtml(res, 200, page);
      return redirect(res, "/");
    }
    if (path === "/kosts" && method === "POST") return await handleCreateKost(req, res, session);
    if (path === "/rooms" && method === "GET") return sendHtml(res, 200, await roomsPage(session));
    if (path === "/rooms" && method === "POST") return await handleAddRoom(req, res, session);
    if (path === "/tenants" && method === "GET") return sendHtml(res, 200, await tenantsPage(session));
    if (path === "/tenants" && method === "POST") return await handleAddTenant(req, res, session);
    if (path === "/tenants/deactivate" && method === "POST") return await handleDeactivateTenant(req, res, session);
    if (path === "/payments" && method === "GET") return sendHtml(res, 200, await paymentsPage(session));
    const receiptMatch = path.match(/^\/payments\/(\d+)\/receipt$/);
    if (receiptMatch && method === "GET") {
      const page = await receiptPage(session, parseInt(receiptMatch[1], 10));
      if (page) return sendHtml(res, 200, page);
      return redirect(res, "/payments");
    }
    if (path === "/payments/mark" && method === "POST") return await handleMarkPaid(req, res, session);
    if (path === "/settings" && method === "GET") return sendHtml(res, 200, await settingsPage(session));
    if (path === "/settings" && method === "POST") return await handleSaveSettings(req, res, session);

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Tidak ditemukan");
  } catch (err) {
    console.error(err);
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Terjadi kesalahan pada server.");
  }
});

// Listen, retrying briefly on EADDRINUSE: during a host deploy handover the
// previous instance may still hold the port for a few seconds (seen on
// Altare during the v1 -> v2 swap, where the new instance exited with
// EADDRINUSE). Any other listen error is fatal.
function listenWithRetry(attemptsLeft) {
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE" && attemptsLeft > 0) {
      console.log("Port " + PORT + " busy (EADDRINUSE); retrying in 3s (" + attemptsLeft + " attempts left)");
      setTimeout(() => listenWithRetry(attemptsLeft - 1), 3000);
    } else {
      console.error("Listen failed:", err);
      process.exit(1);
    }
  });
  server.listen(PORT, "0.0.0.0", () => {
    console.log("Kost Tracker v3.1 listening on port " + PORT);
  });
}

async function start() {
  await migrate();
  console.log("Schema migration OK. WhatsApp provider: " + (activeWaProvider() || "dry-run"));
  listenWithRetry(10);
  // Daily check: once at startup, then on an hourly tick (date-based and
  // deduped via notifications_log, so repeat runs never double-notify).
  runDailyChecks().catch((err) => console.error("[checks] startup run failed:", err));
  setInterval(() => {
    runDailyChecks().catch((err) => console.error("[checks] scheduled run failed:", err));
  }, CHECK_INTERVAL_MS);
}

if (require.main === module) {
  start().catch((err) => {
    console.error("Startup failed:", err);
    process.exit(1);
  });
}

module.exports = {
  migrate, backfillDefaultKosts, ensurePaymentsForPeriod, runDailyChecks,
  activeWaProvider, sendReceiptForPayment, buildTenantMessage,
  buildReceiptMessage, receiptNumber, parseTenantOffsets, isValidWaNumber,
  server,
};
