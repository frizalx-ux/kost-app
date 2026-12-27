"use strict";
// Runs every Kost Tracker smoke suite in its own process (each suite
// sets its own env before loading server.js) and aggregates results.
const { spawnSync } = require("child_process");
const suites = ["smoke-waha.js", "smoke-dryrun.js", "smoke-migrate.js", "smoke-v1.js",
  "smoke-security.js", "smoke-security-global.js",
  "smoke-security-v332.js", "smoke-security-admin.js",
  "smoke-owner-controls.js", "smoke-p1.js", "smoke-pending-features.js", "smoke-public-booking.js", "smoke-demo-pendopo.js"];
let failed = 0;
for (const suite of suites) {
  console.log("\n=== " + suite + " ===");
  const res = spawnSync(process.execPath, [__dirname + "/" + suite], { stdio: "inherit" });
  if (res.status !== 0) { failed++; console.log("SUITE FAILED: " + suite); }
}
console.log(failed ? `\n${failed} suite(s) FAILED` : "\nALL SUITES PASSED");
process.exit(failed ? 1 : 0);
