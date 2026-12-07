"use strict";
// Kost Tracker v3.3.1 security suite — global access-request ceiling.
// Dry-run mode (no WA gateway): fires 50 honeypot submissions, each
// from a DIFFERENT client key, so the per-key limit never trips; the
// 51st must be stopped by the global ceiling alone. Honeypot
// submissions create no rows, so the DB stays empty throughout.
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
  const { check, summary } = makeChecker("smoke-security-global");
  const db = turso.db;
  const q = (sql, ...a) => db.prepare(sql).all(...a);

  await app.migrate();
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const honeypot = (ip) => fetch(base + "/minta-akses", {
    method: "POST", redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Forwarded-For": ip,
    },
    body: new URLSearchParams({
      name: "Bot", whatsapp: "081200000001", email: "", city: "Botcity",
      rooms_count: "", note: "", website: "http://spam.example",
    }).toString(),
  });

  let ok = 0;
  for (let i = 1; i <= 50; i++) {
    const res = await honeypot("203.0.113." + i);
    if (res.status === 200) ok++;
    await res.text();
  }
  check("v3.3.1 global ceiling: first 50 submissions (distinct keys) pass, zero rows (honeypot)",
    ok === 50 && Number(q("SELECT COUNT(*) AS n FROM access_requests")[0].n) === 0,
    "ok=" + ok);

  const res = await honeypot("203.0.113.200");
  const body = await res.text();
  check("v3.3.1 global ceiling: 51st submission blocked (429) even from a brand-new key",
    res.status === 429 && body.includes("Terlalu banyak permintaan saat ini"),
    "status=" + res.status);

  const result = summary();
  app.server.close();
  turso.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
