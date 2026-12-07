"use strict";
// Kost Tracker v3 smoke suite — dry-run mode (no WA gateway configured):
// tenant reminders and receipts must be LOGGED with status 'dry_run',
// never sent; invalid numbers are 'skipped'; receipts dedupe too.
const { startFakeTurso, makeChecker } = require("./harness");

(async () => {
  const turso = await startFakeTurso();
  process.env.TURSO_DATABASE_URL = turso.url;
  process.env.TURSO_AUTH_TOKEN = "test-token";
  delete process.env.WA_PROVIDER; // no gateway -> dry-run
  process.env.SESSION_SECRET = "test-secret";
  process.env.ADMIN_WHATSAPP = "6281100000000";
  process.env.ADMIN_PASSWORD = "adminpw";

  const app = require("../server.js");
  const { check, summary } = makeChecker("smoke-dryrun");
  const db = turso.db;
  const q = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);

  await app.migrate();
  run("INSERT INTO owners (name, whatsapp, password_hash, reminder_offset_days, payment_info) VALUES ('Budi Owner', '6281100000001', 'x:y', -1, 'Transfer BCA 1234567890 a.n. Budi')");
  const ownerId = Number(q("SELECT id FROM owners")[0].id);
  run("INSERT INTO kosts (owner_id, name, city) VALUES (?, 'Kost Melati', 'Jakarta')", ownerId);
  const kostId = Number(q("SELECT id FROM kosts")[0].id);
  run("INSERT INTO rooms (owner_id, kost_id, name, price) VALUES (?, ?, 'Kamar 1', 1500000)", ownerId, kostId);
  const roomId = Number(q("SELECT id FROM rooms")[0].id);
  run("INSERT INTO tenants (owner_id, room_id, name, whatsapp, due_day, active) VALUES (?, ?, 'Budi', '081234567890', 17, 1)", ownerId, roomId);
  run("INSERT INTO tenants (owner_id, room_id, name, whatsapp, due_day, active) VALUES (?, ?, 'Sari', '', 17, 1)", ownerId, roomId);
  const tBudi = Number(q("SELECT id FROM tenants WHERE name = 'Budi'")[0].id);

  // H-3 run: tenant reminder logged as dry_run, empty number skipped.
  let s = await app.runDailyChecks(new Date(2026, 11, 14));
  check("dry-run: tenant reminder counted as dryRun", s.tenantDryRun === 1, JSON.stringify(s));
  check("dry-run: tenant without number skipped", s.tenantSkipped === 1, JSON.stringify(s));
  const tlog = q("SELECT * FROM notifications_log WHERE recipient = 'tenant' AND kind = 'reminder' ORDER BY id");
  check("dry-run: log rows carry dry_run status + provider",
    tlog.length === 2 && tlog.some((r) => r.status === "dry_run" && r.provider === "dry_run") &&
    tlog.some((r) => r.status === "skipped"));
  const budiLog = tlog.find((r) => r.status === "dry_run");
  check("dry-run: logged message is the full tenant message",
    !!budiLog && budiLog.message.includes("Halo Budi") && budiLog.message.includes("Transfer BCA 1234567890"));

  // Receipt in dry-run: logged once, deduped on repeat.
  const pay = q("SELECT * FROM payments WHERE tenant_id = ?", tBudi)[0];
  run("UPDATE payments SET status = 'paid', paid_at = '2026-12-14 09:00:00' WHERE id = ?", pay.id);
  const r1 = await app.sendReceiptForPayment(pay.id);
  check("dry-run receipt: returns 'dry_run'", r1 === "dry_run", String(r1));
  const rlog = q("SELECT * FROM notifications_log WHERE recipient = 'tenant' AND kind = 'receipt'");
  check("dry-run receipt: logged with receipt content",
    rlog.length === 1 && rlog[0].status === "dry_run" &&
    rlog[0].message.includes("KWITANSI / BUKTI PEMBAYARAN") && rlog[0].message.includes("LUNAS") &&
    rlog[0].message.includes("Desember 2026"));
  const r2 = await app.sendReceiptForPayment(pay.id);
  check("dry-run receipt: second call deduped (null, still 1 row)", r2 === null && q("SELECT COUNT(*) AS n FROM notifications_log WHERE kind = 'receipt'")[0].n === 1 ||
    (r2 === null && Number(q("SELECT COUNT(*) AS n FROM notifications_log WHERE kind = 'receipt'")[0].n) === 1));

  // Unpaid payment never gets a receipt.
  run("UPDATE payments SET status = 'unpaid', paid_at = NULL WHERE id = ?", pay.id);
  const r3 = await app.sendReceiptForPayment(pay.id);
  check("receipt: unpaid payment sends nothing", r3 === null);

  // ---- v3.3 funnel in dry-run mode -----------------------------------------
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + app.server.address().port;
  let res = await fetch(base + "/", { redirect: "manual" });
  const landBody = await res.text();
  check("v3.3 dry-run: anonymous / serves the landing page",
    res.status === 200 && landBody.includes("Minta Akses") && landBody.includes("Cara Kerja"),
    "status=" + res.status);
  const logBefore = Number(q("SELECT COUNT(*) AS n FROM notifications_log")[0].n);
  res = await fetch(base + "/minta-akses", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      name: "Dry Prospek", whatsapp: "081234567899", email: "", city: "Depok",
      rooms_count: "", note: "", website: "",
    }).toString(),
  });
  const sbody = await res.text();
  const reqs = q("SELECT * FROM access_requests");
  check("v3.3 dry-run: submission succeeds, one pending row (admin notification logged, not sent)",
    res.status === 200 && sbody.includes("Permintaanmu sudah kami terima") &&
    reqs.length === 1 && reqs[0].status === "pending" && reqs[0].whatsapp === "6281234567899",
    JSON.stringify(reqs));
  check("v3.3 dry-run: funnel adds no notifications_log rows",
    Number(q("SELECT COUNT(*) AS n FROM notifications_log")[0].n) === logBefore);
  app.server.close();

  const result = summary();
  turso.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
