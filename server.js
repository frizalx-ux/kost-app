#!/usr/bin/env node
"use strict";
/**
 * Kost Tracker — aplikasi web untuk pemilik kost (boarding house).
 *
 * Zero npm dependencies: only Node built-ins (http, crypto) + global fetch.
 * Data lives in a Turso (libSQL) database, reached over its HTTP API.
 *
 * Env vars:
 *   SERVER_PORT or PORT (default 3000; SERVER_PORT is the host-assigned port, e.g. on Botkeep)
 *   TURSO_DATABASE_URL e.g. https://<db>-<org>.turso.io  (libsql:// also works)
 *   TURSO_AUTH_TOKEN   per-database auth token (secret — set on the host only)
 *   ADMIN_WHATSAPP     admin login (WhatsApp number)
 *   ADMIN_PASSWORD     admin password
 *   SESSION_SECRET     secret used to sign session cookies
 */

const http = require("http");
const crypto = require("crypto");

const PORT = parseInt(process.env.SERVER_PORT || process.env.PORT || "3000", 10);
const DB_URL = (process.env.TURSO_DATABASE_URL || "").replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
const DB_TOKEN = process.env.TURSO_AUTH_TOKEN || "";
const ADMIN_WHATSAPP = normalizeWa(process.env.ADMIN_WHATSAPP || "");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

if (!DB_URL || !DB_TOKEN) {
  console.error("TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be set");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function normalizeWa(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("0")) d = "62" + d.slice(1);
  else if (d.startsWith("8")) d = "62" + d;
  return d;
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function rp(n) {
  return "Rp" + Number(n || 0).toLocaleString("id-ID");
}

function currentPeriod() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

function periodLabel(period) {
  const names = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli",
    "Agustus", "September", "Oktober", "November", "Desember"];
  const [y, m] = period.split("-");
  return names[parseInt(m, 10) - 1] + " " + y;
}

// ---------------------------------------------------------------------------
// libSQL (Turso) HTTP client — pipeline API with parameterized args
// ---------------------------------------------------------------------------

function toArg(v) {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "number") {
    return Number.isInteger(v)
      ? { type: "integer", value: String(v) }
      : { type: "float", value: v };
  }
  return { type: "text", value: String(v) };
}

function fromCell(cell) {
  if (!cell || cell.type === "null") return null;
  if (cell.type === "integer" || cell.type === "float") return Number(cell.value);
  return cell.value;
}

async function dbExecute(sql, args = []) {
  const res = await fetch(DB_URL + "/v2/pipeline", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + DB_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      requests: [
        { type: "execute", stmt: { sql, args: args.map(toArg) } },
        { type: "close" },
      ],
    }),
  });
  if (!res.ok) throw new Error("DB HTTP " + res.status + ": " + (await res.text()).slice(0, 300));
  const data = await res.json();
  const first = data.results && data.results[0];
  if (!first || first.type === "error") {
    throw new Error("DB error: " + JSON.stringify(first && first.error).slice(0, 300));
  }
  const result = first.response.result;
  const cols = result.cols.map((c) => c.name);
  const rows = result.rows.map((row) => {
    const obj = {};
    cols.forEach((name, i) => { obj[name] = fromCell(row[i]); });
    return obj;
  });
  return { rows, affected: result.affected_row_count, lastId: result.last_insert_rowid };
}

async function dbQuery(sql, args = []) {
  const { rows } = await dbExecute(sql, args);
  return rows;
}

// ---------------------------------------------------------------------------
// Password hashing (scrypt + per-user salt, stored as "salt:hash" hex)
// ---------------------------------------------------------------------------

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return salt + ":" + hash;
}

function verifyPassword(password, stored) {
  const parts = String(stored || "").split(":");
  if (parts.length !== 2) return false;
  const [salt, expected] = parts;
  const actual = crypto.scryptSync(password, salt, 64);
  const exp = Buffer.from(expected, "hex");
  return actual.length === exp.length && crypto.timingSafeEqual(actual, exp);
}

// ---------------------------------------------------------------------------
// Signed session cookie (HMAC-SHA256)
// ---------------------------------------------------------------------------

function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return body + "." + sig;
}

function readSession(req) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)kost_session=([^;]+)/);
  if (!match) return null;
  const [body, sig] = decodeURIComponent(match[1]).split(".");
  if (!body || !sig) return null;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function sessionCookie(value) {
  return "kost_session=" + encodeURIComponent(value) +
    "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + Math.floor(SESSION_TTL_MS / 1000);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function sendHtml(res, status, html) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1e6) req.destroy();
    });
    req.on("end", () => resolve(new URLSearchParams(data)));
    req.on("error", reject);
  });
}

