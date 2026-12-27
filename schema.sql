-- Kost Tracker schema v3 — reference only.
-- The app applies this automatically on startup (idempotent migration in
-- server.js: CREATE TABLE IF NOT EXISTS + PRAGMA-checked column additions),
-- so a fresh database and the v1 database both converge to this shape.
-- The migration also backfills: payments.due_date for legacy rows, and a
-- default kost "Kost Utama" for any owner whose rooms predate kosts
-- (rooms.kost_id IS NULL) — those rooms are assigned to the default kost.
-- v3: owners gain tenant-reminder settings; notifications_log is rebuilt
-- once to gain recipient/kind columns and a four-key uniqueness rule —
-- existing rows are preserved and marked recipient='owner',
-- kind='reminder' (all pre-v3 rows are owner reminders).
-- v3.4: owners.active (admin deactivate). Delete is empty-account-only.
-- v3.3: adds access_requests, the public request-access funnel table
-- (created with CREATE TABLE IF NOT EXISTS like the rest).
-- Originally applied to Turso database "fx-main" (org fx-studio) on
-- 2026-12-05 (v1); v2 migration ran on first v2 boot, v3 on first v3 boot.

CREATE TABLE IF NOT EXISTS owners(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    whatsapp TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    -- Days relative to a payment's due date when the owner is reminded:
    -- -1 = H-1 (day before), 0 = same day, +1 = H+1, etc.
    reminder_offset_days INTEGER NOT NULL DEFAULT -1,
    -- v3: automatic WhatsApp reminders sent directly to tenants.
    tenant_reminders_enabled INTEGER NOT NULL DEFAULT 1,
    -- v3: comma-separated day offsets for tenant reminders.
    tenant_reminder_offsets TEXT NOT NULL DEFAULT '-3,-1',
    -- v3: free-text payment instructions included in tenant reminders.
    payment_info TEXT NOT NULL DEFAULT '',
    -- v3.4: admin deactivate switch; 0 blocks login + automatic WhatsApp
    -- messages without deleting any data.
    active INTEGER NOT NULL DEFAULT 1,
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

-- v2: every automatic notification (sent or dry-run) is recorded here.
-- v3: recipient ('owner' | 'tenant') and kind ('reminder' | 'receipt')
-- distinguish owner alerts, tenant reminders, and payment receipts;
-- UNIQUE(payment_id, offset_days, recipient, kind) guarantees each is
-- recorded at most once — a receipt is sent exactly once per payment.
CREATE TABLE IF NOT EXISTS notifications_log(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    payment_id INTEGER NOT NULL REFERENCES payments(id),
    offset_days INTEGER NOT NULL,
    recipient TEXT NOT NULL DEFAULT 'owner',        -- v3: owner | tenant
    kind TEXT NOT NULL DEFAULT 'reminder',          -- v3: reminder | receipt
    status TEXT NOT NULL,                           -- sent | dry_run | failed | skipped
    provider TEXT NOT NULL DEFAULT 'dry_run',       -- waha | fonnte | dry_run
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(payment_id, offset_days, recipient, kind)
);

-- v3.3: public "Minta Akses" requests from prospective owners. Contact
-- is staged — a WhatsApp number OR an email is enough — so both contact
-- columns are nullable (the form handler enforces at least one valid
-- contact). status: pending | approved | rejected; owner_id is set when
-- an approval creates the owner account.
CREATE TABLE IF NOT EXISTS access_requests(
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
);

-- v3.5 pending Brainstorm features. payments gain received_amount,
-- reconciliation_note, reconciled_at in server migration.
CREATE TABLE IF NOT EXISTS maintenance_requests(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    kost_id INTEGER REFERENCES kosts(id),
    room_id INTEGER REFERENCES rooms(id),
    tenant_id INTEGER REFERENCES tenants(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'normal',
    status TEXT NOT NULL DEFAULT 'open',
    resolution_note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS bulk_notification_queue(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    payment_id INTEGER NOT NULL REFERENCES payments(id),
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    target TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    provider TEXT,
    error TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    scheduled_at TEXT NOT NULL,
    sent_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- v3.6 public listing and booking. Public exposure is opt-in:
-- kosts.public_enabled, kosts.public_description;
-- rooms.room_type, description, facilities, photo_url, photo_mime,
-- photo_data, public_enabled, deposit_amount, electricity_fee;
-- payments.utility_amount.
CREATE TABLE IF NOT EXISTS bookings(
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL REFERENCES owners(id),
    kost_id INTEGER REFERENCES kosts(id), room_id INTEGER NOT NULL REFERENCES rooms(id),
    applicant_name TEXT NOT NULL, applicant_whatsapp TEXT NOT NULL, move_in_date TEXT NOT NULL,
    duration_months INTEGER NOT NULL DEFAULT 1, monthly_price INTEGER NOT NULL,
    electricity_fee INTEGER NOT NULL DEFAULT 0, deposit_amount INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending_payment', token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL, tenant_id INTEGER REFERENCES tenants(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS payment_submissions(
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL REFERENCES owners(id),
    booking_id INTEGER REFERENCES bookings(id), payment_id INTEGER REFERENCES payments(id),
    method TEXT NOT NULL, amount INTEGER NOT NULL, payer_name TEXT NOT NULL DEFAULT '',
    reference TEXT NOT NULL DEFAULT '', proof_name TEXT NOT NULL DEFAULT '',
    proof_mime TEXT NOT NULL DEFAULT '', proof_data TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', review_note TEXT NOT NULL DEFAULT '',
    reviewed_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS contracts(
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL REFERENCES owners(id),
    booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id), contract_no TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending_acceptance', accepted_name TEXT NOT NULL DEFAULT '',
    accepted_at TEXT, accepted_ip_hash TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- v3.7 Pendopo demo template. Server migration adds owners.demo_seeded_at,
-- owners.demo_cleared_at, and is_demo INTEGER NOT NULL DEFAULT 0 on kosts,
-- rooms, tenants, payments, maintenance_requests. Demo rows are owner-scoped,
-- public listing excludes them, WhatsApp endpoints reject demo mode.
CREATE TABLE IF NOT EXISTS demo_audit(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    action TEXT NOT NULL,
    rows_deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
