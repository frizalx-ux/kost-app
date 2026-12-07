"use strict";
// Test harness for Kost Tracker: a fake Turso (libSQL) HTTP pipeline
// server backed by a real in-process SQLite database (node:sqlite), and
// a fake WAHA server that records sendText calls. Lets the real app code
// run end-to-end with zero external services.
const http = require("http");
const { DatabaseSync } = require("node:sqlite");

function encodeCell(v) {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "bigint") return { type: "integer", value: v.toString() };
  if (typeof v === "number") {
    return Number.isInteger(v)
      ? { type: "integer", value: String(v) }
      : { type: "float", value: v };
  }
  if (typeof v === "string") return { type: "text", value: v };
  if (v instanceof Uint8Array) return { type: "blob", value: Buffer.from(v).toString("base64") };
  return { type: "text", value: String(v) };
}

function decodeArg(a) {
  if (!a || a.type === "null") return null;
  if (a.type === "integer" || a.type === "float") return Number(a.value);
  return a.value;
}

function startFakeTurso() {
  const db = new DatabaseSync(":memory:");
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const results = [];
        for (const r of parsed.requests || []) {
          if (r.type === "close") {
            results.push({ type: "success", response: { type: "close" } });
            continue;
          }
          const stmt = r.stmt || {};
          const sql = stmt.sql || "";
          const args = (stmt.args || []).map(decodeArg);
          try {
            const prepared = db.prepare(sql);
            if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
              prepared.setReturnArrays(true);
              const rows = prepared.all(...args);
              const cols = prepared.columns().map((c) => ({ name: c.name }));
              results.push({
                type: "success",
                response: {
                  type: "execute",
                  result: {
                    cols,
                    rows: rows.map((row) => row.map(encodeCell)),
                    affected_row_count: 0,
                    last_insert_rowid: null,
                  },
                },
              });
            } else {
              const out = prepared.run(...args);
              results.push({
                type: "success",
                response: {
                  type: "execute",
                  result: {
                    cols: [],
                    rows: [],
                    affected_row_count: Number(out.changes),
                    last_insert_rowid: out.lastInsertRowid != null ? String(out.lastInsertRowid) : null,
                  },
                },
              });
            }
          } catch (err) {
            results.push({ type: "error", error: { message: String(err.message || err), code: "SQLITE_ERROR" } });
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ baton: null, base_url: null, results }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: "http://127.0.0.1:" + server.address().port,
        db,
        close: () => { server.close(); db.close(); },
      });
    });
  });
}

function startFakeWaha() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/api/sendText") {
        let parsed = {};
        try { parsed = JSON.parse(body || "{}"); } catch { /* keep empty */ }
        calls.push({ chatId: parsed.chatId, text: parsed.text, session: parsed.session, apiKey: req.headers["x-api-key"] });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "fake-msg-" + calls.length }));
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: "http://127.0.0.1:" + server.address().port,
        calls,
        close: () => server.close(),
      });
    });
  });
}

// Tiny assertion kit shared by the smoke suites.
function makeChecker(suiteName) {
  let pass = 0, fail = 0;
  const failures = [];
  function check(name, cond, extra) {
    if (cond) { pass++; console.log("  ok  " + name); }
    else {
      fail++;
      failures.push(name + (extra ? " — " + extra : ""));
      console.log("  FAIL " + name + (extra ? " — " + extra : ""));
    }
  }
  function summary() {
    console.log(`[${suiteName}] ${pass} passed, ${fail} failed`);
    return { pass, fail, failures };
  }
  return { check, summary };
}

module.exports = { startFakeTurso, startFakeWaha, makeChecker };
