"use strict";
// Kost Tracker v3.3.2 security suite — mark-paid Referer open-redirect
// allowlist and the bounded request-access rate-limit map.
//  - A Referer whose pathname is protocol-relative ("//evil.com")
//    used to pass the startsWith("/") check and land raw in the
//    Location header. Only "/", "/payments" and "/kost/<id>" are
//    honoured now; everything else falls back to "/".
//  - accessHits used to keep every distinct client key forever (up
//    to a full ~16 KB header value each). Keys are truncated to 64
//    chars, stale keys are swept, and the map is capped at 1000 keys.
const crypto = require("crypto");
const { startFakeTurso, startFakeWaha, makeChecker } = require("./harness");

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
  const { check, summary } = makeChecker("smoke-security-v332");
  const db = turso.db;
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const q1 = (sql, ...args) => db.prepare(sql).all(...args)[0];

  await app.migrate();
  run("INSERT INTO owners (name, whatsapp, password_hash) VALUES ('Redirect R', '6281100000033', ?)", hashPw("ownerpwR"));
  const ownerId = Number(q1("SELECT id FROM owners WHERE whatsapp = '6281100000033'").id);
  run("INSERT INTO kosts (owner_id, name, city, address, color) VALUES (?, 'Kost Uji', 'Depok', 'Jl. Uji No. 1', '#e07856')", ownerId);
  const kostId = Number(q1("SELECT id FROM kosts WHERE owner_id = ?", ownerId).id);
  run("INSERT INTO rooms (owner_id, kost_id, name, price) VALUES (?, ?, 'Kamar 1', 1000000)", ownerId, kostId);
  const roomId = Number(q1("SELECT id FROM rooms WHERE owner_id = ?", ownerId).id);
  run("INSERT INTO tenants (owner_id, room_id, name, whatsapp, due_day, active) VALUES (?, ?, 'Sari', '081200003333', 5, 1)", ownerId, roomId);
  const tenantId = Number(q1("SELECT id FROM tenants WHERE owner_id = ?", ownerId).id);

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + app.server.address().port;

  const loginRes = await fetch(base + "/login", {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ whatsapp: "081100000033", password: "ownerpwR" }).toString(),
  });
  await loginRes.text();
  const cookie = (loginRes.headers.getSetCookie()[0] || "").split(";")[0];
  check("v3.3.2 setup: owner login works", loginRes.status === 302 && cookie.startsWith("kost_session="));

  const mark = (referer) => fetch(base + "/payments/mark", {
    method: "POST", redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookie,
      ...(referer ? { Referer: referer } : {}),
    },
    body: new URLSearchParams({ tenant_id: String(tenantId), period: "2026-12" }).toString(),
  });

  // ---- Open redirect: protocol-relative Referer pathname -------------------
  {
    const res = await mark("https://kost.fx-studio.web.id//evil.com");
    await res.text();
    check("v3.3.2 redirect: Referer '//evil.com' pathname falls back to '/' (no open redirect)",
      res.status === 302 && res.headers.get("location") === "/",
      "location=" + res.headers.get("location"));
  }
  {
    const res = await mark("https://evil.com/kost/" + kostId + "/../../x");
    await res.text();
    check("v3.3.2 redirect: non-allowlisted pathname falls back to '/'",
      res.status === 302 && res.headers.get("location") === "/",
      "location=" + res.headers.get("location"));
  }
  {
    const res = await mark(base + "/kost/" + kostId);
    await res.text();
    check("v3.3.2 redirect: legit Referer from the kost page still redirects back there",
      res.status === 302 && res.headers.get("location") === "/kost/" + kostId,
      "location=" + res.headers.get("location"));
  }
  {
    const res = await mark(base + "/payments");
    await res.text();
    check("v3.3.2 redirect: legit Referer from /payments still redirects back there",
      res.status === 302 && res.headers.get("location") === "/payments",
      "location=" + res.headers.get("location"));
  }
  {
    const res = await mark("");
    await res.text();
    check("v3.3.2 redirect: missing Referer still falls back to '/'",
      res.status === 302 && res.headers.get("location") === "/",
      "location=" + res.headers.get("location"));
  }

  // ---- Bounded accessHits map ------------------------------------------------
  {
    const longKey = app.clientIp({
      headers: { "x-forwarded-for": "k".repeat(200) },
      socket: { remoteAddress: "9.9.9.9" },
    });
    check("v3.3.2 map: client key is truncated to 64 characters",
      longKey.length === 64 && longKey === "k".repeat(64), "len=" + longKey.length);
  }
  {
    const now = Date.now();
    for (let i = 0; app.accessHits.size < 1000; i++) {
      app.accessHits.set("v332-fill-" + i, [now]);
    }
    const res = app.accessRateLimited("v332-brand-new-key");
    check("v3.3.2 map: at the 1000-key cap a new key is not tracked, request still allowed (global limiter governs)",
      res === false && app.accessHits.size === 1000 && !app.accessHits.has("v332-brand-new-key"),
      "size=" + app.accessHits.size + " res=" + res);
    const stale = Date.now() - 2 * 60 * 60 * 1000;
    for (const key of app.accessHits.keys()) app.accessHits.set(key, [stale]);
    const res2 = app.accessRateLimited("v332-after-sweep");
    check("v3.3.2 map: keys whose hits all aged out of the window are swept on insert",
      res2 === false && app.accessHits.size === 1 && app.accessHits.has("v332-after-sweep"),
      "size=" + app.accessHits.size + " res=" + res2);
  }

  const result = summary();
  app.server.close();
  turso.close();
  waha.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
