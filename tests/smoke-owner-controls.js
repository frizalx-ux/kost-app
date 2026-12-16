"use strict";
// Kost Tracker v3.4 suite — admin owner Nonaktifkan/Aktifkan + Hapus.
// Deactivate must block login, revoke live sessions, and stop automatic
// WhatsApp messages without deleting data. Delete must require confirm
// and only ever remove completely empty accounts (+ their access
// requests); an owner with data is refused and pointed at deactivate.
const crypto = require("crypto");
const { startFakeTurso, makeChecker } = require("./harness");

function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(pw, salt, 64).toString("hex");
}
function iso(d) {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

(async () => {
  const turso = await startFakeTurso();
  process.env.TURSO_DATABASE_URL = turso.url;
  process.env.TURSO_AUTH_TOKEN = "test-token";
  delete process.env.WA_PROVIDER; // dry-run: notifications are logged, not sent
  process.env.SESSION_SECRET = "test-secret";
  process.env.ADMIN_WHATSAPP = "6281100000000";
  process.env.ADMIN_PASSWORD = "adminpw";
  const app = require("../server.js");
  const { check, summary } = makeChecker("smoke-owner-controls");
  const db = turso.db;
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);

  await app.migrate();
  await app.migrate(); // idempotent: active column added once
  const cols = db.prepare("PRAGMA table_info(owners)").all().map((c) => c.name);
  check("migration adds owners.active", cols.includes("active"));

  // Owner A: real data (kost/room/tenant/unpaid payment due tomorrow,
  // owner offset H-1 + tenant offsets H-1 => both alerts fire today).
  const aId = Number(run("INSERT INTO owners (name, whatsapp, password_hash, tenant_reminder_offsets) VALUES ('Owner A','6281100000011',?,'-1')", hashPw("pwA")).lastInsertRowid);
  check("new owners default active=1", get("SELECT active FROM owners WHERE id=?", aId).active === 1);
  const kostId = Number(run("INSERT INTO kosts (owner_id,name) VALUES (?,'Kost A')", aId).lastInsertRowid);
  const roomId = Number(run("INSERT INTO rooms (owner_id,kost_id,name,price) VALUES (?,?, 'A1',1000000)", aId, kostId).lastInsertRowid);
  const tomorrow = new Date(Date.now() + 86400000);
  const tenantId = Number(run("INSERT INTO tenants (owner_id,room_id,name,whatsapp,due_day,active) VALUES (?,?, 'Tenant A','6281100000099',?,1)", aId, roomId, tomorrow.getDate()).lastInsertRowid);
  const period = iso(new Date()).slice(0, 7);
  const payId = Number(run("INSERT INTO payments (owner_id,tenant_id,period,amount,status,due_date) VALUES (?,?,?,1000000,'unpaid',?)", aId, tenantId, period, iso(tomorrow)).lastInsertRowid);
  // Owner B: empty + linked access request (Recon-Tester shape).
  const bId = Number(run("INSERT INTO owners (name, whatsapp, password_hash) VALUES ('Empty B','6281200000001',?)", hashPw("pwB")).lastInsertRowid);
  run("INSERT INTO access_requests (name,whatsapp,status,owner_id) VALUES ('Empty B','6281200000001','approved',?)", bId);

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const post = async (path, fields, cookie) => {
    const res = await fetch(base + path, {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) },
      body: new URLSearchParams(fields).toString(),
    });
    return { res, body: await res.text(), cookie: (res.headers.getSetCookie()[0] || "").split(";")[0] };
  };
  const getPage = async (path, cookie) => {
    const res = await fetch(base + path, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} });
    return { res, body: await res.text() };
  };

  const admin = await post("/login", { whatsapp: "081100000000", password: "adminpw" });
  check("admin login works", admin.res.status === 302 && admin.cookie.startsWith("kost_session="));
  const ownerA = await post("/login", { whatsapp: "081100000011", password: "pwA" });
  check("owner A login works while active", ownerA.res.status === 302);

  {
    const { body } = await getPage("/admin", admin.cookie);
    check("admin UI shows Nonaktifkan + Aktif badge", body.includes("Nonaktifkan") && body.includes(">Aktif<"));
    check("admin UI shows Hapus only for empty owner", body.includes("/admin/owners/delete") && body.includes("Hapus tidak tersedia (ada data)"));
    check("delete form carries confirm + JS confirm dialog", body.includes('name="confirm" value="1"') && body.includes("Hapus permanen akun Empty B"));
  }

  // Non-admin cannot use the controls.
  await post("/admin/owners/delete", { owner_id: String(bId), confirm: "1" }, ownerA.cookie);
  check("owner session cannot delete owners", !!get("SELECT id FROM owners WHERE id=?", bId));

  // Deactivate A: login blocked, live session revoked, data intact.
  {
    const { body } = await post("/admin/owners/deactivate", { owner_id: String(aId) }, admin.cookie);
    check("deactivate reports + shows Nonaktif/Aktifkan", body.includes("dinonaktifkan") && body.includes(">Nonaktif<") && body.includes("Aktifkan"));
  }
  check("deactivate keeps all data", get("SELECT COUNT(*) n FROM tenants WHERE owner_id=?", aId).n === 1 &&
    get("SELECT COUNT(*) n FROM payments WHERE owner_id=?", aId).n === 1);
  {
    const { res, body } = await post("/login", { whatsapp: "081100000011", password: "pwA" });
    check("inactive owner login blocked with plain message (403)", res.status === 403 && body.includes("dinonaktifkan oleh admin"));
    const wrong = await post("/login", { whatsapp: "081100000011", password: "nope" });
    check("wrong password still generic 401 (no status leak)", wrong.res.status === 401 && wrong.body.includes("salah"));
  }
  {
    const { res } = await getPage("/", ownerA.cookie);
    const cleared = (res.headers.getSetCookie()[0] || "").includes("Max-Age=0");
    check("existing owner session revoked immediately", res.status === 302 && cleared);
  }

  // Reminders/receipts stop while inactive.
  await app.runDailyChecks(new Date());
  check("no owner/tenant reminders while inactive",
    get("SELECT COUNT(*) n FROM notifications_log WHERE owner_id=?", aId).n === 0);
  run("UPDATE payments SET status='paid', paid_at=datetime('now') WHERE id=?", payId);
  const receiptWhileInactive = await app.sendReceiptForPayment(payId);
  check("no receipt while inactive", receiptWhileInactive === null &&
    get("SELECT COUNT(*) n FROM notifications_log WHERE owner_id=?", aId).n === 0);
  run("UPDATE payments SET status='unpaid', paid_at=NULL WHERE id=?", payId);

  // Delete refusals.
  {
    const { body } = await post("/admin/owners/delete", { owner_id: String(aId), confirm: "1" }, admin.cookie);
    check("delete owner WITH data refused even with confirm", body.includes("tidak bisa dihapus karena masih berisi data") &&
      !!get("SELECT id FROM owners WHERE id=?", aId));
  }
  {
    const { body } = await post("/admin/owners/delete", { owner_id: String(bId) }, admin.cookie);
    check("delete without confirm refused", body.includes("konfirmasi tidak ada") &&
      !!get("SELECT id FROM owners WHERE id=?", bId));
  }

  // Reactivate A: login + reminders resume.
  await post("/admin/owners/activate", { owner_id: String(aId) }, admin.cookie);
  {
    const { res } = await post("/login", { whatsapp: "081100000011", password: "pwA" });
    check("reactivated owner can login again", res.status === 302);
  }
  await app.runDailyChecks(new Date());
  check("reminders resume after reactivation (owner+tenant logged)",
    get("SELECT COUNT(*) n FROM notifications_log WHERE owner_id=? AND kind='reminder'", aId).n === 2);

  // Delete empty B with confirm: owner + access request gone, A untouched.
  {
    const { body } = await post("/admin/owners/delete", { owner_id: String(bId), confirm: "1" }, admin.cookie);
    check("empty owner deleted with confirm", body.includes("telah dihapus permanen") &&
      !get("SELECT id FROM owners WHERE id=?", bId) &&
      !get("SELECT id FROM access_requests WHERE owner_id=?", bId));
  }
  check("other owners preserved", !!get("SELECT id FROM owners WHERE id=?", aId) &&
    get("SELECT COUNT(*) n FROM payments WHERE owner_id=?", aId).n === 1);

  const result = summary();
  app.server.close();
  turso.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