function layout(title, session, content) {
  const nav = session ? `
    <nav>
      ${session.role === "admin"
        ? `<a href="/admin">Admin</a>`
        : `<a href="/">Dashboard</a><a href="/rooms">Kamar</a><a href="/tenants">Penyewa</a>`}
      <form method="post" action="/logout" class="inline"><button type="submit" class="linkbtn">Keluar (${esc(session.name)})</button></form>
    </nav>` : "";
  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Kost Tracker</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: system-ui, sans-serif; margin: 0; background: #f4f6f5; color: #1c2420; }
  header { background: #128c4b; color: #fff; padding: 12px 16px; }
  header h1 { font-size: 18px; margin: 0; }
  nav { display: flex; gap: 14px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
  nav a { color: #fff; text-decoration: none; font-weight: 600; font-size: 14px; }
  .linkbtn { background: none; border: none; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; padding: 0; }
  main { max-width: 720px; margin: 0 auto; padding: 16px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; margin-bottom: 16px; }
  .card { background: #fff; border-radius: 10px; padding: 12px; text-align: center; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .card .num { font-size: 24px; font-weight: 700; }
  .card .lbl { font-size: 12px; color: #5a6a61; }
  .item { background: #fff; border-radius: 10px; padding: 12px; margin-bottom: 10px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .item .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .badge { font-size: 12px; padding: 2px 8px; border-radius: 999px; font-weight: 700; }
  .paid { background: #e2f4e8; color: #0d7038; }
  .unpaid { background: #fde8e8; color: #a11; }
  .btn { display: inline-block; background: #128c4b; color: #fff; border: none; border-radius: 8px;
         padding: 8px 14px; font-size: 14px; font-weight: 600; text-decoration: none; cursor: pointer; }
  .btn.secondary { background: #e8eeeb; color: #1c2420; }
  .btn.wa { background: #25d366; color: #06330f; }
  form.inline { display: inline; }
  .formbox { background: #fff; border-radius: 10px; padding: 16px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  label { display: block; font-size: 13px; font-weight: 600; margin: 10px 0 4px; }
  input, select { width: 100%; padding: 10px; border: 1px solid #c9d4cd; border-radius: 8px; font-size: 15px; }
  .error { background: #fde8e8; color: #a11; padding: 10px; border-radius: 8px; margin-bottom: 12px; }
  .muted { color: #5a6a61; font-size: 13px; }
  h2 { font-size: 17px; margin: 18px 0 10px; }
</style>
</head>
<body>
<header><h1>Kost Tracker</h1>${nav}</header>
<main>${content}</main>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function loginPage(error) {
  return layout("Masuk", null, `
    <div class="formbox">
      <h2>Masuk</h2>
      ${error ? `<div class="error">${esc(error)}</div>` : ""}
      <form method="post" action="/login">
        <label>Nomor WhatsApp</label>
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" required>
        <label>Kata Sandi</label>
        <input name="password" type="password" required>
        <p><button class="btn" type="submit">Masuk</button></p>
      </form>
    </div>`);
}

async function dashboardPage(session) {
  const ownerId = session.uid;
  const period = currentPeriod();
  const [roomCount] = await dbQuery("SELECT COUNT(*) AS c FROM rooms WHERE owner_id = ?", [ownerId]);
  const [occ] = await dbQuery(
    "SELECT COUNT(DISTINCT room_id) AS c FROM tenants WHERE owner_id = ? AND active = 1 AND room_id IS NOT NULL",
    [ownerId]);
  const tenants = await dbQuery(
    `SELECT t.id, t.name, t.whatsapp, t.due_day,
            r.name AS room_name, r.price AS price, p.status AS pay_status
       FROM tenants t
       LEFT JOIN rooms r ON r.id = t.room_id
       LEFT JOIN payments p ON p.tenant_id = t.id AND p.period = ?
      WHERE t.owner_id = ? AND t.active = 1
      ORDER BY t.name`, [period, ownerId]);
  const paidCount = tenants.filter((t) => t.pay_status === "paid").length;
  const unpaidCount = tenants.length - paidCount;

  const items = tenants.map((t) => {
    const isPaid = t.pay_status === "paid";
    let actions = "";
    if (!isPaid) {
      const msg =
        `Halo ${t.name}, semoga sehat selalu. ` +
        `Ini pengingat pembayaran kost ${t.room_name || ""} untuk periode ${periodLabel(period)} ` +
        `sebesar ${rp(t.price)}. Jatuh tempo setiap tanggal ${t.due_day}. Terima kasih.`;
      const waLink = "https://wa.me/" + normalizeWa(t.whatsapp) + "?text=" + encodeURIComponent(msg);
      actions = `
        <a class="btn wa" href="${esc(waLink)}" target="_blank" rel="noopener">Ingatkan via WhatsApp</a>
        <form method="post" action="/payments/mark" class="inline">
          <input type="hidden" name="tenant_id" value="${t.id}">
          <button class="btn secondary" type="submit">Tandai Lunas</button>
        </form>`;
    }
    return `
    <div class="item">
      <div class="row">
        <div>
          <strong>${esc(t.name)}</strong><br>
          <span class="muted">${esc(t.room_name || "Tanpa kamar")} • ${rp(t.price)} • tempo tgl ${t.due_day}</span>
        </div>
        <span class="badge ${isPaid ? "paid" : "unpaid"}">${isPaid ? "Lunas" : "Belum Bayar"}</span>
      </div>
      ${actions ? `<div style="margin-top:10px; display:flex; gap:8px; flex-wrap:wrap;">${actions}</div>` : ""}
    </div>`;
  }).join("");

  return layout("Dashboard", session, `
    <h2>Ringkasan — ${esc(periodLabel(period))}</h2>
    <div class="cards">
      <div class="card"><div class="num">${roomCount.c}</div><div class="lbl">Total Kamar</div></div>
      <div class="card"><div class="num">${occ.c}</div><div class="lbl">Terisi</div></div>
      <div class="card"><div class="num">${roomCount.c - occ.c}</div><div class="lbl">Kosong</div></div>
      <div class="card"><div class="num">${paidCount}</div><div class="lbl">Sudah Bayar</div></div>
      <div class="card"><div class="num">${unpaidCount}</div><div class="lbl">Belum Bayar</div></div>
    </div>
    <h2>Penyewa Aktif</h2>
    ${items || `<p class="muted">Belum ada penyewa. Tambahkan di menu Penyewa.</p>`}`);
}

async function roomsPage(session) {
  const ownerId = session.uid;
  const rooms = await dbQuery(
    `SELECT r.id, r.name, r.price,
            (SELECT t.name FROM tenants t WHERE t.room_id = r.id AND t.active = 1 LIMIT 1) AS tenant_name
       FROM rooms r WHERE r.owner_id = ? ORDER BY r.name`, [ownerId]);
  const items = rooms.map((r) => `
    <div class="item"><div class="row">
      <div><strong>${esc(r.name)}</strong><br><span class="muted">${rp(r.price)} / bulan</span></div>
      <span class="badge ${r.tenant_name ? "paid" : "unpaid"}">${r.tenant_name ? "Terisi: " + esc(r.tenant_name) : "Kosong"}</span>
    </div></div>`).join("");
  return layout("Kamar", session, `
    <h2>Daftar Kamar</h2>
    ${items || `<p class="muted">Belum ada kamar.</p>`}
    <h2>Tambah Kamar</h2>
    <div class="formbox">
      <form method="post" action="/rooms">
        <label>Nama / Nomor Kamar</label>
        <input name="name" required placeholder="cth: Kamar 1">
        <label>Harga per Bulan (Rp)</label>
        <input name="price" type="number" min="0" step="1000" required placeholder="750000">
        <p><button class="btn" type="submit">Tambah Kamar</button></p>
      </form>
    </div>`);
}

async function tenantsPage(session) {
  const ownerId = session.uid;
  const rooms = await dbQuery("SELECT id, name FROM rooms WHERE owner_id = ? ORDER BY name", [ownerId]);
  const tenants = await dbQuery(
    `SELECT t.id, t.name, t.whatsapp, t.due_day, t.active, r.name AS room_name
       FROM tenants t LEFT JOIN rooms r ON r.id = t.room_id
      WHERE t.owner_id = ? ORDER BY t.active DESC, t.name`, [ownerId]);
  const items = tenants.map((t) => `
    <div class="item"><div class="row">
      <div><strong>${esc(t.name)}</strong><br>
      <span class="muted">${esc(t.room_name || "Tanpa kamar")} • WA ${esc(t.whatsapp)} • tempo tgl ${t.due_day}</span></div>
      ${t.active
        ? `<form method="post" action="/tenants/deactivate" class="inline">
             <input type="hidden" name="tenant_id" value="${t.id}">
             <button class="btn secondary" type="submit">Nonaktifkan</button>
           </form>`
        : `<span class="badge unpaid">Nonaktif</span>`}
    </div></div>`).join("");
  const options = rooms.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join("");
  return layout("Penyewa", session, `
    <h2>Daftar Penyewa</h2>
    ${items || `<p class="muted">Belum ada penyewa.</p>`}
    <h2>Tambah Penyewa</h2>
    <div class="formbox">
      <form method="post" action="/tenants">
        <label>Nama Penyewa</label>
        <input name="name" required>
        <label>Nomor WhatsApp</label>
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" required>
        <label>Kamar</label>
        <select name="room_id"><option value="">— Tanpa kamar —</option>${options}</select>
        <label>Tanggal Jatuh Tempo (1–28)</label>
        <input name="due_day" type="number" min="1" max="28" value="1" required>
        <p><button class="btn" type="submit">Tambah Penyewa</button></p>
      </form>
    </div>`);
}

async function adminPage(session, message) {
  const owners = await dbQuery(
    `SELECT o.id, o.name, o.whatsapp, o.created_at,
            (SELECT COUNT(*) FROM rooms r WHERE r.owner_id = o.id) AS room_count,
            (SELECT COUNT(*) FROM tenants t WHERE t.owner_id = o.id AND t.active = 1) AS tenant_count
       FROM owners o ORDER BY o.created_at`);
  const items = owners.map((o) => `
    <div class="item"><div class="row">
      <div><strong>${esc(o.name)}</strong><br><span class="muted">WA ${esc(o.whatsapp)}</span></div>
      <span class="muted">${o.room_count} kamar • ${o.tenant_count} penyewa aktif</span>
    </div></div>`).join("");
  return layout("Admin", session, `
    <h2>Admin — Pemilik Kost</h2>
    ${message ? `<div class="item">${esc(message)}</div>` : ""}
    ${items || `<p class="muted">Belum ada pemilik terdaftar.</p>`}
    <h2>Buat Akun Pemilik</h2>
    <div class="formbox">
      <form method="post" action="/admin/owners">
        <label>Nama Pemilik</label>
        <input name="name" required>
        <label>Nomor WhatsApp (untuk login)</label>
        <input name="whatsapp" type="tel" inputmode="tel" placeholder="08xxxxxxxxxx" required>
        <label>Kata Sandi</label>
        <input name="password" type="text" required>
        <p><button class="btn" type="submit">Buat Akun</button></p>
      </form>
    </div>`);
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleLogin(req, res) {
  const form = await readBody(req);
  const whatsapp = normalizeWa(form.get("whatsapp"));
  const password = form.get("password") || "";

  if (ADMIN_WHATSAPP && whatsapp === ADMIN_WHATSAPP && password === ADMIN_PASSWORD) {
    const cookie = signSession({ uid: 0, role: "admin", name: "Admin", exp: Date.now() + SESSION_TTL_MS });
    res.writeHead(302, { Location: "/admin", "Set-Cookie": sessionCookie(cookie) });
    return res.end();
  }

  const rows = await dbQuery("SELECT id, name, password_hash FROM owners WHERE whatsapp = ?", [whatsapp]);
  const owner = rows[0];
  if (owner && verifyPassword(password, owner.password_hash)) {
    const cookie = signSession({ uid: owner.id, role: "owner", name: owner.name, exp: Date.now() + SESSION_TTL_MS });
    res.writeHead(302, { Location: "/", "Set-Cookie": sessionCookie(cookie) });
    return res.end();
  }
  return sendHtml(res, 401, loginPage("Nomor WhatsApp atau kata sandi salah."));
}

async function handleMarkPaid(req, res, session) {
  const form = await readBody(req);
  const tenantId = parseInt(form.get("tenant_id"), 10);
  const period = currentPeriod();
  const rows = await dbQuery(
    `SELECT t.id, r.price AS price FROM tenants t
       LEFT JOIN rooms r ON r.id = t.room_id
      WHERE t.id = ? AND t.owner_id = ? AND t.active = 1`, [tenantId, session.uid]);
  if (rows.length) {
    await dbExecute(
      `INSERT INTO payments (owner_id, tenant_id, period, amount, status, paid_at)
       VALUES (?, ?, ?, ?, 'paid', datetime('now'))
       ON CONFLICT(tenant_id, period)
       DO UPDATE SET status = 'paid', paid_at = datetime('now'), amount = excluded.amount`,
      [session.uid, tenantId, period, rows[0].price || 0]);
  }
  return redirect(res, "/");
}

async function handleAddRoom(req, res, session) {
  const form = await readBody(req);
  const name = (form.get("name") || "").trim();
  const price = parseInt(form.get("price"), 10);
  if (name && Number.isFinite(price) && price >= 0) {
    await dbExecute("INSERT INTO rooms (owner_id, name, price) VALUES (?, ?, ?)",
      [session.uid, name, price]);
  }
  return redirect(res, "/rooms");
}

async function handleAddTenant(req, res, session) {
  const form = await readBody(req);
  const name = (form.get("name") || "").trim();
  const whatsapp = normalizeWa(form.get("whatsapp"));
  const roomRaw = form.get("room_id");
  const roomId = roomRaw ? parseInt(roomRaw, 10) : null;
  let dueDay = parseInt(form.get("due_day"), 10);
  if (!Number.isFinite(dueDay) || dueDay < 1) dueDay = 1;
  if (dueDay > 28) dueDay = 28;
  if (name && whatsapp) {
    if (roomId) {
      const ok = await dbQuery("SELECT id FROM rooms WHERE id = ? AND owner_id = ?", [roomId, session.uid]);
      if (!ok.length) return redirect(res, "/tenants");
    }
    await dbExecute(
      "INSERT INTO tenants (owner_id, room_id, name, whatsapp, due_day) VALUES (?, ?, ?, ?, ?)",
      [session.uid, roomId, name, whatsapp, dueDay]);
  }
  return redirect(res, "/tenants");
}

async function handleDeactivateTenant(req, res, session) {
  const form = await readBody(req);
  const tenantId = parseInt(form.get("tenant_id"), 10);
  if (Number.isFinite(tenantId)) {
    await dbExecute("UPDATE tenants SET active = 0 WHERE id = ? AND owner_id = ?",
      [tenantId, session.uid]);
  }
  return redirect(res, "/tenants");
}

async function handleCreateOwner(req, res, session) {
  const form = await readBody(req);
  const name = (form.get("name") || "").trim();
  const whatsapp = normalizeWa(form.get("whatsapp"));
  const password = form.get("password") || "";
  let message = "";
  if (name && whatsapp && password) {
    const existing = await dbQuery("SELECT id FROM owners WHERE whatsapp = ?", [whatsapp]);
    if (existing.length) {
      message = "Nomor WhatsApp sudah terdaftar.";
    } else {
      await dbExecute("INSERT INTO owners (name, whatsapp, password_hash) VALUES (?, ?, ?)",
        [name, whatsapp, hashPassword(password)]);
      message = "Akun pemilik " + name + " berhasil dibuat.";
    }
  }
  return sendHtml(res, 200, await adminPage(session, message));
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const method = req.method;

    if (path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (path === "/login" && method === "GET") {
      if (readSession(req)) return redirect(res, "/");
      return sendHtml(res, 200, loginPage());
    }
    if (path === "/login" && method === "POST") return await handleLogin(req, res);
    if (path === "/logout" && method === "POST") {
      res.writeHead(302, {
        Location: "/login",
        "Set-Cookie": "kost_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0",
      });
      return res.end();
    }

    const session = readSession(req);
    if (!session) return redirect(res, "/login");

    if (session.role === "admin") {
      if (path === "/admin" && method === "GET") return sendHtml(res, 200, await adminPage(session));
      if (path === "/admin/owners" && method === "POST") return await handleCreateOwner(req, res, session);
      return redirect(res, "/admin");
    }

    // Owner routes
    if (path === "/" && method === "GET") return sendHtml(res, 200, await dashboardPage(session));
    if (path === "/rooms" && method === "GET") return sendHtml(res, 200, await roomsPage(session));
    if (path === "/rooms" && method === "POST") return await handleAddRoom(req, res, session);
    if (path === "/tenants" && method === "GET") return sendHtml(res, 200, await tenantsPage(session));
    if (path === "/tenants" && method === "POST") return await handleAddTenant(req, res, session);
    if (path === "/tenants/deactivate" && method === "POST") return await handleDeactivateTenant(req, res, session);
    if (path === "/payments/mark" && method === "POST") return await handleMarkPaid(req, res, session);

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Tidak ditemukan");
  } catch (err) {
    console.error(err);
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Terjadi kesalahan pada server.");
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Kost Tracker listening on port " + PORT);
});
