#!/bin/bash
set -euo pipefail
# Run on Kost host (gdrive-s3-lightsail) after uploading server.js to ~/server.js.new
# Parent: via AWS CloudShell SSH. Backup, syntax check, install, restart, health.
cd /home/ubuntu/kost
cp server.js "server.js.bak-pre-p1-$(date +%Y%m%d%H%M%S)"
node --check ~/server.js.new
cp ~/server.js.new server.js
sudo systemctl restart kost
sleep 2
curl -fsS http://127.0.0.1:3000/health || curl -fsS https://kost.fx-studio.web.id/health
echo; echo "DEPLOY_P1_OK"
