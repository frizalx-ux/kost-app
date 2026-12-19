#!/usr/bin/env bash
# Kost Tracker v3.4.0 deploy + Recon Tester cleanup.
# Run in AWS CloudShell (ap-southeast-1). Secrets stay on the instance:
# admin/Turso credentials are read from /etc/kost.env on-host and never printed.
set -euo pipefail
INSTANCE=gdrive-s3-lightsail
COMMIT=5f2b365ac334112d75ec2cac070c7fa27cb7e808
EXPECT_SHA=ef532908e21c4bc97db5ba6e9dc0c31fc96e45af96eeb4bf7941e0b9c5b32907

aws lightsail get-instance-access-details --instance-name "$INSTANCE" \
  --protocol ssh --region ap-southeast-1 > /tmp/kost-access.json
python3 - <<'PY'
import json
d = json.load(open("/tmp/kost-access.json"))["accessDetails"]
open("/tmp/kost-key.pem", "w").write(d["privateKey"])
open("/tmp/kost-key.pem-cert.pub", "w").write(d["certKey"])
print(d["ipAddress"])
PY
chmod 600 /tmp/kost-key.pem
IP=$(python3 -c "import json;print(json.load(open('/tmp/kost-access.json'))['accessDetails']['ipAddress'])")

ssh -i /tmp/kost-key.pem -o StrictHostKeyChecking=accept-new "ubuntu@$IP" \
  COMMIT="$COMMIT" EXPECT_SHA="$EXPECT_SHA" bash -s <<'REMOTE'
set -euo pipefail
TS=$(date +%Y%m%d-%H%M%S)
KOST_DIR=$(systemctl show kost -p WorkingDirectory --value)
[ -n "$KOST_DIR" ] && [ -f "$KOST_DIR/server.js" ] || KOST_DIR=/home/ubuntu/kost
echo "Kost dir: $KOST_DIR"
mkdir -p "$HOME/kost-backups"
cp "$KOST_DIR/server.js" "$HOME/kost-backups/server.js.bak-pre-owner-controls-$TS"
echo "Code backup: $HOME/kost-backups/server.js.bak-pre-owner-controls-$TS"

