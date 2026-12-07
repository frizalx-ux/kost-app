"use strict";
// Kost Tracker migration suite, v1 -> v3: a database in the original v1
// shape (no kosts table, rooms without kost_id, payments without
// due_date, owners without reminder settings, no notifications_log)
// must converge: default kost "Kost Utama" backfilled, due dates
// backfilled from tenant due_day, v3 columns present, data preserved.
const { startFakeTurso, makeChecker } = require("./harness");

const V1_SCHEMA = `
CREATE TABLE owners(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    whatsapp TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE rooms(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES owners(id),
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
    paid_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(tenant_id, period)
);
`;

(async () => {
  const turso = await startFakeTurso();
  process.env.TURSO_DATABASE_URL = turso.url;
  process.env.TURSO_AUTH_TOKEN = "test-token";
  delete process.env.WA_PROVIDER;
  process.env.SESSION_SECRET = "test-secret";
  process.env.ADMIN_WHATSAPP = "6281100000000";
  process.env.ADMIN_PASSWORD = "adminpw";

  const { check, summary } = makeChecker("smoke-v1");
  const db = turso.db;
  const q = (sql, ...a) => db.prepare(sql).all(...a);
  db.exec(V1_SCHEMA);
  const ins = (sql, ...a) => db.prepare(sql).run(...a);
  ins("INSERT INTO owners (id, name, whatsapp, password_hash) VALUES (1, 'Lama', '6281200000001', 'x:y')");
  ins("INSERT INTO rooms (id, owner_id, name, price) VALUES (1, 1, 'Kamar Lama', 750000)");
  ins("INSERT INTO tenants (id, owner_id, room_id, name, whatsapp, due_day, active) VALUES (1, 1, 1, 'Penghuni', '6281200000002', 10, 1)");
  ins("INSERT INTO payments (id, owner_id, tenant_id, period, amount, status) VALUES (1, 1, 1, '2026-11', 750000, 'unpaid')");

  const app = require("../server.js");
  await app.migrate();

  const kosts = q("SELECT * FROM kosts WHERE owner_id = 1");
  check("v1 upgrade: default kost 'Kost Utama' created", kosts.length === 1 && kosts[0].name === "Kost Utama");
  const room = q("SELECT * FROM rooms WHERE id = 1")[0];
  check("v1 upgrade: legacy room adopted into the default kost",
    kosts.length === 1 && Number(room.kost_id) === Number(kosts[0].id));
  const pay = q("SELECT * FROM payments WHERE id = 1")[0];
  check("v1 upgrade: due_date backfilled from tenant due_day", pay.due_date === "2026-11-10");
  const owner = q("SELECT * FROM owners WHERE id = 1")[0];
  check("v1 upgrade: owner gains reminder + v3 defaults",
    Number(owner.reminder_offset_days) === -1 && Number(owner.tenant_reminders_enabled) === 1 &&
    owner.tenant_reminder_offsets === "-3,-1");
  const logCols = q("PRAGMA table_info(notifications_log)").map((c) => c.name);
  check("v1 upgrade: notifications_log created with recipient/kind",
    logCols.includes("recipient") && logCols.includes("kind"));
  await app.migrate();
  check("v1 upgrade: second migrate creates no duplicate kost",
    q("SELECT COUNT(*) AS n FROM kosts WHERE owner_id = 1")[0].n === 1 ||
    Number(q("SELECT COUNT(*) AS n FROM kosts WHERE owner_id = 1")[0].n) === 1);

  const result = summary();
  turso.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
