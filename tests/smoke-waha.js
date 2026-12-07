"use strict";
// Kost Tracker v3 smoke suite — WAHA mode (fake recording WAHA server).
// Covers: fresh-DB migration, tenant reminders (H-3/H-1/H-2, dedupe,
// toggle, invalid number, inactive tenant, paid payment), owner alerts
// unchanged, receipts via the real mark-paid HTTP flow (exactly once,
// un-pay + re-pay), the printable receipt page, settings persistence,
// and the January rollover.
const crypto = require("crypto");
const { startFakeTurso, startFakeWaha, makeChecker } = require("./harness");

const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli",
  "Agustus", "September", "Oktober", "November", "Desember"];
function dateLabel(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return d + " " + MONTHS[m - 1] + " " + y;
}
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(pw, salt, 64).toString("hex");
}

(async () => {
  const turso = await startFakeTurso();
  const waha = await startFakeWaha();
  process.env.TURSO_DATABASE_URL = turso.url;
  process.env.TURSO_AUTH_TOKEN = "test-token";
  process.env.WA_PROVIDER = "waha";
  process.env.WAHA_BASE_URL = waha.url;
  process.env.WAHA_API_KEY = "test-api-key";
  process.env.SESSION_SECRET = "test-secret";
  process.env.ADMIN_WHATSAPP = "6281100000000";
  process.env.ADMIN_PASSWORD = "adminpw";

  const app = require("../server.js");
  const { check, summary } = makeChecker("smoke-waha");
  const db = turso.db;
  const q = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const callsTo = (num) => waha.calls.filter((c) => c.chatId === num + "@c.us");

  // ---- fresh-DB migration -------------------------------------------------
  await app.migrate();
  const ownerCols = q("PRAGMA table_info(owners)").map((c) => c.name);
  check("fresh migrate: owners has tenant_reminders_enabled", ownerCols.includes("tenant_reminders_enabled"));
  check("fresh migrate: owners has tenant_reminder_offsets", ownerCols.includes("tenant_reminder_offsets"));
  check("fresh migrate: owners has payment_info", ownerCols.includes("payment_info"));
  const logCols = q("PRAGMA table_info(notifications_log)").map((c) => c.name);
  check("fresh migrate: notifications_log has recipient + kind",
    logCols.includes("recipient") && logCols.includes("kind"));
  await app.migrate();
  check("fresh migrate: second run is a no-op (no error)", true);

  // ---- seed ---------------------------------------------------------------
  run("INSERT INTO owners (name, whatsapp, password_hash, reminder_offset_days, payment_info) VALUES (?, ?, ?, ?, ?)",
    "Budi Owner", "6281100000001", hashPw("ownerpw"), -1, "Transfer BCA 1234567890 a.n. Budi");
  const ownerId = Number(q("SELECT id FROM owners WHERE whatsapp = '6281100000001'")[0].id);
  run("INSERT INTO kosts (owner_id, name, city, address, color) VALUES (?, 'Kost Melati', 'Jakarta', 'Jl. Melati No. 1', '#e07856')", ownerId);
  const kostId = Number(q("SELECT id FROM kosts WHERE owner_id = ?", ownerId)[0].id);
  run("INSERT INTO rooms (owner_id, kost_id, name, price) VALUES (?, ?, 'Kamar 1', 1500000)", ownerId, kostId);
  const roomId = Number(q("SELECT id FROM rooms WHERE owner_id = ?", ownerId)[0].id);
  const addTenant = (name, wa, dueDay, active) => {
    run("INSERT INTO tenants (owner_id, room_id, name, whatsapp, due_day, active) VALUES (?, ?, ?, ?, ?, ?)",
      ownerId, roomId, name, wa, dueDay, active);
    return Number(q("SELECT id FROM tenants WHERE name = ?", name)[0].id);
  };
  const tBudi = addTenant("Budi", "081234567890", 17, 1);
  const tSari = addTenant("Sari", "12345", 17, 1);          // invalid number
  const tJoko = addTenant("Joko", "082198765432", 17, 0);   // inactive
  const tRina = addTenant("Rina", "083456789012", 18, 1);
  const tDodi = addTenant("Dodi", "084567890123", 19, 1);
  const payOf = (tid, period) => q("SELECT * FROM payments WHERE tenant_id = ? AND period = ?", tid, period || "2026-12")[0];
  const logRows = (where, ...a) => q("SELECT * FROM notifications_log WHERE " + where, ...a);

  // ---- Dec 14: H-3 for due-17 tenants -------------------------------------
  let s = await app.runDailyChecks(new Date(2026, 11, 14));
  check("generation: Dec payments for 4 active tenants", s.generated === 4, "generated=" + s.generated);
  check("H-3: exactly 1 WAHA call", waha.calls.length === 1, "calls=" + waha.calls.length);
  const budiCalls = callsTo("6281234567890");
  check("H-3: call went to the TENANT number", budiCalls.length === 1);
  const txt = budiCalls.length ? budiCalls[0].text : "";
  check("H-3: message greets tenant by name", txt.includes("Halo Budi"));
  check("H-3: message names kost + room", txt.includes("Kost Melati") && txt.includes("Kamar 1"));
  check("H-3: message has Rp amount", txt.includes("Rp1.500.000"));
  check("H-3: message has due date label", txt.includes("17 Desember 2026"));
  check("H-3: message includes payment_info", txt.includes("Transfer BCA 1234567890 a.n. Budi"));
  check("H-3: WAHA session + api key used", budiCalls.length === 1 && budiCalls[0].session === "default" && budiCalls[0].apiKey === "test-api-key");
  check("H-3: summary counts tenant send", s.tenantSent === 1 && s.tenantSkipped === 1, JSON.stringify(s));
  const sariLog = logRows("payment_id = ? AND recipient = 'tenant'", payOf(tSari).id);
  check("invalid number: skipped + logged, run completed",
    sariLog.length === 1 && sariLog[0].status === "skipped" && Number(sariLog[0].offset_days) === -3);
  check("inactive tenant: no payment, no reminder",
    !payOf(tJoko) && callsTo("6282198765432").length === 0 &&
    logRows("payment_id IN (SELECT id FROM payments WHERE tenant_id = ?)", tJoko).length === 0);
  check("H-3: no owner alert yet (owner offset -1)",
    logRows("recipient = 'owner'").length === 0 && callsTo("6281100000001").length === 0);

  s = await app.runDailyChecks(new Date(2026, 11, 14));
  check("dedupe: repeat H-3 run sends nothing new", waha.calls.length === 1 && s.tenantSent === 0);

  // ---- Dec 15: H-2 for Budi (nothing), H-3 for Rina ------------------------
  s = await app.runDailyChecks(new Date(2026, 11, 15));
  check("H-2: no new call to Budi", callsTo("6281234567890").length === 1);
  check("H-3 Rina: tenant reminder sent", callsTo("6283456789012").length === 1);

  // ---- Dodi pays early -> no reminders at all ------------------------------
  run("UPDATE payments SET status = 'paid', paid_at = '2026-12-15 10:00:00' WHERE tenant_id = ?", tDodi);

  // ---- Dec 16: H-1 for Budi (tenant + owner), Dodi paid --------------------
  const before16 = waha.calls.length;
  s = await app.runDailyChecks(new Date(2026, 11, 16));
  check("H-1: tenant reminder #2 to Budi", callsTo("6281234567890").length === 2);
  const ownerCalls = callsTo("6281100000001");
  check("owner alert unchanged: fires at owner offset -1 for both due-17 payments",
    ownerCalls.length === 2 &&
    ownerCalls.every((c) => c.text.includes("Pengingat pembayaran kost")) &&
    ownerCalls.some((c) => c.text.includes("Budi")) && ownerCalls.some((c) => c.text.includes("Sari")),
    "ownerCalls=" + ownerCalls.length);
  check("paid payment: no reminder to Dodi (was H-3 day)", callsTo("6284567890123").length === 0 &&
    logRows("payment_id = ? AND recipient = 'tenant'", payOf(tDodi).id).length === 0);
  check("Dec 16 run sent exactly 3 messages (2 owner + 1 tenant)",
    waha.calls.length === before16 + 3, "calls=" + waha.calls.length);
  s = await app.runDailyChecks(new Date(2026, 11, 16));
  check("dedupe: repeat H-1 run sends nothing new", waha.calls.length === before16 + 3 && s.tenantSent === 0 && s.sent === 0);

  // ---- toggle OFF: Rina's H-1 (Dec 17) must not fire -----------------------
  run("UPDATE owners SET tenant_reminders_enabled = 0 WHERE id = ?", ownerId);
  s = await app.runDailyChecks(new Date(2026, 11, 17));
  check("toggle OFF: no tenant reminder to Rina at H-1", callsTo("6283456789012").length === 1 && s.tenantSent === 0);
  check("toggle OFF: owner alert for Rina still fires", callsTo("6281100000001").length === 3);
  run("UPDATE owners SET tenant_reminders_enabled = 1 WHERE id = ?", ownerId);

  // ---- receipts over real HTTP --------------------------------------------
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const loginRes = await fetch(base + "/login", {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ whatsapp: "081100000001", password: "ownerpw" }).toString(),
  });
  const cookie = (loginRes.headers.getSetCookie()[0] || "").split(";")[0];
  check("HTTP: owner login works", loginRes.status === 302 && cookie.startsWith("kost_session="));

  const budiPay = payOf(tBudi);
  const callsBeforeMark = waha.calls.length;
  const mark = (tid, period) => fetch(base + "/payments/mark", {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Referer: base + "/payments" },
    body: new URLSearchParams({ tenant_id: String(tid), period }).toString(),
  });
  let res = await mark(tBudi, "2026-12");
  check("mark-paid: redirects back", res.status === 302);
  const receiptCalls = callsTo("6281234567890").slice(2);
  check("receipt: exactly one WAHA receipt to tenant", receiptCalls.length === 1,
    "receiptCalls=" + receiptCalls.length);
  const rtxt = receiptCalls.length ? receiptCalls[0].text : "";
  const paidRow = payOf(tBudi);
  const expectNo = "KW-202612-" + String(budiPay.id).padStart(4, "0");
  check("receipt: header + number", rtxt.includes("KWITANSI / BUKTI PEMBAYARAN") && rtxt.includes("No: " + expectNo));
  check("receipt: kost/room/tenant fields",
    rtxt.includes("Kost: Kost Melati") && rtxt.includes("Kamar: Kamar 1") && rtxt.includes("Penyewa: Budi"));
  check("receipt: period + amount + LUNAS",
    rtxt.includes("Periode: Desember 2026") && rtxt.includes("Jumlah: Rp1.500.000") && rtxt.includes("LUNAS"));
  check("receipt: payment date matches paid_at",
    rtxt.includes("Tanggal bayar: " + dateLabel(String(paidRow.paid_at).slice(0, 10))));
  check("receipt: logged once (recipient=tenant, kind=receipt)",
    logRows("payment_id = ? AND recipient = 'tenant' AND kind = 'receipt' AND status = 'sent'", budiPay.id).length === 1);

  res = await mark(tBudi, "2026-12");
  check("receipt: re-mark sends nothing new", callsTo("6281234567890").length === 3);
  run("UPDATE payments SET status = 'unpaid', paid_at = NULL WHERE id = ?", budiPay.id);
  res = await mark(tBudi, "2026-12");
  check("receipt: un-pay + re-pay sends nothing new", callsTo("6281234567890").length === 3 &&
    logRows("payment_id = ? AND kind = 'receipt'", budiPay.id).length === 1);

  // ---- printable receipt page ----------------------------------------------
  res = await fetch(base + "/payments/" + budiPay.id + "/receipt", { headers: { Cookie: cookie } });
  const rbody = await res.text();
  check("receipt page: 200 for owner", res.status === 200);
  check("receipt page: same data as WA receipt",
    rbody.includes("KWITANSI") && rbody.includes(expectNo) && rbody.includes("Budi") &&
    rbody.includes("Rp1.500.000") && rbody.includes("LUNAS") && rbody.includes("Desember 2026"));
  res = await fetch(base + "/payments/" + budiPay.id + "/receipt", { redirect: "manual" });
  check("receipt page: unauthenticated redirects to /login",
    res.status === 302 && (res.headers.get("location") || "") === "/login");
  const rinaPay = payOf(tRina);
  res = await fetch(base + "/payments/" + rinaPay.id + "/receipt", { headers: { Cookie: cookie }, redirect: "manual" });
  check("receipt page: unpaid payment redirects to /payments",
    res.status === 302 && (res.headers.get("location") || "") === "/payments");
  res = await fetch(base + "/payments", { headers: { Cookie: cookie } });
  const pbody = await res.text();
  check("payments page: paid row links to /receipt",
    pbody.includes("/payments/" + budiPay.id + "/receipt"));

  // ---- v3.2 photographic backgrounds + v3.1 design markers ------------------
  const jpegUris = (html) => [...html.matchAll(/url\("data:image\/jpeg;base64,([A-Za-z0-9+/=]{48})/g)].map((m) => m[1]);
  res = await fetch(base + "/login");
  const lbody = await res.text();
  const heroUris = jpegUris(lbody);
  check("v3.2 login: hero photo data-URI + warm dark overlay on main.auth",
    res.status === 200 && heroUris.length === 1 &&
    lbody.includes("main.auth { background-image: linear-gradient(160deg, rgba(43,28,12,.58)") &&
    lbody.includes('url("data:image/jpeg;base64,'));
  check("v3.2 login: card keeps near-opaque surface + backdrop blur",
    lbody.includes(".authcard { background: rgba(255,255,255,.96); backdrop-filter: blur(10px);"));
  check("v3.2.1 login: auth backdrop spans the full viewport (unconstrained main, 100dvh, cover)",
    lbody.includes("main.auth { max-width: none; margin: 0; width: 100%; min-height: 100vh; min-height: 100dvh;") &&
    lbody.includes("background-size: cover; background-position: center; }") &&
    lbody.includes(".authcard { width: 100%; max-width: 400px;"));
  check("v3.1 markers on login: authcard, brandmark, tagline, favicon, tokens, 44px button",
    lbody.includes('class="authcard"') && lbody.includes('class="brandmark"') &&
    lbody.includes("Kelola kost Anda dengan tenang") && lbody.includes("data:image/svg+xml") &&
    lbody.includes("--radius: 16px;") && lbody.includes("min-height: 44px"));
  res = await fetch(base + "/", { headers: { Cookie: cookie } });
  const dbody = await res.text();
  const headerUris = jpegUris(dbody);
  check("v3.2 dashboard: facade photo data-URI inside header band under gradient",
    res.status === 200 && headerUris.length === 1 &&
    dbody.includes("header { background-image: linear-gradient(120deg, rgba(10,84,48,.93)") &&
    dbody.includes('url("data:image/jpeg;base64,'));
  check("v3.2: hero and header photos are different images",
    heroUris.length === 1 && headerUris.length === 1 && heroUris[0] !== headerUris[0]);
  check("v3.1 markers on dashboard: sticky header, brandmark, kostcard",
    dbody.includes("header { position: sticky;") && dbody.includes('class="brandmark"') &&
    dbody.includes('class="kostcard"'));

  // ---- settings page + save -------------------------------------------------
  res = await fetch(base + "/settings", { headers: { Cookie: cookie } });
  const sbody = await res.text();
  check("settings page: shows tenant controls",
    sbody.includes('name="tenant_reminders_enabled"') && sbody.includes('name="tenant_offset"') &&
    sbody.includes('name="payment_info"') && sbody.includes("Transfer BCA 1234567890 a.n. Budi"));
  res = await fetch(base + "/settings", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams([
      ["preset", "-1"], ["custom_offset", ""],
      ["tenant_reminders_enabled", "1"],
      ["tenant_offset", "-3"], ["tenant_offset", "-1"],
      ["tenant_offsets_custom", "-5"], ["payment_info", "Bayar tunai ke penjaga."],
    ]).toString(),
  });
  const saved = q("SELECT tenant_reminders_enabled, tenant_reminder_offsets, payment_info FROM owners WHERE id = ?", ownerId)[0];
  check("settings save: offsets merged+sorted, payment_info saved",
    res.status === 200 && saved.tenant_reminder_offsets === "-5,-3,-1" &&
    saved.payment_info === "Bayar tunai ke penjaga." && Number(saved.tenant_reminders_enabled) === 1,
    JSON.stringify(saved));
  res = await fetch(base + "/settings", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams([
      ["preset", "-1"], ["custom_offset", ""], ["tenant_offset", "-1"],
      ["tenant_offsets_custom", ""], ["payment_info", ""],
    ]).toString(),
  });
  const saved2 = q("SELECT tenant_reminders_enabled FROM owners WHERE id = ?", ownerId)[0];
  check("settings save: unchecked toggle persists as OFF", Number(saved2.tenant_reminders_enabled) === 0);

  // ---- January rollover ------------------------------------------------------
  run("INSERT INTO owners (name, whatsapp, password_hash, reminder_offset_days) VALUES ('Sinta', '6281100000002', ?, 0)",
    hashPw("sintapw"));
  const owner2 = Number(q("SELECT id FROM owners WHERE whatsapp = '6281100000002'")[0].id);
  run("INSERT INTO kosts (owner_id, name, city) VALUES (?, 'Kost Anggrek', 'Padang')", owner2);
  const kost2 = Number(q("SELECT id FROM kosts WHERE owner_id = ?", owner2)[0].id);
  run("INSERT INTO rooms (owner_id, kost_id, name, price) VALUES (?, ?, 'Kamar A', 900000)", owner2, kost2);
  const room2 = Number(q("SELECT id FROM rooms WHERE owner_id = ?", owner2)[0].id);
  run("INSERT INTO tenants (owner_id, room_id, name, whatsapp, due_day, active) VALUES (?, ?, 'Eka', '085678901234', 1, 1)",
    owner2, room2);
  const owner2CallsBefore = callsTo("6281100000002").length;
  s = await app.runDailyChecks(new Date(2026, 0, 1));
  const janPay = q("SELECT * FROM payments WHERE owner_id = ? AND period = '2026-01'", owner2)[0];
  check("rollover: January payment generated with due 2026-01-01",
    !!janPay && janPay.due_date === "2026-01-01");
  check("rollover: owner alert (offset 0) fires on Jan 1",
    callsTo("6281100000002").length === owner2CallsBefore + 1);

  const result = summary();
  app.server.close();
  turso.close();
  waha.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