# DB backup + pre-checks (token read from env file, never printed)
sudo python3 - "$TS" <<'PY'
import json, urllib.request, gzip, os, sys
env = {}
for line in open("/etc/kost.env"):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1); env[k.strip()] = v.strip().strip('"').strip("'")
host = env["TURSO_DATABASE_URL"].replace("libsql://", "https://").rstrip("/")
token = env["TURSO_AUTH_TOKEN"]
def query(sql, args=None):
    stmt = {"sql": sql}
    if args: stmt["args"] = [{"type": "integer", "value": str(a)} if isinstance(a, int)
                              else {"type": "text", "value": str(a)} for a in args]
    body = json.dumps({"requests": [{"type": "execute", "stmt": stmt}, {"type": "close"}]}).encode()
    req = urllib.request.Request(host + "/v2/pipeline", data=body, headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r: data = json.load(r)
    res = data["results"][0]
    assert res["type"] == "ok", str(res)[:300]
    result = res["response"]["result"]
    cols = [c["name"] for c in result["cols"]]
    rows = []
    for row in result["rows"]:
        vals = []
        for cell in row:
            t = cell["type"]
            vals.append(None if t == "null" else int(cell["value"]) if t == "integer"
                        else float(cell["value"]) if t == "float" else cell["value"])
        rows.append(dict(zip(cols, vals)))
    return rows
def lit(v):
    if v is None: return "NULL"
    if isinstance(v, (int, float)): return repr(v)
    return "'" + str(v).replace("'", "''") + "'"
schema = query("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name")
out = ["PRAGMA foreign_keys=OFF;", "BEGIN TRANSACTION;"]
tables = []
for r in schema:
    out.append(r["sql"].rstrip(";") + ";")
    if r["type"] == "table": tables.append(r["name"])
total = 0
for t in tables:
    rows = query(f'SELECT * FROM "{t}"')
    total += len(rows)
    for row in rows:
        cols = list(row.keys())
        out.append(f'INSERT INTO "{t}" ({",".join(chr(34)+c+chr(34) for c in cols)}) VALUES ({",".join(lit(row[c]) for c in cols)});')
out += ["COMMIT;", "PRAGMA foreign_keys=ON;"]
path = os.path.expanduser(f"~/kost-backups/fx-main-pre-owner-controls-{sys.argv[1]}.sql.gz")
with gzip.open(path, "wt") as f: f.write("\n".join(out) + "\n")
print(f"DB backup: {path} tables={tables} rows={total} bytes={os.path.getsize(path)}")
owners = query("""SELECT o.id,o.name,
  (SELECT COUNT(*) FROM kosts k WHERE k.owner_id=o.id) kosts,
  (SELECT COUNT(*) FROM rooms r WHERE r.owner_id=o.id) rooms,
  (SELECT COUNT(*) FROM tenants t WHERE t.owner_id=o.id) tenants,
  (SELECT COUNT(*) FROM payments p WHERE p.owner_id=o.id) payments,
  (SELECT COUNT(*) FROM notifications_log n WHERE n.owner_id=o.id) notifs
  FROM owners o ORDER BY o.id""")
for o in owners: print("OWNER", o)
names = [o["name"] for o in owners]
for must in ("rei", "Jaka", "Yus"):
    assert must in names, f"real owner {must} missing - abort"
recon = [o for o in owners if o["name"] == "Recon Tester"]
assert len(recon) == 1, "Recon Tester not found exactly once - abort"
r = recon[0]
assert r["kosts"] == r["rooms"] == r["tenants"] == r["payments"] == r["notifs"] == 0, \
    f"Recon Tester not empty: {r} - abort delete"
print("RECON_ID", r["id"], "verified empty; real owners present")
PY

# Install new server.js from the exact GitHub commit, hash-checked
curl -fsSL "https://raw.githubusercontent.com/frizalx-ux/kost-app/$COMMIT/server.js" -o /tmp/server.js.new
echo "$EXPECT_SHA  /tmp/server.js.new" | sha256sum -c -
node --check /tmp/server.js.new
cp /tmp/server.js.new "$KOST_DIR/server.js"
sudo systemctl restart kost
sleep 3
if ! curl -fsS -m 10 https://kost.fx-studio.web.id/health; then
  echo "HEALTH FAILED - rolling back"
  cp "$HOME/kost-backups/server.js.bak-pre-owner-controls-$TS" "$KOST_DIR/server.js"
  sudo systemctl restart kost
  exit 1
fi
echo
grep -c "Nonaktifkan" "$KOST_DIR/server.js"
systemctl is-active kost

# Delete Recon Tester through the new admin UI route (creds from env, on-host)
sudo python3 - <<'PY'
import json, urllib.request, urllib.parse, http.cookiejar, re
env = {}
for line in open("/etc/kost.env"):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1); env[k.strip()] = v.strip().strip('"').strip("'")
cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
def post(path, fields):
    data = urllib.parse.urlencode(fields).encode()
    req = urllib.request.Request("https://kost.fx-studio.web.id" + path, data=data,
                                 headers={"User-Agent": "Mozilla/5.0"})
    with opener.open(req, timeout=30) as r:
        return r.status, r.read().decode("utf-8", "replace")
status, _ = post("/login", {"whatsapp": env["ADMIN_WHATSAPP"], "password": env["ADMIN_PASSWORD"]})
with opener.open("https://kost.fx-studio.web.id/admin", timeout=30) as r:
    admin_html = r.read().decode("utf-8", "replace")
assert "Nonaktifkan" in admin_html, "admin UI missing Nonaktifkan after deploy"
assert "Recon Tester" in admin_html, "Recon Tester not in admin UI"
m = re.search(r"Recon Tester.*?/admin/owners/delete.*?name=\"owner_id\" value=\"(\d+)\"",
              admin_html, re.S)
assert m, "delete form for Recon Tester not found (not empty?)"
owner_id = m.group(1)
status, body = post("/admin/owners/delete", {"owner_id": owner_id, "confirm": "1"})
assert "telah dihapus permanen" in body, body[:500]
assert "Recon Tester" not in body, "Recon Tester still listed after delete"
for must in ("rei", "Jaka", "Yus"):
    assert must in body, f"{must} missing after delete"
print(f"Recon Tester (id {owner_id}) deleted via admin UI; rei/Jaka/Yus preserved")
PY
curl -fsS -m 10 https://kost.fx-studio.web.id/health; echo
echo "DEPLOY_OK v3.4.0"
REMOTE
rm -f /tmp/kost-access.json /tmp/kost-key.pem /tmp/kost-key.pem-cert.pub
