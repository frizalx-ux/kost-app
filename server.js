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
 * v3.2 is another presentation-only pass: photographic backgrounds —
 * a warm bedroom photo full-bleed behind the login card (under a dark
 * gradient) and a sunlit facade photo as a subtle texture inside the
 * header band. Both images are embedded as base64 data URIs (Pexels
 * License photos, credited in README.md), so the app stays a single
 * self-contained file with no external requests. No behavior changes.
 *
 * v3.2.1 is a presentation-only bugfix: the login hero was painted on
 * main.auth, which still inherited the generic main rule's
 * max-width: 880px / margin: 0 auto, so on desktop the photo covered
 * only a centered 880px column (phones, narrower than 880px, were
 * unaffected). main.auth is now unconstrained (max-width: none,
 * width: 100%, min-height 100vh/100dvh) so the backdrop spans the
 * whole viewport; the card keeps its centered max-width styling.
 *
 * v3.3 adds a public funnel for prospective owners:
 *   - Anonymous visitors get a landing page at / (hero photo, benefits,
 *     "Cara Kerja" with sample reminder/kwitansi visuals, privacy line)
 *     instead of a bare redirect to /login; logged-in users are
 *     unaffected.
 *   - /minta-akses: a request-access form with staged commitment — a
 *     WhatsApp number OR an email is enough (both optional individually,
 *     one required). Honeypot + per-IP rate limit + dedupe (one pending
 *     request per contact). Each genuinely-new request WhatsApps the
 *     admin instantly (fire-and-forget; never stored in
 *     notifications_log).
 *   - Admin page /admin/requests: approve creates the owner account via
 *     the same code path as manual owner creation, with a generated
 *     password that is WhatsApped to the new owner exactly once; if the
 *     send fails, the password is flashed to the admin page once so it
 *     can be forwarded manually. Email-only requests cannot be approved
 *     until the admin adds a WhatsApp number to the request.
 *
 * v3.3.1 is a security patch (no feature or behavior changes):
 *   - The session cookie gains the Secure flag (the host serves
 *     HTTPS-only, so this is safe).
 *   - Login gains a per-account guard: after 5 consecutive failures the
 *     account locks for 5 minutes, doubling on each further lockout up
 *     to 1 hour; a successful login resets it. Keyed on the normalized
 *     WhatsApp number only — no IP headers — and numbers with no
 *     account behave identically, so nothing leaks account existence.
 *   - The request-access limiter no longer trusts the client-supplied
 *     first X-Forwarded-For hop: the key is the right-most hop (the one
 *     the proxy appended) or the socket address. A global ceiling of
 *     50 submissions/hour across all clients is added.
 *   - Admin WhatsApp alerts for new access requests are capped at 5
 *     individual messages per hour; further requests in the window are
 *     still recorded and are delivered as one summary message when the
 *     window ends, so a flood cannot get the service number banned.
 *     Owner-facing messages are not capped.
 *
 * v3.3.2 is a security patch (no feature or behavior changes):
 *   - The mark-paid handler no longer trusts the Referer pathname as
 *     its redirect target: a protocol-relative pathname ("//evil.com")
 *     satisfied the old startsWith("/") check and became an open
 *     redirect. Only the pages the form is actually posted from are
 *     honoured now ("/", "/payments", "/kost/<id>"); anything else
 *     falls back to "/".
 *   - The request-access limiter's per-client map is now bounded:
 *     keys whose hits all fall outside the window are swept, the map
 *     is capped at 1000 keys (the global ceiling still applies when
 *     the map is full), and the client key is truncated to 64 chars,
 *     so distinct-header floods cannot grow memory without limit.
 *   - The admin login branch fails closed: it can only match when a
 *     non-empty ADMIN_PASSWORD is configured, so a deployment missing
 *     that variable no longer accepts an empty password as admin. A
 *     startup warning flags the misconfiguration; owner logins are
 *     unaffected.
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
const os = require("os");
const fs = require("fs");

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

// v3.3.2: warn (but still start — owner logins must keep working)
// when the admin account is half-configured: with no ADMIN_PASSWORD
// the admin login branch can never match (fail-closed).
if (ADMIN_WHATSAPP && !ADMIN_PASSWORD) {
  console.warn("WARNING: ADMIN_WHATSAPP is set but ADMIN_PASSWORD is empty — " +
    "admin login is disabled until ADMIN_PASSWORD is configured.");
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

// Constant-time string compare (admin password). Both sides are hashed
// first so timingSafeEqual always sees equal-length buffers and the
// comparison leaks neither content nor length.
function constantTimeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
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
    "; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=" + Math.floor(SESSION_TTL_MS / 1000);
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
  // v3.3: public request-access funnel. Contact is staged: a WhatsApp
  // number OR an email is enough to ask, so whatsapp and email are both
  // nullable (at least one is enforced by the form handler, not the DB).
  `CREATE TABLE IF NOT EXISTS access_requests(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     whatsapp TEXT,
     email TEXT,
     city TEXT NOT NULL DEFAULT '',
     rooms_count INTEGER,
     note TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'pending',
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     decided_at TEXT,
     owner_id INTEGER REFERENCES owners(id)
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
  // v3.4: admin can deactivate an owner (blocks login + all automatic
  // WhatsApp messages) without deleting any of their data.
  await addColumnIfMissing("owners", "active",
    "active INTEGER NOT NULL DEFAULT 1");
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
       JOIN owners o ON o.id = t.owner_id
      WHERE t.active = 1 AND o.active = 1` + (ownerId ? " AND t.owner_id = ?" : "");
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
         JOIN owners o ON o.id = p.owner_id
         JOIN tenants t ON t.id = p.tenant_id
         LEFT JOIN rooms r ON r.id = t.room_id
         LEFT JOIN kosts k ON k.id = r.kost_id
        WHERE p.id = ? AND o.active = 1`, [paymentId]);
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
      WHERE p.status = 'unpaid' AND p.due_date IS NOT NULL AND o.active = 1`);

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
        AND t.active = 1 AND o.active = 1 AND o.tenant_reminders_enabled = 1`);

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

// v3.2 photographic backgrounds, embedded as base64 data URIs so the app
// stays a single self-contained file (no external requests at runtime).
// HERO_BG: warm wooden bedroom in daylight — photo by Curtis Adams on
// Pexels (https://www.pexels.com/photo/wooden-bedframe-in-a-bedroom-12119235/),
// Pexels License (free to use). HEADER_BG: sunlit apartment facade —
// Pexels photo 28241644 (https://images.pexels.com/photos/28241644/),
// Pexels License (free to use). Both compressed JPEGs (hero 1280px,
// header 980px crop) with metadata stripped.
const HERO_BG = "data:image/jpeg;base64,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";
const HEADER_BG = "data:image/jpeg;base64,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";
const EMPTY_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11.2 12 4.5l8 6.7"/><path d="M6.2 9.8V19a1 1 0 0 0 1 1h9.6a1 1 0 0 0 1-1V9.8"/></svg>`;
function emptyState(text) {
  return `<div class="empty-state">${EMPTY_ICON}<p>${esc(text)}</p></div>`;
}

