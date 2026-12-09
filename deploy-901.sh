#!/usr/bin/env bash
# Deploy meeting-app: Nginx (HTTPS, port 901) -> Node (port 4000).
# Ubuntu/Debian. Run as a normal user with sudo:  bash deploy-901.sh <server-ip>
set -euo pipefail

IP="${1:?Usage: bash deploy-901.sh <server-ip>}"
DOMAIN="${DOMAIN:-$IP.sslip.io}"
APP_PORT=4000
PUBLIC_PORT=901
APP_DIR="$HOME/meeting-app"
REPO="https://github.com/tunganh180700/meeting-app.git"
SITE=/etc/nginx/sites-available/meeting-app

echo "==> Install packages"
sudo apt-get update
sudo apt-get install -y curl git nginx certbot python3-certbot-nginx
if ! command -v node >/dev/null; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
command -v pm2 >/dev/null || sudo npm install -g pm2

echo "==> Get the code"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only
else
  git clone "$REPO" "$APP_DIR"
fi
cd "$APP_DIR"
npm install --omit=dev

echo "==> Start the app on port $APP_PORT"
if pm2 describe meeting-app >/dev/null 2>&1; then
  PORT=$APP_PORT pm2 restart meeting-app --update-env
else
  PORT=$APP_PORT pm2 start server.js --name meeting-app
fi
pm2 save
sudo env PATH="$PATH" "$(command -v pm2)" startup systemd -u "$USER" --hp "$HOME"

echo "==> Get the HTTPS certificate"
sudo systemctl enable --now nginx
if command -v ufw >/dev/null; then
  sudo ufw allow 80/tcp
  sudo ufw allow $PUBLIC_PORT/tcp
fi
sudo certbot certonly --nginx -d "$DOMAIN" --keep-until-expiring \
  --deploy-hook "systemctl reload nginx"

echo "==> Configure Nginx on port $PUBLIC_PORT"
sudo tee "$SITE" >/dev/null <<EOF
server {
    listen $PUBLIC_PORT ssl;
    server_name $DOMAIN;

    ssl_certificate     /etc/letsencrypt/live/$DOMAIN/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$DOMAIN/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:$APP_PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600s;
    }
}
EOF
sudo ln -sf "$SITE" /etc/nginx/sites-enabled/meeting-app
sudo nginx -t
sudo systemctl reload nginx

echo "==> Done: https://$DOMAIN:$PUBLIC_PORT"
