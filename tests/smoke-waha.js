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
    lbody.includes("main.auth { background-image: radial-gradient(circle at 50% 35%, rgba(20,54,34,.28)") &&
    lbody.includes('url("data:image/jpeg;base64,'));
  check("v3.2 login: card keeps near-opaque surface + backdrop blur",
    lbody.includes(".authcard { background: rgba(255,253,249,.93); backdrop-filter: blur(16px);"));
  check("v3.2.1 login: auth backdrop spans the full viewport (unconstrained main, 100dvh, cover)",
    lbody.includes("max-width: none; margin: 0; width: 100%; min-height: 100vh; min-height: 100dvh;") &&
    lbody.includes("background-size: cover; background-position: center; background-attachment: fixed;") &&
    lbody.includes("width: 100%; max-width: 416px;"));
  check("v3.1 markers on login: authcard, brandmark, tagline, favicon, tokens, 44px button",
    lbody.includes('class="authcard"') && lbody.includes('class="brandmark"') &&
    lbody.includes("Kelola kost Anda dengan tenang") && lbody.includes("data:image/svg+xml") &&
    lbody.includes("--radius: 16px;") && lbody.includes("min-height: 44px"));
  res = await fetch(base + "/", { headers: { Cookie: cookie } });
  const dbody = await res.text();
  const headerUris = jpegUris(dbody);
  check("v3.2 dashboard: facade photo data-URI inside header band under gradient",
    res.status === 200 && headerUris.length === 1 &&
    dbody.includes("header { background-image: linear-gradient(125deg, rgba(8,66,38,.94)") &&
    dbody.includes('url("data:image/jpeg;base64,'));
  check("v3.2: hero and header photos are different images",
    heroUris.length === 1 && headerUris.length === 1 && heroUris[0] !== headerUris[0]);
  check("v3.1 markers on dashboard: sticky header, brandmark, kostcard",
    dbody.includes("position: sticky; top: 0; z-index: 20;") && dbody.includes('class="brandmark"') &&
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

  // ---- v3.3 public landing + request-access funnel -------------------------
  const postForm = (path, fields, opts = {}) => fetch(base + path, {
    method: "POST", redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.ip ? { "X-Forwarded-For": opts.ip } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });
  const reqRows = () => q("SELECT * FROM access_requests ORDER BY id");
  const adminCalls = () => callsTo("6281100000000");
  const logCountBefore = Number(q("SELECT COUNT(*) AS n FROM notifications_log")[0].n);

  res = await fetch(base + "/", { redirect: "manual" });
  const landBody = await res.text();
  check("v3.3 landing: anonymous / is 200 (no redirect to /login)",
    res.status === 200, "status=" + res.status);
  check("v3.3 landing: both CTAs present (Minta Akses + Masuk)",
    landBody.includes('href="/minta-akses"') && landBody.includes('href="/login"'));
  check("v3.3 landing: benefit copy present",
    landBody.includes("satu dashboard") && landBody.includes("Pengingat WhatsApp otomatis") &&
    landBody.includes("Kwitansi digital") && landBody.includes("okupansi"));
  check("v3.3 landing: Cara Kerja + sample reminder/kwitansi + privacy line",
    landBody.includes("Cara Kerja") && landBody.includes("Ini pengingat pembayaran dari Kost Melati") &&
    landBody.includes("KWITANSI / BUKTI PEMBAYARAN") && landBody.includes("tidak ada pesan promosi"));
  check("v3.3 landing: hero photo still full-bleed on the wide card",
    landBody.includes("max-width: none; margin: 0; width: 100%;") && jpegUris(landBody).length === 1 &&
    landBody.includes('class="authcard wide landing"'));

  res = await fetch(base + "/login");
  const loginBody2 = await res.text();
  check("v3.3 login: 'Belum punya akun? Minta akses' link to the form",
    loginBody2.includes("Belum punya akun?") && loginBody2.includes('href="/minta-akses"'));

  res = await fetch(base + "/minta-akses");
  const formBody = await res.text();
  check("v3.3 form: fields + staged-contact labels + honeypot + privacy microcopy",
    res.status === 200 && formBody.includes('name="name"') && formBody.includes('name="whatsapp"') &&
    formBody.includes('name="email"') && formBody.includes('name="city"') &&
    formBody.includes('name="website"') && formBody.includes("untuk login") &&
    formBody.includes("belum mau berbagi nomor WhatsApp") &&
    formBody.includes("Tidak dibagikan ke pihak lain"));

  // Valid WhatsApp submission (IP group A: 4 attempts, under the limit).
  const IP_A = "203.0.113.10";
  const adminBefore = adminCalls().length;
  res = await postForm("/minta-akses",
    { name: "Calon Owner", whatsapp: "081299988877", email: "", city: "Depok", rooms_count: "12", note: "", website: "" },
    { ip: IP_A });
  const okBody = await res.text();
  check("v3.3 submit: valid WA request -> friendly success page",
    res.status === 200 && okBody.includes("Permintaanmu sudah kami terima"));
  check("v3.3 submit: exactly one pending row, WA normalized, rooms stored",
    reqRows().length === 1 && reqRows()[0].status === "pending" &&
    reqRows()[0].whatsapp === "6281299988877" && reqRows()[0].city === "Depok" &&
    Number(reqRows()[0].rooms_count) === 12, JSON.stringify(reqRows()));
  check("v3.3 submit: exactly one admin notification with name/number/city",
    adminCalls().length === adminBefore + 1 &&
    adminCalls()[adminCalls().length - 1].text.includes("Calon Owner") &&
    adminCalls()[adminCalls().length - 1].text.includes("6281299988877") &&
    adminCalls()[adminCalls().length - 1].text.includes("Depok"));

  res = await postForm("/minta-akses",
    { name: "Nama Lain", whatsapp: "+62 812-9998-8877", email: "", city: "Jakarta", rooms_count: "", note: "", website: "" },
    { ip: IP_A });
  const dupBody = await res.text();
  check("v3.3 dedupe: duplicate pending number -> same success, no new row, no 2nd notification",
    res.status === 200 && dupBody.includes("Permintaanmu sudah kami terima") &&
    reqRows().length === 1 && adminCalls().length === adminBefore + 1);

  res = await postForm("/minta-akses",
    { name: "Bot Spam", whatsapp: "081200000001", email: "", city: "Botcity", rooms_count: "", note: "", website: "http://spam.example" },
    { ip: IP_A });
  const hpBody = await res.text();
  check("v3.3 honeypot: success-looking response, zero rows, no notification",
    res.status === 200 && hpBody.includes("Permintaanmu sudah kami terima") &&
    reqRows().length === 1 && adminCalls().length === adminBefore + 1);

  res = await postForm("/minta-akses",
    { name: "Nomor Salah", whatsapp: "12345", email: "", city: "Depok", rooms_count: "", note: "", website: "" },
    { ip: IP_A });
  const invBody = await res.text();
  check("v3.3 validation: invalid WA and no email -> friendly error, no row",
    res.status === 200 && invBody.includes("Nomor WhatsApp tidak valid") && reqRows().length === 1);

  // Email-only submission (IP group B).
  const IP_B = "203.0.113.11";
  res = await postForm("/minta-akses",
    { name: "Email Saja", whatsapp: "", email: "Prospek@Example.com", city: "Bogor", rooms_count: "", note: "tanya dulu", website: "" },
    { ip: IP_B });
  await res.text();
  check("v3.3 email-only: row created with NULL whatsapp and lowercased email",
    res.status === 200 && reqRows().length === 2 &&
    reqRows()[1].whatsapp === null && reqRows()[1].email === "prospek@example.com",
    JSON.stringify(reqRows()));
  check("v3.3 email-only: admin notification includes the email",
    adminCalls().length === adminBefore + 2 &&
    adminCalls()[adminCalls().length - 1].text.includes("prospek@example.com"));

  res = await postForm("/minta-akses",
    { name: "Tanpa Kontak", whatsapp: "", email: "", city: "Depok", rooms_count: "", note: "", website: "" },
    { ip: IP_B });
  const ncBody = await res.text();
  check("v3.3 validation: both contacts empty -> error, no row",
    res.status === 200 && ncBody.includes("Isi nomor WhatsApp atau email") && reqRows().length === 2);

  res = await postForm("/minta-akses",
    { name: "Email Saja Lagi", whatsapp: "", email: "prospek@example.com", city: "Bogor", rooms_count: "", note: "", website: "" },
    { ip: IP_B });
  await res.text();
  check("v3.3 dedupe by email: no new row, no new notification",
    res.status === 200 && reqRows().length === 2 && adminCalls().length === adminBefore + 2);

  // Rate limit: 5 valid submissions from one IP pass, the 6th is blocked.
  const IP_C = "203.0.113.77";
  let burstOk = 0;
  for (let i = 0; i < 5; i++) {
    const r = await postForm("/minta-akses",
      { name: "Burst " + i, whatsapp: "0813555000" + (10 + i), email: "", city: "Depok", rooms_count: "", note: "", website: "" },
      { ip: IP_C });
    if (r.status === 200) burstOk++;
    await r.text();
  }
  check("v3.3 rate limit: first 5 submissions from one IP accepted",
    burstOk === 5 && reqRows().length === 7, "rows=" + reqRows().length);
  res = await postForm("/minta-akses",
    { name: "Burst Keenam", whatsapp: "081355500099", email: "", city: "Depok", rooms_count: "", note: "", website: "" },
    { ip: IP_C });
  await res.text();
  check("v3.3 rate limit: 6th rapid submission blocked (429), no row created",
    res.status === 429 && reqRows().length === 7, "status=" + res.status);

  // Admin gating + listing.
  res = await fetch(base + "/admin/requests", { redirect: "manual" });
  check("v3.3 admin: requests page anonymous -> redirect to /login",
    res.status === 302 && (res.headers.get("location") || "") === "/login");
  res = await fetch(base + "/admin/requests", { headers: { Cookie: cookie }, redirect: "manual" });
  check("v3.3 admin: requests page not visible to a non-admin owner",
    res.status !== 200, "status=" + res.status);
  const adminLogin = await fetch(base + "/login", {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ whatsapp: "081100000000", password: "adminpw" }).toString(),
  });
  const adminCookie = (adminLogin.headers.getSetCookie()[0] || "").split(";")[0];
  check("v3.3 admin: admin login works", adminLogin.status === 302 && adminCookie.startsWith("kost_session="));
  res = await fetch(base + "/admin/requests", { headers: { Cookie: adminCookie } });
  const abody = await res.text();
  check("v3.3 admin: requests listed with contacts + status pills",
    res.status === 200 && abody.includes("Calon Owner") && abody.includes("Email Saja") &&
    abody.includes("prospek@example.com") && abody.includes("Menunggu") &&
    abody.includes("Perlu nomor WhatsApp untuk membuat akun"));

  // Approve is blocked for the email-only request.
  const emailReq = reqRows().find((r) => r.email === "prospek@example.com");
  res = await postForm("/admin/requests/approve", { request_id: String(emailReq.id) }, { cookie: adminCookie });
  const emailReqAfter = q("SELECT * FROM access_requests WHERE id = ?", emailReq.id)[0];
  check("v3.3 approve blocked: email-only request stays pending, no owner created",
    res.status === 302 && emailReqAfter.status === "pending" &&
    Number(q("SELECT COUNT(*) AS n FROM owners WHERE name = 'Email Saja'")[0].n) === 0);

  // Admin adds the WA number; then approve completes the full flow.
  res = await postForm("/admin/requests/whatsapp",
    { request_id: String(emailReq.id), whatsapp: "081377766655" }, { cookie: adminCookie });
  const emailReq2 = q("SELECT * FROM access_requests WHERE id = ?", emailReq.id)[0];
  check("v3.3 admin adds WA: number saved (normalized) on the request",
    res.status === 302 && emailReq2.whatsapp === "6281377766655", JSON.stringify(emailReq2));
  res = await postForm("/admin/requests/approve", { request_id: String(emailReq.id) }, { cookie: adminCookie });
  const emailReqFinal = q("SELECT * FROM access_requests WHERE id = ?", emailReq.id)[0];
  check("v3.3 approve after WA added: approved + owner linked + exactly one credential WhatsApp",
    res.status === 302 && emailReqFinal.status === "approved" && !!emailReqFinal.owner_id &&
    callsTo("6281377766655").length === 1 &&
    callsTo("6281377766655")[0].text.includes("Kata sandi:"));

  // Approve the WA-first request: owner created, can log in with the
  // WhatsApped password; second approve is a no-op.
  const waReq = reqRows().find((r) => r.whatsapp === "6281299988877");
  const ownersBefore = Number(q("SELECT COUNT(*) AS n FROM owners")[0].n);
  res = await postForm("/admin/requests/approve", { request_id: String(waReq.id) }, { cookie: adminCookie });
  const approveLoc = res.headers.get("location") || "";
  const waReqAfter = q("SELECT * FROM access_requests WHERE id = ?", waReq.id)[0];
  const newOwner = q("SELECT * FROM owners WHERE whatsapp = '6281299988877'")[0];
  check("v3.3 approve: owner created once, request approved with owner_id",
    res.status === 302 && waReqAfter.status === "approved" && !!newOwner &&
    Number(waReqAfter.owner_id) === Number(newOwner.id) &&
    Number(q("SELECT COUNT(*) AS n FROM owners")[0].n) === ownersBefore + 1);
  const welcomeCalls = callsTo("6281299988877");
  check("v3.3 approve: exactly one credential WhatsApp with URL + password",
    welcomeCalls.length === 1 && welcomeCalls[0].text.includes("selamat datang di Kost Tracker") &&
    welcomeCalls[0].text.includes("https://kost.fx-studio.web.id") &&
    welcomeCalls[0].text.includes("Kata sandi:"));
  res = await fetch(base + approveLoc, { headers: { Cookie: adminCookie } });
  const flashBody = await res.text();
  check("v3.3 approve: flash confirms the password was sent via WhatsApp",
    flashBody.includes("sudah terkirim via WhatsApp"));
  const pwMatch = welcomeCalls.length ? welcomeCalls[0].text.match(/Kata sandi: (\S+)/) : null;
  const newLogin = await fetch(base + "/login", {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ whatsapp: "081299988877", password: pwMatch ? pwMatch[1] : "" }).toString(),
  });
  check("v3.3 approve: new owner can log in with the WhatsApped password",
    !!pwMatch && newLogin.status === 302 &&
    (newLogin.headers.getSetCookie()[0] || "").startsWith("kost_session="));
  res = await postForm("/admin/requests/approve", { request_id: String(waReq.id) }, { cookie: adminCookie });
  check("v3.3 approve twice: no duplicate owner, no second WhatsApp",
    res.status === 302 &&
    Number(q("SELECT COUNT(*) AS n FROM owners WHERE whatsapp = '6281299988877'")[0].n) === 1 &&
    callsTo("6281299988877").length === 1);

  // Reject: status flips, nothing is sent.
  const burstReq = reqRows().find((r) => r.name === "Burst 0");
  res = await postForm("/admin/requests/reject", { request_id: String(burstReq.id) }, { cookie: adminCookie });
  const burstAfter = q("SELECT * FROM access_requests WHERE id = ?", burstReq.id)[0];
  check("v3.3 reject: status rejected, decided_at set, no WhatsApp to the prospect",
    res.status === 302 && burstAfter.status === "rejected" && !!burstAfter.decided_at &&
    callsTo("6281355500010").length === 0);

  check("v3.3: funnel activity adds no notifications_log rows",
    Number(q("SELECT COUNT(*) AS n FROM notifications_log")[0].n) === logCountBefore);

  const result = summary();
  app.server.close();
  turso.close();
  waha.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