function layout(title, session, content) {
  const nav = session ? `
    <nav aria-label="Menu utama">
      ${session.role === "admin"
        ? `<a href="/admin">Admin</a><a href="/admin/requests">Permintaan Akses</a>`
        : `<a href="/">Dashboard</a><a href="/rooms">Kamar</a><a href="/tenants">Penyewa</a><a href="/payments">Pembayaran</a><a href="/settings">Pengaturan</a>`}
      <form method="post" action="/logout" class="inline nav-logout"><button type="submit" class="linkbtn">Keluar (${esc(session.name)})</button></form>
    </nav>` : "";

  const bgStyle = session
    ? `<style>header { background-image: linear-gradient(125deg, rgba(8,66,38,.94), rgba(16,118,67,.90) 58%, rgba(208,104,70,.86) 135%), url("${HEADER_BG}"); background-size: cover; background-position: center 42%; }</style>`
    : `<style>main.auth { background-image: radial-gradient(circle at 50% 35%, rgba(20,54,34,.28), rgba(10,24,16,.84) 75%), linear-gradient(160deg, rgba(43,28,12,.52), rgba(12,34,21,.76) 55%, rgba(7,24,15,.88)), url("${HERO_BG}"); background-size: cover; background-position: center; background-attachment: fixed; }
  .authcard { background: rgba(255,253,249,.93); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); }</style>`;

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
    --bg: #faf6ef; --surface: #ffffff; --surface-warm: #fdfbf7;
    --ink: #261c11; --ink-2: #524334;
    --muted: #786651; --line: #e6d7be; --line-soft: #efe3cf;
    --green: #0e7a43; --green-dark: #0a5c32; --green-ink: #0a6837;
    --terra: #dd7452;
    --radius: 16px;
    --shadow: 0 2px 4px rgba(45,30,12,.04), 0 18px 42px rgba(45,30,12,.10);
    --shadow-sm: 0 1px 2px rgba(45,30,12,.04), 0 4px 14px rgba(45,30,12,.05);
    --shadow-auth: 0 24px 64px rgba(8,22,14,.42), 0 4px 16px rgba(8,22,14,.18), inset 0 1px 0 rgba(255,255,255,.85);
    --ring: 0 0 0 3.5px rgba(14,122,67,.20);
  }
  * { box-sizing: border-box; }
  body {
    font-family: "Plus Jakarta Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
    margin: 0; background-color: var(--bg); color: var(--ink); line-height: 1.5;
    background-image: radial-gradient(rgba(120,102,81,.13) 1px, transparent 1px);
    background-size: 22px 22px;
    font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased;
  }

  @keyframes fadeUp {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 1; transform: translateY(0); }
  }

  /* ---------- Sticky Frosted Header ---------- */
  header {
    position: sticky; top: 0; z-index: 20; color: #fff;
    background: linear-gradient(120deg, #0a5430, #12834a 58%, #dd7452 135%);
    box-shadow: 0 8px 24px rgba(10,84,48,.22);
    border-bottom: 1px solid rgba(255,255,255,.16);
  }
  @media (max-width: 719px) { header { position: static; } }
  .header-in { max-width: 920px; margin: 0 auto; padding: 13px 16px 14px; }
  .brand { display: flex; align-items: center; gap: 10px; }
  .brandmark {
    display: inline-flex; align-items: center; justify-content: center; flex: none;
    width: 35px; height: 35px; border-radius: 10px;
    background: rgba(255,255,255,.16);
    box-shadow: inset 0 1px 0 rgba(255,255,255,.35), 0 2px 8px rgba(0,0,0,.12);
  }
  .brandmark svg { width: 20px; height: 20px; }
  .brandname { font-size: 19px; font-weight: 800; letter-spacing: -.015em; }
  .brandname .dot { color: #ffd9a0; }
  nav { display: flex; gap: 6px; align-items: center; margin-top: 11px; flex-wrap: wrap; }
  .nav-logout { margin-left: auto; }
  @media (max-width: 640px) { .nav-logout { margin-left: 0; } }
  nav a, .linkbtn {
    color: #fff; text-decoration: none; font-weight: 600; font-size: 13px;
    min-height: 38px; display: inline-flex; align-items: center;
    padding: 7px 14px; border-radius: 999px;
    background: rgba(255,255,255,.13); border: 1px solid rgba(255,255,255,.12);
    backdrop-filter: blur(6px); font-family: inherit; cursor: pointer;
    transition: background .15s ease, border-color .15s ease, transform .12s ease;
  }
  nav a:hover, .linkbtn:hover { background: rgba(255,255,255,.26); border-color: rgba(255,255,255,.32); transform: translateY(-1px); }
  nav a:focus-visible, .linkbtn:focus-visible { outline: none; box-shadow: 0 0 0 3px rgba(255,255,255,.55); }

  /* ---------- Main & Auth Viewport ---------- */
  main { max-width: 920px; margin: 0 auto; padding: 26px 16px 56px; }
  main.auth {
    max-width: none; margin: 0; width: 100%; min-height: 100vh; min-height: 100dvh;
    display: flex; align-items: center; justify-content: center; padding: 28px 16px;
  }

  .authcard {
    position: relative; width: 100%; max-width: 416px;
    background: var(--surface); border: 1px solid rgba(255,255,255,.55);
    border-radius: 22px; box-shadow: var(--shadow-auth);
    padding: 34px 30px 28px; animation: fadeUp .38s ease both;
  }
  .authcard.wide { max-width: 620px; }
  .authcard.wide.landing { max-width: 940px; padding: 34px 34px 30px; }
  @media (max-width: 600px) { .authcard, .authcard.wide.landing { padding: 26px 20px 24px; border-radius: 18px; } }

  .authhero { text-align: center; margin-bottom: 22px; }
  .authhero .brandmark {
    width: 58px; height: 58px; border-radius: 17px;
    background: linear-gradient(135deg, #0a5430, #138c50 58%, #dd7452 145%);
    box-shadow: 0 12px 24px rgba(10,84,48,.30), inset 0 1px 0 rgba(255,255,255,.35);
  }
  .authhero .brandmark svg { width: 30px; height: 30px; }
  .authpill {
    display: inline-flex; align-items: center; gap: 6px; margin-top: 12px;
    padding: 4px 11px; border-radius: 999px;
    background: #eef8f2; border: 1px solid #cde7d6; color: var(--green-ink);
    font-size: 11.5px; font-weight: 700; letter-spacing: .02em;
  }
  .authpill::before {
    content: ""; width: 6px; height: 6px; border-radius: 50%;
    background: #14a35b; box-shadow: 0 0 0 3px rgba(20,163,91,.18);
  }
  .authhero h2 { font-size: 26px; margin: 10px 0 6px; font-weight: 800; letter-spacing: -.025em; color: var(--ink); }
  .authhero .tagline { color: var(--muted); font-size: 14px; margin: 0 auto; max-width: 440px; line-height: 1.55; }

  /* ---------- Dashboard & Stat Cards ---------- */
  .greet { margin: 2px 0 6px; }
  .greet h2 { font-size: 26px; margin: 0 0 4px; font-weight: 800; letter-spacing: -.025em; }
  .greet .sub { color: var(--muted); font-size: 14px; }

  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 18px 0 12px; }
  .card {
    background: var(--surface); border-radius: var(--radius); padding: 18px 16px;
    box-shadow: var(--shadow-sm); border: 1px solid var(--line-soft);
    transition: transform .15s ease, box-shadow .15s ease, border-color .15s ease;
    animation: fadeUp .32s ease both;
  }
  .card:hover { transform: translateY(-2px); box-shadow: var(--shadow); border-color: var(--line); }
  .card .num { font-size: clamp(21px, 5vw, 27px); font-weight: 800; line-height: 1.15; letter-spacing: -.02em; }
  .card .lbl { font-size: 12.5px; color: var(--muted); margin-top: 5px; font-weight: 600; }
  .card.warn { border-color: #f3cbc3; background: linear-gradient(180deg, #fff8f7, #fff); }
  .card.warn .num { color: #b02a1e; }
  .card.good { border-color: #cde7d6; background: linear-gradient(180deg, #f6fbf8, #fff); }
  .card.good .num { color: var(--green-ink); }

  /* ---------- Kost Cards ---------- */
  .kostcard {
    display: block; background: var(--surface); border-radius: var(--radius); padding: 18px 20px; margin-bottom: 12px;
    box-shadow: var(--shadow-sm); border: 1px solid var(--line-soft); border-left: 5px solid #ccc;
    text-decoration: none; color: inherit;
    transition: transform .15s ease, box-shadow .15s ease, border-color .15s ease;
  }
  .kostcard:hover { transform: translateY(-2px); box-shadow: var(--shadow); border-color: var(--line); }
  .kostcard .row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; flex-wrap: wrap; }
  .kostcard h3 { margin: 0; font-size: 18px; font-weight: 800; letter-spacing: -.015em; }
  .citybadge {
    font-size: 11.5px; padding: 4px 10px; border-radius: 999px; font-weight: 700;
    background: #fdf0e2; color: #a8541c; border: 1px solid #f4d8ba; white-space: nowrap;
  }
  .koststats { display: flex; gap: 18px; flex-wrap: wrap; margin-top: 11px; padding-top: 10px; border-top: 1px solid #f4ecde; font-size: 13px; color: var(--ink-2); }
  .koststats b { color: var(--ink); }

  /* ---------- List Items & Badges ---------- */
  .item {
    background: var(--surface); border-radius: 14px; padding: 15px 17px; margin-bottom: 10px;
    box-shadow: var(--shadow-sm); border: 1px solid var(--line-soft);
    transition: border-color .15s ease, box-shadow .15s ease;
  }
  .item:hover { border-color: var(--line); box-shadow: var(--shadow); }
  .item .row { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
  .item .row > div:first-child { min-width: 0; }
  .badge {
    display: inline-flex; align-items: center; gap: 5px;
    font-size: 11.5px; padding: 4px 10px; border-radius: 999px; font-weight: 700;
    letter-spacing: .01em; white-space: nowrap;
  }
  .badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .85; }
  .paid { background: #e2f3e9; color: #0b6b39; }
  .duesoon { background: #faf0d3; color: #86600a; }
  .overdue, .unpaid { background: #fae7e3; color: #9c2b1d; }
  .pending { background: #e8eef4; color: #3c5a75; }
  .empty { background: #efede7; color: #6f6a5c; }

  /* ---------- Room Map Tiles ---------- */
  .gridwrap{overflow-x:auto;background:#fff;border:1px solid var(--line);border-radius:14px} table.grid{width:100%;border-collapse:collapse;font-size:13.5px} table.grid th,table.grid td{padding:10px 12px;text-align:left;border-bottom:1px solid var(--line);white-space:nowrap} table.grid th{background:#f7f3ea;font-size:12px;text-transform:uppercase;letter-spacing:.04em} .filterbar{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0} .filterbar input,.filterbar select{flex:1;min-width:160px}
  .roomgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)); gap: 12px; }
  .roomtile {
    border-radius: var(--radius); padding: 16px; border: 1px solid var(--line-soft);
    background: var(--surface); box-shadow: var(--shadow-sm);
    transition: transform .15s ease, box-shadow .15s ease;
  }
  .roomtile:hover { transform: translateY(-2px); box-shadow: var(--shadow); }
  .roomtile .rname { font-weight: 800; font-size: 15.5px; margin-bottom: 2px; letter-spacing: -.01em; }
  .roomtile .rprice { font-size: 12.5px; color: var(--muted); margin-bottom: 10px; }
  .roomtile .rtenant { font-size: 13px; margin-top: 10px; padding-top: 8px; border-top: 1px dashed rgba(120,102,81,.22); }
  .roomtile.st-paid { border-color: #bfe2cc; background: linear-gradient(180deg, #f4faf6, #ffffff); }
  .roomtile.st-duesoon { border-color: #ead7a1; background: linear-gradient(180deg, #fdf9ec, #ffffff); }
  .roomtile.st-overdue { border-color: #eec1b8; background: linear-gradient(180deg, #fdf3f1, #ffffff); }
  .roomtile.st-empty { border-color: #e4ded0; background: #fbfaf7; }
  .roomtile.st-pending { border-color: #c8d8e6; background: linear-gradient(180deg, #f5f8fb, #ffffff); }

  /* ---------- Buttons ---------- */
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 7px;
    min-height: 44px; background: linear-gradient(180deg, #118b4d, #0c6b3b); color: #fff;
    border: 1px solid rgba(9,74,41,.35); border-radius: 12px; padding: 10px 18px;
    font-size: 14.5px; font-weight: 700; text-decoration: none; cursor: pointer; font-family: inherit;
    box-shadow: 0 4px 12px rgba(14,122,67,.22), inset 0 1px 0 rgba(255,255,255,.22);
    transition: filter .15s ease, transform .1s ease, box-shadow .15s ease;
  }
  .btn:hover { filter: brightness(1.06); transform: translateY(-1px); box-shadow: 0 8px 18px rgba(14,122,67,.28), inset 0 1px 0 rgba(255,255,255,.25); }
  .btn:active { transform: translateY(1px); }
  .btn:focus-visible { outline: none; box-shadow: var(--ring); }
  .btn.secondary {
    background: #f4ede0; color: #4a3a28; border-color: #e2d3ba;
    box-shadow: 0 1px 2px rgba(45,30,12,.04);
  }
  .btn.secondary:hover { background: #ebe0cc; filter: none; box-shadow: 0 3px 8px rgba(45,30,12,.08); }
  .btn.danger { background: linear-gradient(180deg, #c73229, #a4221a); border-color: rgba(140,20,14,.35); box-shadow: 0 4px 12px rgba(179,38,30,.22); }
  .btn.wa { background: linear-gradient(180deg, #25cc63, #1cb253); color: #032e0d; border-color: rgba(18,130,58,.25); box-shadow: 0 4px 12px rgba(32,189,90,.22); }
  .btn.small { min-height: 40px; padding: 7px 13px; font-size: 13px; border-radius: 10px; }

  /* ---------- Forms, Inputs & Password Toggle ---------- */
  form.inline { display: inline; }
  .formbox {
    background: var(--surface); border-radius: var(--radius); padding: 22px;
    box-shadow: var(--shadow-sm); border: 1px solid var(--line-soft);
  }
  label { display: block; font-size: 12.5px; font-weight: 700; margin: 14px 0 6px; color: #463727; letter-spacing: .01em; }
  input, select, textarea {
    width: 100%; min-height: 46px; padding: 10px 13px; border: 1px solid #d9cbb3;
    border-radius: 11px; font-size: 14.5px; font-family: inherit;
    background: var(--surface-warm); color: var(--ink);
    box-shadow: inset 0 1px 2px rgba(44,33,21,.03);
    transition: border-color .15s ease, box-shadow .15s ease, background .15s ease;
  }
  textarea { min-height: 0; }
  input[type="checkbox"], input[type="radio"] { width: auto; min-height: 0; accent-color: var(--green); box-shadow: none; }
  input:focus, select:focus, textarea:focus { outline: none; background: #fff; border-color: var(--green); box-shadow: var(--ring); }

  .input-wrap { position: relative; display: flex; align-items: center; }
  .input-wrap input { padding-right: 84px; }
  .pw-toggle {
    position: absolute; right: 8px; background: #f3ecdd; border: 1px solid #e2d4bc; color: #4a3a28;
    border-radius: 8px; padding: 5px 10px; font-size: 11.5px; font-weight: 700;
    font-family: inherit; cursor: pointer; transition: background .15s ease;
  }
  .pw-toggle:hover { background: #e8dcc6; }

  .error, .okbox {
    display: flex; align-items: flex-start; gap: 9px;
    padding: 11px 14px; border-radius: 11px; margin-bottom: 14px; font-size: 13.5px; font-weight: 600; line-height: 1.45;
  }
  .error { background: #fdf0ed; color: #9c2b1d; border: 1px solid #f2c9c0; border-left: 4px solid #c63928; }
  .okbox { background: #ecf8f1; color: #0b6b39; border: 1px solid #c3e6cf; border-left: 4px solid #0e7a43; }
  .muted { color: var(--muted); font-size: 13px; }
  h2 { font-size: 18px; margin: 28px 0 12px; font-weight: 800; letter-spacing: -.015em; }
  h2:first-child { margin-top: 0; }

  .empty-state {
    text-align: center; color: var(--muted); font-size: 14px; padding: 26px 16px;
    background: var(--surface); border: 1px dashed #d8c8ae; border-radius: var(--radius); margin-bottom: 12px;
  }
  .empty-state svg { width: 28px; height: 28px; opacity: .5; margin-bottom: 8px; }
  .empty-state p { margin: 0; }

  .swatches { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
  .swatches label { margin: 0; cursor: pointer; }
  .swatches input { position: absolute; opacity: 0; width: auto; }
  .swatch { display: inline-block; width: 34px; height: 34px; border-radius: 50%; border: 3px solid transparent; transition: transform .12s ease; }
  .swatches input:checked + .swatch { border-color: #261c11; transform: scale(1.08); }
  .radios label { display: flex; gap: 9px; align-items: center; font-weight: 600; margin: 4px 0; min-height: 36px; cursor: pointer; }
  .radios input { width: auto; flex: none; }
  .logmsg { white-space: pre-wrap; font-size: 13px; color: var(--ink-2); margin-top: 8px; padding-top: 8px; border-top: 1px dashed #ede2ce; line-height: 1.55; }
  .backlink { font-size: 13.5px; font-weight: 700; color: var(--green-dark); text-decoration: none; }
  .backlink:hover { text-decoration: underline; }

  /* ---------- Landing Page 2-Column Showcase ---------- */
  .landing-grid { display: grid; grid-template-columns: 1fr 1.05fr; gap: 30px; align-items: start; margin-top: 10px; }
  @media (max-width: 820px) { .landing-grid { grid-template-columns: 1fr; gap: 22px; } }
  .landing-h { font-size: 23px; font-weight: 800; letter-spacing: -.02em; margin: 0 0 8px; line-height: 1.2; text-align: left; }
  .benefits { list-style: none; margin: 14px 0 4px; padding: 0; text-align: left; }
  .benefits li { position: relative; padding: 7px 0 7px 31px; font-size: 14.5px; color: var(--ink-2); }
  .benefits li::before {
    content: "✓"; position: absolute; left: 1px; top: 8px; width: 20px; height: 20px;
    border-radius: 50%; background: #e2f3e9; color: #0b6b39; font-size: 12px;
    font-weight: 800; display: inline-flex; align-items: center; justify-content: center;
  }
  .cta-row { display: flex; gap: 10px; margin-top: 20px; flex-wrap: wrap; }
  .cta-row .btn { flex: 1 1 150px; }
  .howto { text-align: left; background: #f8f4eb; border: 1px solid var(--line-soft); border-radius: 16px; padding: 20px; }
  .howto h3 { font-size: 15.5px; margin: 0 0 10px; font-weight: 800; letter-spacing: -.01em; }
  .steps { margin: 0 0 8px; padding-left: 20px; font-size: 13.5px; color: var(--ink-2); }
  .steps li { margin: 6px 0; }
  .steps b { color: var(--ink); }
  .mocklabel {
    font-size: 11px; font-weight: 800; color: var(--muted); text-transform: uppercase;
    letter-spacing: .06em; margin: 14px 0 6px;
  }
  .mockchat { background: #e5ddd5; border: 1px solid #d5cbc0; border-radius: 14px; padding: 12px; }
  .mockbubble {
    background: #ffffff; border-radius: 4px 12px 12px 12px; padding: 10px 12px;
    font-size: 12.5px; white-space: pre-wrap; line-height: 1.55; color: var(--ink);
    box-shadow: 0 1px 2px rgba(45,30,12,.10);
  }
  .mockreceipt {
    background: #fff; border: 1px solid #e6d7be; border-top: 3px solid var(--green);
    border-radius: 12px; padding: 14px 16px; font-size: 13px; box-shadow: var(--shadow-sm);
  }
  .mockreceipt .rtitle { font-weight: 800; text-align: center; letter-spacing: .03em; margin-bottom: 8px; padding-bottom: 7px; border-bottom: 1px dashed #e6d7be; }
  .mockreceipt .rrow { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0; }
  .mockreceipt .rrow span:first-child { color: var(--muted); }
  .mockreceipt .lunas { color: #0b6b39; font-weight: 800; }
  .privacy-note { font-size: 12px; color: var(--muted); text-align: left; margin: 14px 0 0; line-height: 1.55; }
  .hp { position: absolute !important; left: -9999px !important; top: -9999px; width: 1px; height: 1px; opacity: 0; }
  a:focus-visible { outline: none; box-shadow: var(--ring); border-radius: 6px; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
</style>
${bgStyle}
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
        <div><span class="authpill">Tagihan &amp; Kwitansi Otomatis</span></div>
        <h2>Kost Tracker</h2>
        <p class="tagline">Kelola kost Anda dengan tenang — tagihan, pengingat, dan kwitansi berjalan otomatis.</p>
      </div>
      ${error ? `<div class="error"><span>!</span><span>${esc(error)}</span></div>` : ""}
      <form method="post" action="/login">
        <label for="login-wa">Nomor WhatsApp</label>
        <input id="login-wa" name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" autocomplete="username" required>
        <label for="login-pw">Kata Sandi</label>
        <div class="input-wrap">
          <input id="login-pw" name="password" type="password" placeholder="Masukkan kata sandi" autocomplete="current-password" required>
          <button type="button" class="pw-toggle" id="pw-toggle" aria-label="Tampilkan kata sandi">Lihat</button>
        </div>
        <p style="margin:20px 0 0;"><button class="btn" type="submit" style="width:100%;">Masuk</button></p>
      </form>
      <p class="muted" style="text-align:center; margin:18px 0 0;">Belum punya akun? <a class="backlink" href="/minta-akses">Minta akses</a></p>
    </div>
    <script>
      (function () {
        var btn = document.getElementById("pw-toggle");
        var pw = document.getElementById("login-pw");
        if (!btn || !pw) return;
        btn.addEventListener("click", function () {
          var show = pw.type === "password";
          pw.type = show ? "text" : "password";
          btn.textContent = show ? "Tutup" : "Lihat";
          btn.setAttribute("aria-label", show ? "Sembunyikan kata sandi" : "Tampilkan kata sandi");
        });
      })();
    </script>`);
}

// ---------------------------------------------------------------------------
// v3.3 public funnel: landing page + request-access form + admin handling
// ---------------------------------------------------------------------------

// Sample texts for the landing page's "Cara Kerja" mock visuals. These
// mirror buildTenantMessage / buildReceiptMessage with sample data, so
// what a prospect sees is exactly what the app sends.
const SAMPLE_REMINDER_TEXT =
  "Halo Andi, semoga sehat selalu.\n" +
  "Ini pengingat pembayaran dari Kost Melati (Kamar 3).\n" +
  "Tagihan sewa periode Januari 2027 sebesar Rp1.500.000 akan jatuh tempo 3 hari lagi, pada 17 Januari 2027.\n" +
  "Info pembayaran: Transfer BCA 1234567890 a.n. Pemilik Kost\n" +
  "Mohon pembayaran dilakukan tepat waktu. Terima kasih.\n" +
  "— Kost Melati via Kost Tracker";

function landingPage() {
  return layout("Selamat Datang", null, `
    <div class="authcard wide landing">
      <div class="authhero" style="margin-bottom:18px;">
        <span class="brandmark">${BRAND_SVG}</span>
        <div><span class="authpill">Untuk Pemilik Kost Indonesia</span></div>
        <h2>Kost Tracker</h2>
        <p class="tagline">Kelola kost Anda dengan tenang — tagihan, pengingat, dan kwitansi berjalan otomatis.</p>
      </div>
      <div class="landing-grid">
        <div>
          <p class="landing-h">Kelola kost tanpa drama tagihan.</p>
          <ul class="benefits">
            <li>Semua kost, kamar, dan penghuni dalam satu dashboard</li>
            <li>Pengingat WhatsApp otomatis ke penghuni sebelum jatuh tempo</li>
            <li>Kwitansi digital terkirim otomatis saat pembayaran lunas</li>
            <li>Pantau okupansi dan pemasukan bulan ini sekilas</li>
          </ul>
          <div class="cta-row">
            <a class="btn" href="/minta-akses">Minta Akses</a>
            <a class="btn secondary" href="/login">Masuk</a>
          </div>
          <p class="privacy-note">Kontakmu hanya dipakai untuk menghubungimu soal akses. Tidak dibagikan ke pihak lain, dan tidak ada pesan promosi.</p>
        </div>
        <div class="howto">
          <h3>Cara Kerja</h3>
          <ol class="steps">
            <li><b>Daftar kost &amp; kamar</b> — tambahkan kost, kamar, dan penghuni Anda sekali saja.</li>
            <li><b>Pengingat otomatis ke penghuni</b> — penghuni menerima WhatsApp sebelum jatuh tempo; Anda cukup memantau.</li>
            <li><b>Tandai lunas, kwitansi terkirim</b> — sekali klik, penghuni langsung menerima kwitansi digital.</li>
          </ol>
          <p class="mocklabel">Contoh pengingat WhatsApp ke penghuni</p>
          <div class="mockchat"><div class="mockbubble">${esc(SAMPLE_REMINDER_TEXT)}</div></div>
          <p class="mocklabel">Contoh kwitansi digital</p>
          <div class="mockreceipt">
            <div class="rtitle">KWITANSI / BUKTI PEMBAYARAN</div>
            <div class="rrow"><span>No</span><b>KW-202701-0001</b></div>
            <div class="rrow"><span>Kost</span><b>Kost Melati</b></div>
            <div class="rrow"><span>Kamar</span><b>Kamar 3</b></div>
            <div class="rrow"><span>Penyewa</span><b>Andi</b></div>
            <div class="rrow"><span>Periode</span><b>Januari 2027</b></div>
            <div class="rrow"><span>Jumlah</span><b>Rp1.500.000</b></div>
            <div class="rrow"><span>Status</span><span class="lunas">LUNAS</span></div>
          </div>
        </div>
      </div>
    </div>`);
}

function requestAccessPage(error, values) {
  const v = values || {};
  return layout("Minta Akses", null, `
    <div class="authcard wide">
      <div class="authhero">
        <span class="brandmark">${BRAND_SVG}</span>
        <h2>Minta Akses</h2>
        <p class="tagline">Ceritakan sedikit tentang kost Anda — kami akan menghubungimu untuk membuatkan akun.</p>
      </div>
      ${error ? `<div class="error">${esc(error)}</div>` : ""}
      <form method="post" action="/minta-akses">
        <label>Nama</label>
        <input name="name" value="${esc(v.name || "")}" autocomplete="name" required>
        <label>Nomor WhatsApp — untuk login &amp; pengiriman akses</label>
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" value="${esc(v.whatsapp || "")}" autocomplete="tel">
        <label>Email — kalau belum mau berbagi nomor WhatsApp</label>
        <input name="email" type="email" placeholder="nama@email.com" value="${esc(v.email || "")}" autocomplete="email">
        <label>Kota</label>
        <input name="city" value="${esc(v.city || "")}" autocomplete="address-level2" required>
        <label>Perkiraan jumlah kamar <span class="muted">(opsional)</span></label>
        <input name="rooms_count" type="number" min="1" max="100000" inputmode="numeric" value="${esc(v.rooms_count || "")}">
        <label>Catatan <span class="muted">(opsional)</span></label>
        <textarea name="note" rows="3" maxlength="300">${esc(v.note || "")}</textarea>
        <div class="hp" aria-hidden="true"><label>Website<input name="website" tabindex="-1" autocomplete="off"></label></div>
        <p style="margin:20px 0 0;"><button class="btn" type="submit" style="width:100%;">Kirim Permintaan</button></p>
      </form>
      <p class="privacy-note">Kontakmu hanya dipakai untuk menghubungimu soal akses dan membuat akun. Tidak dibagikan ke pihak lain, dan tidak ada pesan promosi.</p>
      <p class="muted" style="text-align:center; margin:14px 0 0;">Sudah punya akun? <a class="backlink" href="/login">Masuk</a></p>
    </div>`);
}

function requestAccessSuccessPage() {
  return layout("Permintaan Terkirim", null, `
    <div class="authcard">
      <div class="authhero">
        <span class="brandmark">${BRAND_SVG}</span>
        <h2>Terima Kasih!</h2>
      </div>
      <div class="okbox">Terima kasih! Permintaanmu sudah kami terima. Kami akan menghubungimu melalui kontak yang kamu berikan untuk membuatkan akun.</div>
      <p style="margin:16px 0 0;"><a class="btn secondary" href="/" style="width:100%;">Kembali ke Beranda</a></p>
    </div>`);
}

// A short-lived, single-use flash message store for admin redirects
// (used to show a generated password exactly once after an approval).
const flashStore = new Map();
function setFlash(payload) {
  const token = crypto.randomBytes(16).toString("hex");
  flashStore.set(token, { ...payload, exp: Date.now() + 10 * 60 * 1000 });
  return token;
}
function takeFlash(token) {
  const entry = flashStore.get(token);
  if (!entry) return null;
  flashStore.delete(token);
  return Date.now() > entry.exp ? null : entry;
}

// In-memory rate limits for the public form (v3.3.1):
//  - per-client: at most ACCESS_RATE_MAX submissions per rolling hour.
//    The client key is the RIGHT-MOST X-Forwarded-For hop — the address
//    the proxy itself appended for the actual connection — never the
//    first hop, which is client-supplied and freely spoofable (before
//    v3.3.1 the first hop was used, so rotating fake XFF values bypassed
//    the limit entirely). Without XFF, the socket address is used.
//  - global: at most ACCESS_GLOBAL_MAX submissions per rolling hour
//    across ALL clients, so a distributed flood still trips a ceiling.
// Returns false when allowed, or "ip" / "global" naming the limit that
// tripped. Rate limiting only — never used for auth.
const ACCESS_RATE_MAX = 5;
const ACCESS_GLOBAL_MAX = 50;
const ACCESS_RATE_WINDOW_MS = 60 * 60 * 1000;
// v3.3.2: the per-client map is bounded. Before, every distinct key
// (up to a full ~16 KB header value) was kept forever, so a flood of
// distinct X-Forwarded-For values grew memory without limit. Now:
// keys are truncated to 64 chars, keys whose hits have all aged out
// of the window are swept before each insert of a new key, and the
// map is capped at ACCESS_HITS_MAX_KEYS keys — when full, a new key
// is simply not tracked per-client (the global ceiling above still
// bounds total volume, so protection never depends on the map).
const ACCESS_HITS_MAX_KEYS = 1000;
const accessHits = new Map();
let accessGlobalHits = [];
function sweepAccessHits(now) {
  for (const [key, stamps] of accessHits) {
    const live = stamps.filter((t) => now - t < ACCESS_RATE_WINDOW_MS);
    if (live.length) accessHits.set(key, live);
    else accessHits.delete(key);
  }
}
function accessRateLimited(ip) {
  const now = Date.now();
  accessGlobalHits = accessGlobalHits.filter((t) => now - t < ACCESS_RATE_WINDOW_MS);
  if (accessGlobalHits.length >= ACCESS_GLOBAL_MAX) return "global";
  const known = accessHits.has(ip);
  const arr = (accessHits.get(ip) || []).filter((t) => now - t < ACCESS_RATE_WINDOW_MS);
  if (arr.length >= ACCESS_RATE_MAX) {
    accessHits.set(ip, arr);
    return "ip";
  }
  if (known) {
    arr.push(now);
    accessHits.set(ip, arr);
  } else {
    sweepAccessHits(now);
    if (accessHits.size < ACCESS_HITS_MAX_KEYS) accessHits.set(ip, [now]);
  }
  accessGlobalHits.push(now);
  return false;
}
function clientIp(req) {
  const hops = String(req.headers["x-forwarded-for"] || "")
    .split(",").map((h) => h.trim()).filter(Boolean);
  const key = hops.length ? hops[hops.length - 1] : (req.socket.remoteAddress || "unknown");
  return key.slice(0, 64);
}

function isValidEmail(raw) {
  const e = String(raw || "").trim().toLowerCase();
  return e.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
}

// Generated owner password: 12 chars from a readable alphabet with no
// ambiguous characters (no 0/O, 1/l/I, o).
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
function generatePassword() {
  let out = "";
  for (let i = 0; i < 12; i++) out += PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)];
  return out;
}

// Instant admin notification for a genuinely-new access request.
// Fire-and-forget by contract: it NEVER throws and never touches
// notifications_log (that table is only for payment notifications), so
// a gateway problem can never break a public submission. In dry-run
// mode the notification is only logged.
//
// v3.3.1 cap: at most ADMIN_ALERT_MAX individual alerts per rolling
// hour. Further requests in the window are STILL recorded in
// access_requests exactly as before — only the WhatsApp alert is held —
// and the held alerts go out as ONE summary message when the window
// ends (a timer flushes them; flushAdminAlertSummary() can also be
// called directly). This stops a flood of fake requests from making
// the service number spam the admin, which could get that number
// rate-limited or banned by WhatsApp and kill tenant reminders for
// every owner. State is in memory, like the rate limiter above. Only
// these admin alerts are capped — owner-facing messages (tenant
// reminders, receipts, approval logins) are never affected.
const ADMIN_ALERT_MAX = 5;
const ADMIN_ALERT_WINDOW_MS = 60 * 60 * 1000;
let adminAlertTimes = [];
let adminAlertHeld = [];
let adminAlertTimer = null;

function buildAdminAccessMessage(row) {
  const lines = [
    "Permintaan akses Kost Tracker baru:",
    "Nama: " + row.name,
  ];
  if (row.whatsapp) lines.push("WhatsApp: " + row.whatsapp);
  if (row.email) lines.push("Email: " + row.email);
  lines.push("Kota: " + row.city);
  if (row.rooms_count) lines.push("Perkiraan kamar: " + row.rooms_count);
  if (row.note) lines.push("Catatan: " + row.note);
  lines.push("", "Tinjau & setujui: https://kost.fx-studio.web.id/admin/requests");
  return lines.join("\n");
}

// Sends one admin message through the active provider, or logs it in
// dry-run mode. Throws on gateway errors; callers handle them.
async function deliverAdminMessage(message) {
  const provider = activeWaProvider();
  if (!provider) {
    console.log("[access-request:dry-run] would notify admin:\n" + message);
    return false;
  }
  await sendWhatsApp(provider, ADMIN_WHATSAPP, message);
  return true;
}

async function flushAdminAlertSummary() {
  if (!adminAlertHeld.length) return;
  const held = adminAlertHeld;
  adminAlertHeld = [];
  if (adminAlertTimer) { clearTimeout(adminAlertTimer); adminAlertTimer = null; }
  if (!ADMIN_WHATSAPP) return;
  const lines = [
    "Ringkasan permintaan akses Kost Tracker:",
    held.length + " permintaan baru masuk dalam 1 jam terakhir. Notifikasi " +
      "individualnya dibatasi agar nomor layanan tidak dianggap spam:",
  ];
  held.forEach((r, i) => {
    const contact = r.whatsapp ? "WA " + r.whatsapp : (r.email ? "Email " + r.email : "-");
    lines.push((i + 1) + ". " + r.name + " — " + contact + " (" + r.city + ")");
  });
  lines.push("", "Tinjau & setujui: https://kost.fx-studio.web.id/admin/requests");
  try {
    if (await deliverAdminMessage(lines.join("\n"))) {
      console.log("[access-request] admin alert summary sent (" + held.length + " held)");
    }
  } catch (err) {
    console.error("[access-request] admin alert summary failed: " + err.message);
  }
}

async function notifyAdminAccessRequest(row) {
  try {
    if (!ADMIN_WHATSAPP) return;
    const now = Date.now();
    adminAlertTimes = adminAlertTimes.filter((t) => now - t < ADMIN_ALERT_WINDOW_MS);
    if (adminAlertTimes.length >= ADMIN_ALERT_MAX) {
      adminAlertHeld.push({
        name: row.name, whatsapp: row.whatsapp, email: row.email, city: row.city,
      });
      if (!adminAlertTimer) {
        const waitMs = Math.max(1000, adminAlertTimes[0] + ADMIN_ALERT_WINDOW_MS - now);
        adminAlertTimer = setTimeout(() => {
          adminAlertTimer = null;
          flushAdminAlertSummary().catch(() => {});
        }, waitMs);
        if (adminAlertTimer.unref) adminAlertTimer.unref();
      }
      console.log("[access-request] admin alert held by cap (" +
        adminAlertHeld.length + " held this window)");
      return;
    }
    adminAlertTimes.push(now);
    if (await deliverAdminMessage(buildAdminAccessMessage(row))) {
      console.log("[access-request] admin notified of request #" + row.id);
    }
  } catch (err) {
    console.error("[access-request] admin notification failed: " + err.message);
  }
}

// Welcome message sent to a freshly approved owner with their login.
// NOTE: the app has no owner password-change feature, so the message
// deliberately does not suggest changing the password.
function buildWelcomeMessage(name, whatsapp, password) {
  return (
    "Halo " + name + ", selamat datang di Kost Tracker!\n" +
    "Akun pemilik kost Anda sudah dibuat dan siap dipakai.\n\n" +
    "Buka: https://kost.fx-studio.web.id\n" +
    "Nomor WhatsApp (login): " + whatsapp + "\n" +
    "Kata sandi: " + password + "\n\n" +
    "Simpan kata sandi ini baik-baik. Selamat mencoba — semoga pengelolaan kost Anda makin ringan.\n" +
    "— Kost Tracker"
  );
}

async function adminRequestsPage(session, flash) {
  const requests = await dbQuery("SELECT * FROM access_requests ORDER BY id DESC");
  const statusBadge = (s) =>
    s === "approved" ? `<span class="badge paid">Disetujui</span>`
    : s === "rejected" ? `<span class="badge overdue">Ditolak</span>`
    : `<span class="badge duesoon">Menunggu</span>`;
  const items = requests.map((r) => {
    const contacts = [
      r.whatsapp ? "WA " + esc(r.whatsapp) : "",
      r.email ? "Email " + esc(r.email) : "",
    ].filter(Boolean).join(" • ");
    const meta = [
      esc(r.city || ""),
      r.rooms_count ? r.rooms_count + " kamar" : "",
      "masuk " + esc(String(r.created_at || "").slice(0, 10)),
    ].filter(Boolean).join(" • ");
    let actions = "";
    if (r.status === "pending" && r.whatsapp) {
      actions = `
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
        <form method="post" action="/admin/requests/approve" class="inline">
          <input type="hidden" name="request_id" value="${r.id}">
          <button class="btn small" type="submit">Setujui &amp; Buat Akun</button>
        </form>
        <form method="post" action="/admin/requests/reject" class="inline">
          <input type="hidden" name="request_id" value="${r.id}">
          <button class="btn secondary small" type="submit">Tolak</button>
        </form>
      </div>`;
    } else if (r.status === "pending") {
      actions = `
      <p class="muted" style="margin:10px 0 6px;">Perlu nomor WhatsApp untuk membuat akun. Tambahkan setelah Anda menghubunginya via email:</p>
      <form method="post" action="/admin/requests/whatsapp" style="display:flex; gap:8px; flex-wrap:wrap;">
        <input type="hidden" name="request_id" value="${r.id}">
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" style="flex:1 1 180px; width:auto;" required>
        <button class="btn secondary small" type="submit">Simpan Nomor</button>
      </form>
      <div style="margin-top:8px;">
        <form method="post" action="/admin/requests/reject" class="inline">
          <input type="hidden" name="request_id" value="${r.id}">
          <button class="btn secondary small" type="submit">Tolak</button>
        </form>
      </div>`;
    }
    return `
    <div class="item"><div class="row">
      <div><strong>${esc(r.name)}</strong><br><span class="muted">${contacts}</span><br><span class="muted">${meta}</span>
      ${r.note ? `<div class="logmsg">${esc(r.note)}</div>` : ""}</div>
      ${statusBadge(r.status)}
    </div>${actions}</div>`;
  }).join("");
  return layout("Permintaan Akses", session, `
    <h2>Admin — Permintaan Akses</h2>
    ${flash ? `<div class="${flash.type === "error" ? "error" : "okbox"}">${esc(flash.text)}</div>` : ""}
    ${items || emptyState("Belum ada permintaan akses.")}
    <p><a class="backlink" href="/admin">← Kembali ke Admin</a></p>`);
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

  const roomStatus = await dbQuery(
    `SELECT r.id, r.name, r.price, k.id AS kost_id, k.name AS kost_name,
            t.name AS tenant_name, t.due_day, p.status AS pay_status, p.due_date
       FROM rooms r LEFT JOIN kosts k ON k.id=r.kost_id
       LEFT JOIN tenants t ON t.room_id=r.id AND t.active=1
       LEFT JOIN payments p ON p.tenant_id=t.id AND p.period=?
      WHERE r.owner_id=? ORDER BY k.name, r.name`, [period, ownerId]);
  const rsCounts={empty:0,paid:0,duesoon:0,overdue:0,pending:0};
  const roomTiles = roomStatus.map((r)=>{
    if(!r.tenant_name){rsCounts.empty++;return `<a class="roomtile st-empty" href="${r.kost_id?"/kost/"+r.kost_id:"/rooms"}"><div class="rname">${esc(r.name)}</div><div class="rprice">${esc(r.kost_name||"Tanpa kost")} • ${rp(r.price)}</div><span class="badge empty">Kosong</span></a>`;}
    const b=paymentBadge(r.pay_status,r.due_date,today); rsCounts[b.cls]=(rsCounts[b.cls]||0)+1;
    const st=b.cls==="paid"?"st-paid":b.cls==="duesoon"?"st-duesoon":b.cls==="overdue"?"st-overdue":"st-pending";
    return `<a class="roomtile ${st}" href="${r.kost_id?"/kost/"+r.kost_id:"/rooms"}"><div class="rname">${esc(r.name)}</div><div class="rprice">${esc(r.kost_name||"Tanpa kost")} • ${rp(r.price)}</div><span class="badge ${b.cls}">${b.label}</span><div class="rtenant">${esc(r.tenant_name)}<br><span class="muted">tempo tgl ${r.due_day}</span></div></a>`;
  }).join("");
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
    <h2>Status Kamar — ${esc(periodLabel(period))}</h2>
    <div class="cards">
      <div class="card good"><div class="num">${rsCounts.paid}</div><div class="lbl">Lunas</div></div>
      <div class="card"><div class="num">${rsCounts.pending}</div><div class="lbl">Belum Tempo</div></div>
      <div class="card"><div class="num">${rsCounts.duesoon}</div><div class="lbl">Jatuh Tempo Dekat</div></div>
      <div class="card ${rsCounts.overdue?"warn":""}"><div class="num">${rsCounts.overdue}</div><div class="lbl">Telat</div></div>
      <div class="card"><div class="num">${rsCounts.empty}</div><div class="lbl">Kosong</div></div>
    </div>
    ${roomTiles?`<div class="roomgrid">${roomTiles}</div>`:emptyState("Belum ada kamar.")}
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
    body { background: #fff; background-image: none !important; }
    .sheet { margin: 0; border: none; border-radius: 0; box-shadow: none; background-image: none !important; }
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

async function adminPage(session, message, filter = {}) {
  const owners = await dbQuery(
    `SELECT o.id, o.name, o.whatsapp, o.created_at, o.reminder_offset_days, o.active,
            (SELECT COUNT(*) FROM kosts k WHERE k.owner_id = o.id) AS kost_count,
            (SELECT COUNT(*) FROM rooms r WHERE r.owner_id = o.id) AS room_count,
            (SELECT COUNT(*) FROM tenants t WHERE t.owner_id = o.id AND t.active = 1) AS tenant_count,
            (SELECT COUNT(*) FROM tenants t WHERE t.owner_id = o.id) AS tenant_total,
            (SELECT COUNT(*) FROM payments p WHERE p.owner_id = o.id) AS payment_count,
            (SELECT COUNT(*) FROM notifications_log n WHERE n.owner_id = o.id) AS notif_count
       FROM owners o ORDER BY o.created_at`);
  const pendingReq = await dbQuery(
    "SELECT COUNT(*) AS n FROM access_requests WHERE status = 'pending'");
  const q = String(filter.q||"").toLowerCase(), st = filter.status||"all";
  const shown = owners.filter(o=>(st==="all"||(st==="active")=== (Number(o.active)===1)) && (!q || (o.name+" "+o.whatsapp).toLowerCase().includes(q)));
  const totals={owners:owners.length,active:owners.filter(o=>Number(o.active)===1).length,rooms:owners.reduce((a,o)=>a+Number(o.room_count||0),0),tenants:owners.reduce((a,o)=>a+Number(o.tenant_count||0),0)};
  const items = shown.map((o) => {
    const isActive = Number(o.active) === 1;
    const empty = !o.kost_count && !o.room_count && !o.tenant_total &&
      !o.payment_count && !o.notif_count;
    const toggleForm = isActive
      ? `<form method="post" action="/admin/owners/deactivate" class="inline" onsubmit="return confirm('Nonaktifkan akun ${esc(o.name)}? Pemilik tidak bisa login dan pengingat otomatis berhenti. Data tidak dihapus.');">
           <input type="hidden" name="owner_id" value="${o.id}">
           <button class="btn secondary small" type="submit">Nonaktifkan</button></form>`
      : `<form method="post" action="/admin/owners/activate" class="inline">
           <input type="hidden" name="owner_id" value="${o.id}">
           <button class="btn secondary small" type="submit">Aktifkan</button></form>`;
    const deleteForm = empty
      ? `<form method="post" action="/admin/owners/delete" class="inline" onsubmit="return confirm('Hapus permanen akun ${esc(o.name)} (WA ${esc(o.whatsapp)})? Akun kosong ini dan permintaan akses terkait akan dihapus dan tidak bisa dikembalikan.');">
           <input type="hidden" name="owner_id" value="${o.id}">
           <input type="hidden" name="confirm" value="1">
           <button class="btn danger small" type="submit">Hapus</button></form>`
      : `<span class="muted" title="Akun berisi data tidak bisa dihapus; nonaktifkan saja.">Hapus tidak tersedia (ada data)</span>`;
    return `<tr><td><strong>${esc(o.name)}</strong><br><span class="muted">WA ${esc(o.whatsapp)}</span></td>
      <td><span class="badge ${isActive ? "paid" : "overdue"}">${isActive ? "Aktif" : "Nonaktif"}</span></td>
      <td>${o.kost_count}</td><td>${o.room_count}</td><td>${o.tenant_count}</td>
      <td>${esc(offsetLabel(o.reminder_offset_days))}</td>
      <td><div style="display:flex;gap:6px;flex-wrap:wrap;">${toggleForm}${deleteForm}</div></td></tr>`;
  }).join("");
  const provider = activeWaProvider();
  return layout("Admin", session, `
    <h2>Admin — Pemilik Kost</h2>
    ${message ? `<div class="okbox">${esc(message)}</div>` : ""}
    <div class="item"><div class="row"><div>Gateway WhatsApp otomatis</div>
      <span class="badge ${provider ? "paid" : "pending"}">${provider ? "Aktif: " + provider : "Dry-run (belum diatur)"}</span></div></div>
    <div class="item"><div class="row"><div>Permintaan akses menunggu: <strong>${Number(pendingReq[0].n)}</strong></div>
      <a class="btn secondary small" href="/admin/requests">Lihat Permintaan</a></div></div>
    <div class="cards"><div class="card"><div class="num">${totals.owners}</div><div class="lbl">Pemilik</div></div><div class="card good"><div class="num">${totals.active}</div><div class="lbl">Aktif</div></div><div class="card"><div class="num">${totals.rooms}</div><div class="lbl">Total Kamar</div></div><div class="card"><div class="num">${totals.tenants}</div><div class="lbl">Penyewa Aktif</div></div></div>
    <form method="get" action="/admin" class="filterbar"><input name="q" value="${esc(filter.q||"")}" placeholder="Cari nama / WhatsApp"><select name="status"><option value="all"${st==="all"?" selected":""}>Semua status</option><option value="active"${st==="active"?" selected":""}>Aktif</option><option value="inactive"${st==="inactive"?" selected":""}>Nonaktif</option></select><button class="btn secondary" type="submit">Filter</button></form>
    ${items?`<div class="gridwrap"><table class="grid"><thead><tr><th>Pemilik</th><th>Status</th><th>Kost</th><th>Kamar</th><th>Penyewa</th><th>Pengingat</th><th>Aksi</th></tr></thead><tbody>${items}</tbody></table></div>`:emptyState("Tidak ada pemilik cocok filter.")}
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

// ---------------------------------------------------------------------------
// v3.3.1: per-account login guard. Failed logins are counted per
// normalized WhatsApp number, in memory like the access-request limiter
// (single process; a restart clearing the counters is acceptable).
// After LOGIN_MAX_FAILS consecutive failures the account locks for
// LOGIN_LOCK_BASE_MS, doubling on each further lockout up to
// LOGIN_LOCK_MAX_MS; a successful login resets the counter and the
// backoff level. No IP headers are involved — the lock follows the
// account, not the network — and failures against numbers with no
// account are counted identically, so the lockout behaviour never
// reveals whether an account exists.
// ---------------------------------------------------------------------------
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_BASE_MS = 5 * 60 * 1000;
const LOGIN_LOCK_MAX_MS = 60 * 60 * 1000;
const loginGuards = new Map(); // whatsapp -> { fails, level, lockedUntil }

function loginLockedMinutes(whatsapp) {
  const g = loginGuards.get(whatsapp);
  if (!g || !g.lockedUntil) return 0;
  const ms = g.lockedUntil - Date.now();
  return ms > 0 ? Math.ceil(ms / 60000) : 0;
}

function recordLoginFailure(whatsapp) {
  const g = loginGuards.get(whatsapp) || { fails: 0, level: 0, lockedUntil: 0 };
  g.fails += 1;
  if (g.fails >= LOGIN_MAX_FAILS) {
    const lockMs = Math.min(LOGIN_LOCK_BASE_MS * Math.pow(2, g.level), LOGIN_LOCK_MAX_MS);
    g.lockedUntil = Date.now() + lockMs;
    g.level += 1;
    g.fails = 0;
  }
  loginGuards.set(whatsapp, g);
}

function resetLoginGuard(whatsapp) {
  loginGuards.delete(whatsapp);
}

async function handleLogin(req, res) {
  const form = await readBody(req);
  const whatsapp = normalizeWa(form.get("whatsapp"));
  const password = form.get("password") || "";

  const lockedMin = loginLockedMinutes(whatsapp);
  if (lockedMin > 0) {
    return sendHtml(res, 429, loginPage(
      "Terlalu banyak percobaan login gagal. Akun dikunci sementara — coba lagi dalam " +
      lockedMin + " menit."));
  }

  // v3.3.2: fail closed — the admin branch may only match when a
  // non-empty ADMIN_PASSWORD is actually configured. Before, the
  // variable defaulted to "", so a deployment missing it would have
  // accepted an empty submitted password as the admin.
  if (ADMIN_WHATSAPP && ADMIN_PASSWORD && whatsapp === ADMIN_WHATSAPP && constantTimeEqual(password, ADMIN_PASSWORD)) {
    resetLoginGuard(whatsapp);
    const cookie = signSession({ uid: 0, role: "admin", name: "Admin", exp: Date.now() + SESSION_TTL_MS });
    res.writeHead(302, { Location: "/admin", "Set-Cookie": sessionCookie(cookie) });
    return res.end();
  }

  const rows = await dbQuery("SELECT id, name, password_hash, active FROM owners WHERE whatsapp = ?", [whatsapp]);
  const owner = rows[0];
  if (owner && verifyPassword(password, owner.password_hash) && Number(owner.active) !== 1) {
    // Correct password but deactivated by admin: say so plainly (the
    // credential holder already proved who they are) and do not count
    // it as a failed-login attempt.
    return sendHtml(res, 403, loginPage(
      "Akun Anda dinonaktifkan oleh admin. Hubungi admin untuk mengaktifkannya kembali."));
  }
  if (owner && verifyPassword(password, owner.password_hash)) {
    resetLoginGuard(whatsapp);
    const cookie = signSession({ uid: owner.id, role: "owner", name: owner.name, exp: Date.now() + SESSION_TTL_MS });
    res.writeHead(302, { Location: "/", "Set-Cookie": sessionCookie(cookie) });
    return res.end();
  }
  recordLoginFailure(whatsapp);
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
  // v3.3.2: allowlist the redirect target. The Referer pathname used
  // to be trusted whenever it started with "/", which a
  // protocol-relative pathname like "//evil.com" also satisfies — an
  // open redirect via the Location header. Mark-paid is only ever
  // posted from the dashboard, a kost detail page, or the payments
  // page, so only those targets are honoured; anything else (foreign
  // or unparseable Referer included) falls back to "/".
  let back = "/";
  try {
    const ref = new URL(req.headers.referer || "");
    if (ref.pathname === "/" || ref.pathname === "/payments" ||
        /^\/kost\/\d+$/.test(ref.pathname)) back = ref.pathname;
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

// v3.4: admin owner controls. Deactivate/activate only flips owners.active
// (login + automatic WhatsApp messages check it; no data is touched).
// Delete is deliberately narrow: the account must be completely empty
// (no kosts/rooms/tenants/payments/notification history) and the form
// must carry confirm=1 (the admin UI also asks via a confirm dialog).
// An owner with data can only be deactivated, never silently cascaded.
async function handleSetOwnerActive(req, res, session, active) {
  const form = await readBody(req);
  const ownerId = parseInt(form.get("owner_id"), 10);
  let message = "Pemilik tidak ditemukan.";
  if (Number.isInteger(ownerId) && ownerId > 0) {
    const rows = await dbQuery("SELECT name FROM owners WHERE id = ?", [ownerId]);
    if (rows.length) {
      await dbExecute("UPDATE owners SET active = ? WHERE id = ?", [active ? 1 : 0, ownerId]);
      message = "Akun " + rows[0].name + (active
        ? " diaktifkan kembali."
        : " dinonaktifkan. Login dan pengingat otomatis berhenti; data tetap tersimpan.");
    }
  }
  return sendHtml(res, 200, await adminPage(session, message));
}

async function handleDeleteOwner(req, res, session) {
  const form = await readBody(req);
  const ownerId = parseInt(form.get("owner_id"), 10);
  let message = "Pemilik tidak ditemukan.";
  if (form.get("confirm") !== "1") {
    message = "Penghapusan dibatalkan: konfirmasi tidak ada.";
  } else if (Number.isInteger(ownerId) && ownerId > 0) {
    const rows = await dbQuery(
      `SELECT o.name,
              (SELECT COUNT(*) FROM kosts k WHERE k.owner_id = o.id) AS kost_count,
              (SELECT COUNT(*) FROM rooms r WHERE r.owner_id = o.id) AS room_count,
              (SELECT COUNT(*) FROM tenants t WHERE t.owner_id = o.id) AS tenant_count,
              (SELECT COUNT(*) FROM payments p WHERE p.owner_id = o.id) AS payment_count,
              (SELECT COUNT(*) FROM notifications_log n WHERE n.owner_id = o.id) AS notif_count
         FROM owners o WHERE o.id = ?`, [ownerId]);
    if (rows.length) {
      const o = rows[0];
      const total = o.kost_count + o.room_count + o.tenant_count +
        o.payment_count + o.notif_count;
      if (total > 0) {
        message = "Akun " + o.name + " tidak bisa dihapus karena masih berisi data (" +
          o.kost_count + " kost, " + o.room_count + " kamar, " + o.tenant_count +
          " penyewa, " + o.payment_count + " tagihan). Nonaktifkan saja.";
      } else {
        // Empty account: remove its access-request rows first (they point
        // at the owner), then the owner row itself.
        await dbExecute("DELETE FROM access_requests WHERE owner_id = ?", [ownerId]);
        await dbExecute("DELETE FROM owners WHERE id = ?", [ownerId]);
        message = "Akun kosong " + o.name + " dan permintaan akses terkait telah dihapus permanen.";
      }
    }
  }
  return sendHtml(res, 200, await adminPage(session, message));
}

// v3.3: public request-access submission. Protections, in order:
// rate limit (per client key — the right-most X-Forwarded-For hop —
// plus a global ceiling; v3.3.1), honeypot (bots get a success-looking
// page but no row and no notification), server-side validation, and
// dedupe (one pending request per contact: the WhatsApp number when
// given, else the email). The success page is identical whether the
// request is new or a duplicate, so it never reveals if a contact is
// already known.
async function handleRequestAccess(req, res) {
  const limited = accessRateLimited(clientIp(req));
  if (limited) {
    return sendHtml(res, 429, requestAccessPage(limited === "global"
      ? "Terlalu banyak permintaan saat ini. Silakan coba lagi dalam beberapa saat."
      : "Terlalu banyak permintaan dari jaringan ini. Silakan coba lagi dalam beberapa saat."));
  }
  const form = await readBody(req);

  if ((form.get("website") || "").trim() !== "") {
    return sendHtml(res, 200, requestAccessSuccessPage());
  }

  const values = {
    name: (form.get("name") || "").trim(),
    whatsapp: (form.get("whatsapp") || "").trim(),
    email: (form.get("email") || "").trim(),
    city: (form.get("city") || "").trim(),
    rooms_count: (form.get("rooms_count") || "").trim(),
    note: (form.get("note") || "").trim(),
  };

  const waGiven = values.whatsapp !== "";
  const emailGiven = values.email !== "";
  const wa = waGiven ? normalizeWa(values.whatsapp) : null;
  const waOk = waGiven && isValidWaNumber(values.whatsapp);
  const email = emailGiven ? values.email.toLowerCase() : null;
  const emailOk = emailGiven && isValidEmail(values.email);

  let error = "";
  if (values.name.length < 2 || values.name.length > 80) {
    error = "Nama wajib diisi (2–80 karakter).";
  } else if (!values.city || values.city.length > 80) {
    error = "Kota wajib diisi.";
  } else if (!waOk && !emailOk) {
    if (waGiven) error = "Nomor WhatsApp tidak valid. Periksa kembali nomornya, atau gunakan email saja.";
    else if (emailGiven) error = "Alamat email tidak valid. Periksa kembali, atau gunakan nomor WhatsApp.";
    else error = "Isi nomor WhatsApp atau email, agar kami bisa menghubungimu.";
  }
  let roomsCount = null;
  if (!error && values.rooms_count !== "") {
    const n = parseInt(values.rooms_count, 10);
    if (!Number.isFinite(n) || n < 1 || n > 100000 || String(n) !== values.rooms_count.replace(/^0+(?=\d)/, "")) {
      error = "Perkiraan jumlah kamar tidak valid.";
    } else {
      roomsCount = n;
    }
  }
  if (error) return sendHtml(res, 200, requestAccessPage(error, values));

  const storedWa = waOk ? wa : null;
  const storedEmail = emailOk ? email : null;

  let existing = [];
  if (storedWa) {
    existing = await dbQuery(
      "SELECT id FROM access_requests WHERE status = 'pending' AND whatsapp = ? LIMIT 1",
      [storedWa]);
  } else if (storedEmail) {
    existing = await dbQuery(
      "SELECT id FROM access_requests WHERE status = 'pending' AND lower(email) = ? LIMIT 1",
      [storedEmail]);
  }
  if (existing.length) return sendHtml(res, 200, requestAccessSuccessPage());

  const ins = await dbExecute(
    `INSERT INTO access_requests (name, whatsapp, email, city, rooms_count, note)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [values.name, storedWa, storedEmail, values.city, roomsCount, values.note.slice(0, 300)]);
  // Awaited but failure-proof: the notification can never fail the
  // submission (notifyAdminAccessRequest swallows its own errors).
  await notifyAdminAccessRequest({
    id: Number(ins.lastId), name: values.name, whatsapp: storedWa,
    email: storedEmail, city: values.city, rooms_count: roomsCount,
    note: values.note.slice(0, 300),
  });
  return sendHtml(res, 200, requestAccessSuccessPage());
}

// v3.3: approve an access request. Reuses the exact owner-creation path
// of handleCreateOwner (same INSERT + hashPassword storage), with a
// generated password that is WhatsApped to the new owner exactly once.
// Approving an already-decided request is a no-op. If the credential
// WhatsApp cannot be sent (gateway down or dry-run), the approval still
// succeeds and the password is flashed to the admin page once.
async function handleApproveRequest(req, res) {
  const form = await readBody(req);
  const requestId = parseInt(form.get("request_id"), 10);
  const rows = Number.isFinite(requestId)
    ? await dbQuery("SELECT * FROM access_requests WHERE id = ?", [requestId])
    : [];
  const r = rows[0];
  if (!r || r.status !== "pending") return redirect(res, "/admin/requests");
  if (!r.whatsapp || !isValidWaNumber(r.whatsapp)) {
    const token = setFlash({ type: "error",
      text: "Permintaan dari " + r.name + " belum punya nomor WhatsApp yang valid — tambahkan dulu sebelum menyetujui." });
    return redirect(res, "/admin/requests?k=" + token);
  }

  const existing = await dbQuery("SELECT id FROM owners WHERE whatsapp = ?", [r.whatsapp]);
  if (existing.length) {
    await dbExecute(
      "UPDATE access_requests SET status = 'approved', decided_at = datetime('now'), owner_id = ? WHERE id = ?",
      [existing[0].id, r.id]);
    const token = setFlash({ type: "ok",
      text: "Nomor " + r.whatsapp + " sudah memiliki akun pemilik. Permintaan ditandai sebagai disetujui." });
    return redirect(res, "/admin/requests?k=" + token);
  }

  const password = generatePassword();
  const ins = await dbExecute(
    "INSERT INTO owners (name, whatsapp, password_hash) VALUES (?, ?, ?)",
    [r.name, r.whatsapp, hashPassword(password)]);
  const ownerId = Number(ins.lastId);
  await dbExecute(
    "UPDATE access_requests SET status = 'approved', decided_at = datetime('now'), owner_id = ? WHERE id = ?",
    [ownerId, r.id]);

  let sent = false;
  const provider = activeWaProvider();
  if (provider) {
    try {
      await sendWhatsApp(provider, r.whatsapp, buildWelcomeMessage(r.name, r.whatsapp, password));
      sent = true;
    } catch (err) {
      console.error("[access-request] welcome WhatsApp failed for owner " + ownerId + ": " + err.message);
    }
  }
  const token = sent
    ? setFlash({ type: "ok",
        text: "Akun untuk " + r.name + " berhasil dibuat. Kata sandi sudah terkirim via WhatsApp ke " + r.whatsapp + "." })
    : setFlash({ type: "ok",
        text: "Akun untuk " + r.name + " berhasil dibuat, tetapi kata sandi tidak terkirim via WhatsApp. Kata sandi: " +
          password + " — sampaikan manual ke pemilik, halaman ini tidak akan menampilkannya lagi." });
  return redirect(res, "/admin/requests?k=" + token);
}

// v3.3: reject an access request. Sends nothing.
async function handleRejectRequest(req, res) {
  const form = await readBody(req);
  const requestId = parseInt(form.get("request_id"), 10);
  if (Number.isFinite(requestId)) {
    await dbExecute(
      "UPDATE access_requests SET status = 'rejected', decided_at = datetime('now') WHERE id = ? AND status = 'pending'",
      [requestId]);
  }
  return redirect(res, "/admin/requests");
}

// v3.3: admin adds a WhatsApp number to a pending (email-only) request,
// after collecting it from the prospect out-of-band (e.g. by email).
async function handleSetRequestWhatsapp(req, res) {
  const form = await readBody(req);
  const requestId = parseInt(form.get("request_id"), 10);
  const wa = normalizeWa(form.get("whatsapp") || "");
  let token;
  if (Number.isFinite(requestId) && isValidWaNumber(wa)) {
    await dbExecute(
      "UPDATE access_requests SET whatsapp = ? WHERE id = ? AND status = 'pending'",
      [wa, requestId]);
    token = setFlash({ type: "ok", text: "Nomor WhatsApp " + wa + " tersimpan. Permintaan sekarang bisa disetujui." });
  } else {
    token = setFlash({ type: "error", text: "Nomor WhatsApp tidak valid — tidak ada perubahan." });
  }
  return redirect(res, "/admin/requests?k=" + token);
}

// Protected on-demand trigger for an external scheduler (e.g. cron-job.org).
// Only exists when CRON_SECRET is set; constant-shape behavior otherwise.
function cronSecretOk(req) {
  if (!CRON_SECRET) return false;
  const given = req.headers["x-cron-secret"] || "";
  const a = Buffer.from(String(given));
  const b = Buffer.from(CRON_SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleRunChecks(req, res) {
  if (!CRON_SECRET) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Tidak ditemukan");
  }
  if (!cronSecretOk(req)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: false, error: "forbidden" }));
  }
  const summary = await runDailyChecks();
  res.writeHead(200, { "Content-Type": "application/json" });
  return res.end(JSON.stringify({ ok: true, ...summary }));
}

// Authenticated host usage for Company Map (same CRON_SECRET gate).
// Returns load/mem/disk/uptime only — no tenant or config data.
function handleHostMetrics(req, res) {
  if (!CRON_SECRET) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Tidak ditemukan");
  }
  if (!cronSecretOk(req)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: false, error: "forbidden" }));
  }
  const total = os.totalmem(), free = os.freemem();
  let disk = null;
  try {
    const st = fs.statfsSync("/");
    disk = { usedPct: Math.round((1 - st.bavail / st.blocks) * 100),
             totalGb: Math.round(st.blocks * st.bsize / 1073741824) };
  } catch {}
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  return res.end(JSON.stringify({ ok: true,
    load1: os.loadavg()[0].toFixed(2), cpus: os.cpus().length,
    memUsedPct: Math.round((1 - free / total) * 100),
    memTotalGb: (total / 1073741824).toFixed(1),
    disk, uptimeDays: +(os.uptime() / 86400).toFixed(2) }));
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  // Security headers on every response (pages, redirects, receipt,
  // health). setHeader merges with each route's writeHead headers.
  // frame-ancestors/X-Frame-Options block clickjacking; the CSP is
  // deliberately limited to framing so inline styles/scripts and
  // receipt printing are unaffected.
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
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

    if (path === "/internal/host-metrics" && method === "GET") {
      return handleHostMetrics(req, res);
    }

    if (path === "/login" && method === "GET") {
      if (readSession(req)) return redirect(res, "/");
      return sendHtml(res, 200, loginPage());
    }
    if (path === "/login" && method === "POST") return await handleLogin(req, res);
    if (path === "/logout" && method === "POST") {
      res.writeHead(302, {
        Location: "/login",
        "Set-Cookie": "kost_session=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0",
      });
      return res.end();
    }

    const session = readSession(req);

    // v3.3 public funnel: anonymous visitors get the landing page at /
    // (logged-in users fall through to their dashboard/admin exactly as
    // before) and the request-access form is public by design.
    if (path === "/" && method === "GET" && !session) {
      return sendHtml(res, 200, landingPage());
    }
    if (path === "/minta-akses" && method === "GET") {
      return sendHtml(res, 200, requestAccessPage());
    }
    if (path === "/minta-akses" && method === "POST") {
      return await handleRequestAccess(req, res);
    }

    if (!session) return redirect(res, "/login");

    // v3.4: an owner session is only honoured while the account still
    // exists and is active, so deactivating/deleting an owner revokes
    // their already-issued cookie immediately instead of at expiry.
    if (session.role === "owner") {
      const rows = await dbQuery("SELECT active FROM owners WHERE id = ?", [session.uid]);
      if (!rows.length || Number(rows[0].active) !== 1) {
        res.writeHead(302, {
          Location: "/login",
          "Set-Cookie": "kost_session=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0",
        });
        return res.end();
      }
    }

    if (session.role === "admin") {
      if (path === "/admin" && method === "GET") return sendHtml(res, 200, await adminPage(session, null, {q:url.searchParams.get("q")||"",status:url.searchParams.get("status")||"all"}));
      if (path === "/admin/owners" && method === "POST") return await handleCreateOwner(req, res, session);
      if (path === "/admin/owners/deactivate" && method === "POST") return await handleSetOwnerActive(req, res, session, false);
      if (path === "/admin/owners/activate" && method === "POST") return await handleSetOwnerActive(req, res, session, true);
      if (path === "/admin/owners/delete" && method === "POST") return await handleDeleteOwner(req, res, session);
      if (path === "/admin/requests" && method === "GET") {
        const flash = url.searchParams.get("k") ? takeFlash(url.searchParams.get("k")) : null;
        return sendHtml(res, 200, await adminRequestsPage(session, flash));
      }
      if (path === "/admin/requests/approve" && method === "POST") return await handleApproveRequest(req, res);
      if (path === "/admin/requests/reject" && method === "POST") return await handleRejectRequest(req, res);
      if (path === "/admin/requests/whatsapp" && method === "POST") return await handleSetRequestWhatsapp(req, res);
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
    console.log("Kost Tracker v3.4.0 listening on port " + PORT);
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
  clientIp, accessRateLimited, accessHits, loginGuards, loginLockedMinutes,
  flushAdminAlertSummary,
  server,
};
