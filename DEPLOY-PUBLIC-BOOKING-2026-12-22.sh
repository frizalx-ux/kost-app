#!/bin/bash
set -uo pipefail
cd /home/ubuntu/kost || exit 1
BACKUP="server.js.bak-pre-public-booking-$(date +%Y%m%d%H%M%S)"
cp server.js "$BACKUP" || exit 1
echo "backup: /home/ubuntu/kost/$BACKUP"
rollback(){ echo "ROLLBACK to $BACKUP"; cp "$BACKUP" server.js; sudo systemctl restart kost; sleep 3; curl -fsS https://kost.fx-studio.web.id/health || true; echo; echo DEPLOY_FAILED_ROLLED_BACK; exit 1; }
node --check ~/server.js.new || rollback
grep -q "publicRoomsPage" ~/server.js.new || rollback
grep -q "payment_submissions" ~/server.js.new || rollback
cp ~/server.js.new server.js || rollback
sudo systemctl restart kost || rollback
sleep 4
systemctl is-active --quiet kost || rollback
curl -fsS https://kost.fx-studio.web.id/health || rollback; echo
code=$(curl -s -o /tmp/kost-kamar.html -w '%{http_code}' https://kost.fx-studio.web.id/kamar); echo "/kamar visitor: $code"; [ "$code" = 200 ] || rollback
grep -q "Kamar kos tersedia" /tmp/kost-kamar.html || rollback
code=$(curl -s -o /dev/null -w '%{http_code}' https://kost.fx-studio.web.id/listing); echo "/listing unauthenticated: $code"; [ "$code" = 302 ] || rollback
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST https://kost.fx-studio.web.id/webhooks/payment-gateway -d '{}'); echo "gateway disabled: $code"; [ "$code" = 501 ] || rollback
curl -fsS https://kost.fx-studio.web.id/login >/dev/null || rollback
echo "DEPLOY_PUBLIC_BOOKING_OK backup=$BACKUP"
