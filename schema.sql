-- Kost Tracker schema v2 — reference only.
-- The app applies this automatically on startup (idempotent migration in
-- server.js: CREATE TABLE IF NOT EXISTS + PRAGMA-checked column additions),
-- so a fresh database and the v1 database both converge to this shape.
-- The migration also backfills: payments.due_date for legacy rows, and a
-- default kost "Kost Utama" for any owner whose rooms predate kosts
-- (rooms.kost_id IS NULL) — those rooms are assigned to the default kost.
-- Originally applied to Turso database "fx-main" (org fx-studio) on
-- 2026-12-05 (v1); v2 migration runs on first v2 boot.

CREATE TABLE IF NOT EXISTS owners(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    whatsapp TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    -- Days relative to a payment's due date when the owner is reminded:
    -- -1 = H-1 (day before), 0 = same day, +1 = H+1, etc.
    reminder_offset_days INTEGER NOT NULL DEFAULT -1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- v2: one owner can run several kost locations (e.g. Jakarta + Padang).
CREATE TABLE IF NOT EXISTS kosts(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    name TEXT NOT NULL,
    city TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#e07856',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS rooms(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    kost_id INTEGER REFERENCES kosts(id),          -- v2
    name TEXT NOT NULL,
    price INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tenants(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    room_id INTEGER REFERENCES rooms(id),
    name TEXT NOT NULL,
    whatsapp TEXT NOT NULL,
    due_day INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payments(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    period TEXT NOT NULL,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'unpaid',
    paid_at TEXT,
    due_date TEXT,                                  -- v2: YYYY-MM-DD
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(tenant_id, period)
);

-- v2: every automatic owner notification (sent or dry-run) is recorded here.
-- UNIQUE(payment_id, offset_days) guarantees a payment is never notified
-- twice for the same reminder offset.
CREATE TABLE IF NOT EXISTS notifications_log(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    payment_id INTEGER NOT NULL REFERENCES payments(id),
    offset_days INTEGER NOT NULL,
    status TEXT NOT NULL,                           -- sent | dry_run | failed
    provider TEXT NOT NULL DEFAULT 'dry_run',       -- waha | fonnte | dry_run
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(payment_id, offset_days)
);
