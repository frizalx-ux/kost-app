#!/bin/bash
# Run on gdrive-s3-lightsail after uploading new server.js to ~/server.js.new.
# Backup production server.js first, verify hash and markers, restart, health.
set -uo pipefail
cd /home/ubuntu/kost || exit 1
EXPECT_SHA="421936101734e3c67804c71e2ec4f1db8e12ea336e07f8b5d4843115f1ec70cd"
BACKUP="server.js.bak-pre-pendopo-v2-$(date +%Y%m%d%H%M%S)"
cp server.js "$BACKUP" || exit 1
echo "backup: /home/ubuntu/kost/$BACKUP"
rollback(){ echo "ROLLBACK to $BACKUP"; cp "$BACKUP" server.js; sudo systemctl restart kost; sleep 3; curl -fsS https://kost.fx-studio.web.id/health || true; echo; echo DEPLOY_FAILED_ROLLED_BACK; exit 1; }
echo "$EXPECT_SHA  $HOME/server.js.new" | sha256sum -c - || rollback
cp ~/server.js.new /tmp/kost-server-check.mjs && node --check /tmp/kost-server-check.mjs || rollback
grep -q "seedDemoTemplate" ~/server.js.new || rollback
grep -q "Pengingat WhatsApp ditolak selama mode data contoh" ~/server.js.new || rollback
grep -q "pendopo-bento" ~/server.js.new || rollback
grep -q "bulkReview" ~/server.js.new || rollback
grep -q "idempotency_key" ~/server.js.new || rollback
grep -q "bulk-dialog" ~/server.js.new || rollback
grep -q "clamp(32px,2.5vw,40px)" ~/server.js.new || rollback
grep -q "mobile-menu-sheet" ~/server.js.new || rollback
grep -q "body.session main{max-width:none;width:100%;margin:0;padding:32px clamp(32px,2.5vw,40px) 80px}" ~/server.js.new || rollback
grep -q "pendopo-bento{display:grid;grid-template-columns:2fr 1fr 1fr" ~/server.js.new || rollback
cp ~/server.js.new server.js || rollback
sudo systemctl restart kost || rollback
sleep 4
systemctl is-active --quiet kost || rollback
curl -fsS https://kost.fx-studio.web.id/health || rollback; echo
code=$(curl -s -o /tmp/kost-login.html -w '%{http_code}' https://kost.fx-studio.web.id/login); echo "login: $code"; [ "$code" = 200 ] || rollback
grep -q "Plus Jakarta Sans" /tmp/kost-login.html || rollback
code=$(curl -s -o /dev/null -w '%{http_code}' https://kost.fx-studio.web.id/demo/state); echo "demo state unauthenticated: $code"; [ "$code" = 302 ] || rollback
code=$(curl -s -o /tmp/kost-kamar.html -w '%{http_code}' https://kost.fx-studio.web.id/kamar); echo "kamar: $code"; [ "$code" = 200 ] || rollback
if grep -q "Kost Contoh Pendopo" /tmp/kost-kamar.html; then rollback; fi
echo "DEPLOY_PENDOPO_V2_OK backup=$BACKUP"
