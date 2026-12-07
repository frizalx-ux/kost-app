"use strict";
// Kost Tracker v3 migration suite: seeds a database in the exact v2
// shape holding fx's production data shape (3 owners, 1 kost, 1 room,
// 2 tenants, 1 unpaid payment, 1 owner dry_run log row), runs the v3
// migration, and verifies every row is preserved, the old log row is
// reclassified as recipient='owner'/kind='reminder', the migration is
// idempotent, and a daily check on 2026-12-07 fires nothing (the
// production deploy-day condition: rei's payment was due 2026-12-06).
const { startFakeTurso, makeChecker } = require("./harness");

const V2_SCHEMA = `
CREATE TABLE owners(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    whatsapp TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    reminder_offset_days INTEGER NOT NULL DEFAULT -1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE kosts(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    name TEXT NOT NULL,
    city TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#4f7cff',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE rooms(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    kost_id INTEGER REFERENCES kosts(id),
    name TEXT NOT NULL,
    price INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE tenants(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    room_id INTEGER REFERENCES rooms(id),
    name TEXT NOT NULL,
    whatsapp TEXT NOT NULL DEFAULT '',
    due_day INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE payments(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    period TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'unpaid',
    due_date TEXT,
    paid_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(tenant_id, period)
);
CREATE TABLE notifications_log(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
    payment_id INTEGER NOT NULL REFERENCES payments(id),
    offset_days INTEGER NOT NULL,
    status TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'dry_run',
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(payment_id, offset_days)
);
`;

