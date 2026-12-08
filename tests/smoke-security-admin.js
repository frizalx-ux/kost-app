"use strict";
// Kost Tracker v3.3.2 security suite — fail-closed admin password.
// Started with ADMIN_WHATSAPP set and ADMIN_PASSWORD deliberately
// UNSET: before v3.3.2 the admin branch compared the submitted
// password against the "" default, so an empty password logged in as
// admin. Now the branch can only match a non-empty configured
// password, a startup warning flags the misconfiguration, and owner
// logins keep working (the server must NOT refuse to start).
const crypto = require("crypto");
const { startFakeTurso, makeChecker } = require("./harness");

function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(pw, salt, 64).toString("hex");
}

(async () => {
  const turso = await startFakeTurso();
  process.env.TURSO_DATABASE_URL = turso.url;
  process.env.TURSO_AUTH_TOKEN = "test-token";
  delete process.env.WA_PROVIDER; // dry-run
  process.env.SESSION_SECRET = "test-secret";
  process.env.ADMIN_WHATSAPP = "6281100000000";
  delete process.env.ADMIN_PASSWORD; // the misconfiguration under test

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(" ")); };
  const app = require("../server.js");
  console.warn = origWarn;

  const { check, summary } = makeChecker("smoke-security-admin");
  const db = turso.db;
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  await app.migrate();
  run("INSERT INTO owners (name, whatsapp, password_hash) VALUES ('Pemilik P', '6281100000044', ?)", hashPw("ownerpwP"));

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

  check("v3.3.2 admin: startup warning flags ADMIN_WHATSAPP set with empty ADMIN_PASSWORD",
    warnings.some((w) => w.includes("ADMIN_WHATSAPP is set but ADMIN_PASSWORD is empty")),
    JSON.stringify(warnings));

  {
    const { res, body } = await postLogin("081100000000", "");
    const cookies = res.headers.getSetCookie();
    check("v3.3.2 admin: empty password for the admin number is refused (401, no session cookie)",
      res.status === 401 && body.includes("Nomor WhatsApp atau kata sandi salah.") &&
      !cookies.some((c) => c.startsWith("kost_session=")),
      "status=" + res.status + " cookies=" + JSON.stringify(cookies));
  }
  {
    const { res } = await postLogin("081100000000", "anything-else");
    check("v3.3.2 admin: no password at all matches the admin branch while unconfigured",
      res.status === 401, "status=" + res.status);
  }
  {
    const { res } = await postLogin("081100000044", "ownerpwP");
    const raw = res.headers.getSetCookie()[0] || "";
    check("v3.3.2 admin: owner login still works (server started, owners unaffected)",
      res.status === 302 && raw.startsWith("kost_session="), "status=" + res.status);
  }

  const result = summary();
  app.server.close();
  turso.close();
  process.exit(result.fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
