#!/usr/bin/env bash
# One-time setup of an Oracle Cloud (or any Ubuntu 22/24) VM for Auction Room.
# Run as the default "ubuntu" user:  bash setup.sh <domain>
#   e.g. bash setup.sh r21auction.duckdns.org
# Afterwards the app lives in /opt/auction (server in ./server, built web app in ./web),
# runs as the systemd service "auction", and Caddy serves it on https://<domain>.
set -euo pipefail
DOMAIN="${1:?usage: bash setup.sh <domain>}"

echo "== swap (2 GB) so npm installs never run out of memory on 1 GB machines"
if ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

echo "== packages: Node 22, Caddy"
sudo apt-get update -y
sudo apt-get install -y curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https netfilter-persistent iptables-persistent
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update -y && sudo apt-get install -y caddy
fi

echo "== firewall: Oracle's Ubuntu images block 80/443 in iptables"
for p in 80 443; do
  sudo iptables -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport $p -j ACCEPT
done
sudo netfilter-persistent save

echo "== app folders"
sudo mkdir -p /opt/auction/server /opt/auction/web
sudo chown -R "$USER":"$USER" /opt/auction

echo "== systemd service"
sudo tee /etc/systemd/system/auction.service >/dev/null <<UNIT
[Unit]
Description=Auction Room (API + live sockets + web app)
After=network-online.target
Wants=network-online.target

[Service]
User=$USER
WorkingDirectory=/opt/auction/server
EnvironmentFile=/opt/auction/server/.env
Environment=NODE_OPTIONS=--max-old-space-size=320
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable auction

echo "== Caddy (automatic HTTPS)"
sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
$DOMAIN {
	encode gzip zstd
	reverse_proxy 127.0.0.1:4000
}
CADDY
sudo systemctl reload caddy || sudo systemctl restart caddy

echo "== done. Upload the code (deploy/deploy.sh from your PC), then: sudo systemctl restart auction"
