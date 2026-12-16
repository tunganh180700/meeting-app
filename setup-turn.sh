#!/usr/bin/env bash
# Install a TURN relay (coturn) for meeting-app. Ubuntu/Debian.
# Usage (as the user that runs the app): bash setup-turn.sh <public-ip>
# Also open on the router / cloud firewall: 3478 TCP+UDP and 49160-49360 UDP.
set -euo pipefail

PUBLIC_IP="${1:?Usage: bash setup-turn.sh <public-ip>}"
PRIVATE_IP="$(ip -4 route get 1.1.1.1 | grep -oP 'src \K\S+')"
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
SECRET="$(openssl rand -hex 32)"

sudo apt-get update
sudo apt-get install -y coturn
if [ -f /etc/turnserver.conf ]; then
  sudo cp /etc/turnserver.conf "/etc/turnserver.conf.bak.$(date +%s)"
fi

# Behind NAT, coturn needs to know both addresses.
EXTERNAL_IP="$PUBLIC_IP"
[ "$PUBLIC_IP" = "$PRIVATE_IP" ] || EXTERNAL_IP="$PUBLIC_IP/$PRIVATE_IP"

sudo tee /etc/turnserver.conf >/dev/null <<CONF
listening-port=3478
external-ip=$EXTERNAL_IP
min-port=49160
max-port=49360
fingerprint
use-auth-secret
static-auth-secret=$SECRET
realm=$PUBLIC_IP
no-cli
no-multicast-peers
# Don't let the relay be used to reach the internal network.
allowed-peer-ip=$PRIVATE_IP
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
CONF
echo 'TURNSERVER_ENABLED=1' | sudo tee /etc/default/coturn >/dev/null
sudo systemctl enable coturn
sudo systemctl restart coturn

if command -v ufw >/dev/null; then
  sudo ufw allow 3478
  sudo ufw allow 49160:49360/udp
fi

# Read by server.js; contains the secret, so keep it private and out of git.
(umask 077; printf '{ "host": "%s:3478", "secret": "%s" }\n' "$PUBLIC_IP" "$SECRET" > "$APP_DIR/turn.json")
pm2 restart meeting-app

echo "==> TURN ready on $PUBLIC_IP:3478"
