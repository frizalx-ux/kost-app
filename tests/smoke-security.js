"use strict";
// Kost Tracker v3.3.1 security suite — WAHA mode (fake recording WAHA).
// Covers: Secure session cookie, per-account login lockout with
// doubling backoff + reset on success (incl. nonexistent numbers and
// the admin account behaving identically), the admin-alert cap with
// summary batching, and the request-access limiter keyed on the
// right-most X-Forwarded-For hop (spoof-proof).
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
  const { check, summary } = makeChecker("smoke-security");
  const db = turso.db;
  const q = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const adminCalls = () => waha.calls.filter((c) => c.chatId === "6281100000000@c.us");

  await app.migrate();
  run("INSERT INTO owners (name, whatsapp, password_hash) VALUES ('Kunci A', '6281100000011', ?)", hashPw("ownerpwA"));
  run("INSERT INTO owners (name, whatsapp, password_hash) VALUES ('Bebas B', '6281100000022', ?)", hashPw("ownerpwB"));

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const postLogin = async (whatsapp, password) => {
    const res = await fetch(base + "/login", {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ whatsapp, password }).toString(),
    });
    return { res, body: await res.text() };
  };
  const postForm = (path, fields, xff) => fetch(base + path, {
    method: "POST", redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(xff ? { "X-Forwarded-For": xff } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });

  // ---- Secure cookie -------------------------------------------------------
  {
    const { res } = await postLogin("081100000022", "ownerpwB");
    const raw = res.headers.getSetCookie()[0] || "";
    check("v3.3.1 cookie: session cookie has Secure + HttpOnly + SameSite=Lax",
      res.status === 302 && raw.startsWith("kost_session=") &&
      raw.includes("; Secure;") && raw.includes("HttpOnly") && raw.includes("SameSite=Lax"),
      raw);
  }

  // ---- Login lockout: 5 failures lock, correct password refused ------------
  {
    let all401 = true;
    for (let i = 0; i < 5; i++) {
      const { res, body } = await postLogin("081100000011", "wrongpw");
      if (res.status !== 401 || !body.includes("Nomor WhatsApp atau kata sandi salah.")) all401 = false;
    }
    check("v3.3.1 lockout: 5 wrong passwords -> 401 with the usual message", all401);
    const { res, body } = await postLogin("081100000011", "ownerpwA");
    check("v3.3.1 lockout: 6th attempt refused even with the CORRECT password (429 + lockout message)",
      res.status === 429 && body.includes("dikunci sementara") && body.includes("coba lagi dalam"),
      "status=" + res.status);
    const other = await postLogin("081100000022", "ownerpwB");
    check("v3.3.1 lockout: a different account is unaffected", other.res.status === 302);
    const g = app.loginGuards.get("6281100000011");
    const remainMs = g ? g.lockedUntil - Date.now() : 0;
    check("v3.3.1 lockout: first lock is ~5 minutes, backoff level 1",
      !!g && g.level === 1 && remainMs > 4 * 60000 && remainMs <= 5 * 60000 + 5000 &&
      app.loginLockedMinutes("6281100000011") === 5,
      JSON.stringify(g));
  }

  // ---- Backoff doubles on the next lockout ----------------------------------
  {
    const g = app.loginGuards.get("6281100000011");
    g.lockedUntil = Date.now() - 1000; // simulate the first lock expiring
    let all401 = true;
    for (let i = 0; i < 5; i++) {
      const { res } = await postLogin("081100000011", "wrongpw");
      if (res.status !== 401) all401 = false;
    }
    check("v3.3.1 backoff: after expiry, 5 fresh failures re-lock (401s first)", all401);
    const g2 = app.loginGuards.get("6281100000011");
    const remainMs = g2 ? g2.lockedUntil - Date.now() : 0;
    check("v3.3.1 backoff: second lock doubles to ~10 minutes, level 2",
      !!g2 && g2.level === 2 && remainMs > 9 * 60000 && remainMs <= 10 * 60000 + 5000,
      "remainMs=" + remainMs);
  }

  // ---- Nonexistent numbers throttle identically (no existence leak) ---------
  {
    let all401 = true;
    for (let i = 0; i < 5; i++) {
      const { res, body } = await postLogin("081999999999", "whatever");
      if (res.status !== 401 || !body.includes("Nomor WhatsApp atau kata sandi salah.")) all401 = false;
    }
    check("v3.3.1 lockout: nonexistent number gets the same 401s", all401);
    const { res, body } = await postLogin("081999999999", "whatever");
    check("v3.3.1 lockout: nonexistent number locks too (429, same behaviour)",
      res.status === 429 && body.includes("dikunci sementara") &&
      !!app.loginGuards.get("6281999999999"), "status=" + res.status);
  }

  // ---- Successful login resets the failure counter ---------------------------
  {
    for (let i = 0; i < 4; i++) await postLogin("081100000022", "wrongpw");
    const ok1 = await postLogin("081100000022", "ownerpwB");
    check("v3.3.1 reset: 4 failures do not lock; success still works", ok1.res.status === 302);
    for (let i = 0; i < 4; i++) await postLogin("081100000022", "wrongpw");
    const ok2 = await postLogin("081100000022", "ownerpwB");
    check("v3.3.1 reset: success cleared the counter (4 more failures, still no lock)",
      ok2.res.status === 302 && !app.loginGuards.get("6281100000022"));
  }

  // ---- clientIp: right-most hop wins -----------------------------------------
  check("v3.3.1 clientIp: right-most XFF hop is the key; socket is the fallback",
    app.clientIp({ headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" }, socket: { remoteAddress: "9.9.9.9" } }) === "5.6.7.8" &&
    app.clientIp({ headers: { "x-forwarded-for": "203.0.113.10" }, socket: { remoteAddress: "9.9.9.9" } }) === "203.0.113.10" &&
    app.clientIp({ headers: {}, socket: { remoteAddress: "9.9.9.9" } }) === "9.9.9.9");

  // ---- Admin alert cap + summary batching -------------------------------------
  const reqRows = () => q("SELECT * FROM access_requests ORDER BY id");
  {
    for (let i = 1; i <= 7; i++) {
      const r = await postForm("/minta-akses",
        { name: "Prospek " + i, whatsapp: "0812000011" + (20 + i), email: "", city: "Depok", rooms_count: "", note: "", website: "" },
        "198.51.100." + i);
      await r.text();
    }
    check("v3.3.1 alert cap: all 7 requests are still recorded in the DB",
      reqRows().length === 7, "rows=" + reqRows().length);
    check("v3.3.1 alert cap: only 5 individual admin WhatsApps sent",
      adminCalls().length === 5, "calls=" + adminCalls().length);
    await app.flushAdminAlertSummary();
    const calls = adminCalls();
    const sum = calls.length ? calls[calls.length - 1].text : "";
    check("v3.3.1 alert cap: held alerts flush as ONE summary naming both held requests",
      calls.length === 6 && sum.includes("Ringkasan permintaan akses") &&
      sum.includes("2 permintaan baru") && sum.includes("Prospek 6") && sum.includes("Prospek 7"),
      "calls=" + calls.length);
    await app.flushAdminAlertSummary();
    check("v3.3.1 alert cap: a second flush sends nothing (idempotent)",
      adminCalls().length === 6);
  }

  // ---- Limiter under spoofed / rotating XFF -----------------------------------
  {
    const firstHops = ["10.0.0.1", "172.16.0.9", "192.168.1.1", "8.8.8.8", "1.2.3.4"];
    let passed = 0;
    for (let i = 0; i < 5; i++) {
      const r = await postForm("/minta-akses",
        { name: "Spoof " + i, whatsapp: "0812000022" + (30 + i), email: "", city: "Depok", rooms_count: "", note: "", website: "" },
        firstHops[i] + ", 198.51.100.99");
      if (r.status === 200) passed++;
      await r.text();
    }
    check("v3.3.1 limiter: 5 submissions pass despite rotating spoofed first hops",
      passed === 5 && reqRows().length === 12, "passed=" + passed + " rows=" + reqRows().length);
    const r6 = await postForm("/minta-akses",
      { name: "Spoof 6", whatsapp: "081200002299", email: "", city: "Depok", rooms_count: "", note: "", website: "" },
      "203.0.113.5, 198.51.100.99");
    await r6.text();
    check("v3.3.1 limiter: 6th submission blocked (429) — keyed on the right-most hop, no new row",
      r6.status === 429 && reqRows().length === 12, "status=" + r6.status);
  }

  // ---- The admin account locks identically --------------------------------------
  {
    let all401 = true;
    for (let i = 0; i < 5; i++) {
      const { res } = await postLogin("081100000000", "wrongpw");
      if (res.status !== 401) all401 = false;
    }
    check("v3.3.1 lockout: admin wrong passwords -> 401s", all401);
    const { res, body } = await postLogin("081100000000", "adminpw");
    check("v3.3.1 lockout: admin locks too — correct password refused while locked",
      res.status === 429 && body.includes("dikunci sementara"), "status=" + res.status);
  }

  const result = summary();
  app.server.close();
  turso.close();
  waha.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