(async () => {
  const turso = await startFakeTurso();
  process.env.TURSO_DATABASE_URL = turso.url;
  process.env.TURSO_AUTH_TOKEN = "test-token";
  delete process.env.WA_PROVIDER; // dry-run gateway
  process.env.SESSION_SECRET = "test-secret";
  process.env.ADMIN_WHATSAPP = "6281100000000";
  process.env.ADMIN_PASSWORD = "adminpw";

  const { check, summary } = makeChecker("smoke-migrate");
  const db = turso.db;
  const q = (sql, ...a) => db.prepare(sql).all(...a);
  const count = (t) => Number(q("SELECT COUNT(*) AS n FROM " + t)[0].n);

  // ---- seed v2-shaped production data --------------------------------------
  db.exec(V2_SCHEMA);
  const ins = (sql, ...a) => db.prepare(sql).run(...a);
  ins("INSERT INTO owners (id, name, whatsapp, password_hash, reminder_offset_days) VALUES (2, 'rei', '6281297052633', 'x:y', -1)");
  ins("INSERT INTO owners (id, name, whatsapp, password_hash, reminder_offset_days) VALUES (3, 'Jaka', '6282113801392', 'x:y', -1)");
  ins("INSERT INTO owners (id, name, whatsapp, password_hash, reminder_offset_days) VALUES (4, 'Yus', '6285736603499', 'x:y', -1)");
  ins("INSERT INTO kosts (id, owner_id, name) VALUES (1, 2, 'Kost Utama')");
  ins("INSERT INTO rooms (id, owner_id, kost_id, name, price) VALUES (2, 2, 1, 'Kamar 1', 2000000)");
  ins("INSERT INTO tenants (id, owner_id, room_id, name, whatsapp, due_day, active) VALUES (2, 2, NULL, 'zenmux', '', 17, 0)");
  ins("INSERT INTO tenants (id, owner_id, room_id, name, whatsapp, due_day, active) VALUES (3, 2, 2, 'rei', '6281297052633', 6, 1)");
  ins("INSERT INTO payments (id, owner_id, tenant_id, period, amount, status, due_date, paid_at) VALUES (2, 2, 3, '2026-12', 2000000, 'unpaid', '2026-12-06', NULL)");
  ins("INSERT INTO notifications_log (id, owner_id, payment_id, offset_days, status, provider, message, created_at) VALUES (1, 2, 2, -1, 'dry_run', 'dry_run', 'Pengingat pembayaran kost', '2026-12-05 00:21:51')");

  const before = { owners: count("owners"), kosts: count("kosts"), rooms: count("rooms"),
    tenants: count("tenants"), payments: count("payments"), log: count("notifications_log") };
  check("fixture seeded: production counts (3/1/1/2/1/1)",
    before.owners === 3 && before.kosts === 1 && before.rooms === 1 &&
    before.tenants === 2 && before.payments === 1 && before.log === 1, JSON.stringify(before));

  const app = require("../server.js");
  await app.migrate();

  const after = { owners: count("owners"), kosts: count("kosts"), rooms: count("rooms"),
    tenants: count("tenants"), payments: count("payments"), log: count("notifications_log") };
  check("migration preserves all table counts",
    JSON.stringify(after) === JSON.stringify(before), JSON.stringify(after));
  const logRow = q("SELECT * FROM notifications_log WHERE id = 1")[0];
  check("existing log row reclassified owner/reminder, status kept",
    logRow.recipient === "owner" && logRow.kind === "reminder" &&
    logRow.status === "dry_run" && Number(logRow.offset_days) === -1 &&
    logRow.created_at === "2026-12-05 00:21:51", JSON.stringify(logRow));
  const pay = q("SELECT * FROM payments WHERE id = 2")[0];
  check("payment row untouched (unpaid, due 2026-12-06, no paid_at)",
    pay.status === "unpaid" && pay.due_date === "2026-12-06" && pay.paid_at === null);
  const owners = q("SELECT tenant_reminders_enabled, tenant_reminder_offsets, payment_info FROM owners");
  check("owners gain v3 defaults (on, -3,-1, empty info)",
    owners.length === 3 && owners.every((o) =>
      Number(o.tenant_reminders_enabled) === 1 && o.tenant_reminder_offsets === "-3,-1" && o.payment_info === ""));

  // ---- v3.3: access_requests appears additively, data untouched -------------
  const arCols = q("PRAGMA table_info(access_requests)").map((c) => c.name);
  check("v3.3: access_requests created (whatsapp + email + status + owner_id columns)",
    arCols.includes("whatsapp") && arCols.includes("email") && arCols.includes("status") &&
    arCols.includes("owner_id"), arCols.join(","));
  check("v3.3: access_requests starts empty, production rows untouched",
    count("access_requests") === 0 && count("owners") === 3 && count("payments") === 1);

  await app.migrate();
  const after2 = { owners: count("owners"), kosts: count("kosts"), rooms: count("rooms"),
    tenants: count("tenants"), payments: count("payments"), log: count("notifications_log") };
  check("migration run twice = no change", JSON.stringify(after2) === JSON.stringify(before));

  // ---- four-key uniqueness ---------------------------------------------------
  let dupThrew = false;
  try {
    ins("INSERT INTO notifications_log (owner_id, payment_id, offset_days, recipient, kind, status, provider, message) VALUES (2, 2, -1, 'owner', 'reminder', 'sent', 'waha', 'dup')");
  } catch { dupThrew = true; }
  check("uniqueness: same payment+offset+owner+reminder rejected", dupThrew);
  let tenantOk = true;
  try {
    ins("INSERT INTO notifications_log (owner_id, payment_id, offset_days, recipient, kind, status, provider, message) VALUES (2, 2, -1, 'tenant', 'reminder', 'sent', 'waha', 'ok')");
    ins("DELETE FROM notifications_log WHERE recipient = 'tenant'");
  } catch { tenantOk = false; }
  check("uniqueness: same payment+offset for TENANT allowed", tenantOk && count("notifications_log") === 1);

  // ---- deploy-day check: 2026-12-07 must fire nothing ------------------------
  const s = await app.runDailyChecks(new Date(2026, 11, 7));
  check("deploy-day run generates nothing (Dec payment exists)", s.generated === 0, JSON.stringify(s));
  check("deploy-day run sends nothing (no backfill for past offsets)",
    s.sent === 0 && s.tenantSent === 0 && s.dryRun === 0 && s.tenantDryRun === 0, JSON.stringify(s));
  check("deploy-day run adds no notifications_log rows", count("notifications_log") === 1);

  const result = summary();
  turso.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
