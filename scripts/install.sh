#!/usr/bin/env bash
# Signal Room installer for a fresh Ubuntu 22.04 / 24.04 server
# (tested target: Oracle Cloud Always Free VM).
#
# Usage, on the server, from the cloned folder:
#   bash scripts/install.sh                       # HTTPS at <your-ip>.sslip.io
#   bash scripts/install.sh --domain live.example.com --email you@example.com
#   bash scripts/install.sh --no-https            # skip Caddy (not recommended)
#
# What it does: installs ffmpeg, Node.js, pm2 and Caddy; adds swap on small
# machines; opens ports 80/443 in the server's own firewall; creates .env with
# a random session secret and admin password; starts Signal Room on boot.
# It never sends your data anywhere and can be run again safely.

main() {
  set -euo pipefail
  cd "$(dirname "$0")/.."
  APP_DIR="$(pwd)"
  DOMAIN=""
  EMAIL=""
  HTTPS=1

  while [ $# -gt 0 ]; do
    case "$1" in
      --domain) DOMAIN="${2:-}"; shift 2 ;;
      --email) EMAIL="${2:-}"; shift 2 ;;
      --no-https) HTTPS=0; shift ;;
      *) echo "Unknown option: $1"; exit 1 ;;
    esac
  done

  if [ "$(id -u)" -eq 0 ]; then
    echo "Run this as your normal user (e.g. ubuntu), not root. It uses sudo when needed."
    exit 1
  fi

  step() { echo; echo "› $*"; }

  step "Installing system packages (ffmpeg, Node.js, git)…"
  sudo apt-get update -y
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ffmpeg nodejs npm git curl ca-certificates python3 openssl

  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$NODE_MAJOR" -lt 18 ]; then
    echo "Node.js 18 or newer is required (found $(node -v)). Use Ubuntu 22.04 or newer."
    exit 1
  fi
  echo "  Node.js $(node -v), $(ffmpeg -version | head -n1 | cut -d' ' -f1-3)"

  if ! command -v pm2 >/dev/null 2>&1; then
    step "Installing pm2 (keeps Signal Room running)…"
    sudo npm install -g pm2
  fi
  command -v pm2 >/dev/null 2>&1 || { echo "pm2 didn't install correctly. Run: sudo npm install -g pm2, then this script again."; exit 1; }

  # Small cloud machines (1 GB RAM) need swap for uploads and conversions.
  if [ "$(swapon --show --noheadings | wc -l)" -eq 0 ]; then
    step "Adding 2 GB of swap…"
    sudo fallocate -l 2G /swapfile
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile >/dev/null
    sudo swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  fi

  step "Installing app dependencies…"
  npm install --omit=dev --no-audit --no-fund

  ADMIN_PASSWORD_SHOWN=""
  if [ ! -f .env ]; then
    step "Creating .env with a random session secret and admin password…"
    SECRET="$(openssl rand -hex 32)"
    ADMIN_PASSWORD_SHOWN="$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-16)"
    umask 077
    cat > .env <<EOF
PORT=3000
HOST=127.0.0.1
SESSION_SECRET=$SECRET
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$ADMIN_PASSWORD_SHOWN
EOF
    umask 022
    echo "  Admin password: $ADMIN_PASSWORD_SHOWN  (write it down — you can change it in Settings)"
  else
    echo "  .env already exists — keeping it. Until you change it in Settings, the admin"
    echo "  password is the ADMIN_PASSWORD line in $APP_DIR/.env"
  fi

  # yt-dlp is only needed for relaying YouTube live links (optional feature).
  mkdir -p bin
  curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o bin/yt-dlp.new \
    && chmod +x bin/yt-dlp.new && mv bin/yt-dlp.new bin/yt-dlp || rm -f bin/yt-dlp.new

  step "Starting Signal Room…"
  if pm2 describe signal-room >/dev/null 2>&1; then
    pm2 restart signal-room --update-env
  else
    pm2 start server.js --name signal-room
  fi
  pm2 save
  sudo env PATH="$PATH:/usr/bin" "$(command -v pm2)" startup systemd -u "$USER" --hp "$HOME" >/dev/null
  pm2 save

  if [ "$HTTPS" -eq 1 ]; then
    if [ -z "$DOMAIN" ]; then
      PUBLIC_IP="$(curl -fsS https://checkip.amazonaws.com | tr -d '[:space:]')"
      DOMAIN="$(echo "$PUBLIC_IP" | tr '.' '-').sslip.io"
      echo "  No --domain given; using $DOMAIN (free, points to this server's IP)."
    fi

    step "Opening ports 80 and 443 in the server firewall…"
    for PORT in 80 443; do
      if ! sudo iptables -C INPUT -p tcp --dport "$PORT" -j ACCEPT 2>/dev/null; then
        LINE="$(sudo iptables -L INPUT --line-numbers | awk '/REJECT/{print $1; exit}')"
        if [ -n "$LINE" ]; then
          sudo iptables -I INPUT "$LINE" -p tcp --dport "$PORT" -j ACCEPT
        else
          sudo iptables -A INPUT -p tcp --dport "$PORT" -j ACCEPT
        fi
      fi
    done
    if command -v netfilter-persistent >/dev/null 2>&1; then
      sudo netfilter-persistent save >/dev/null
    fi

    step "Installing Caddy (automatic HTTPS)…"
    if ! command -v caddy >/dev/null 2>&1; then
      sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https gnupg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
      sudo apt-get update -y
      sudo apt-get install -y caddy
    fi
    {
      if [ -n "$EMAIL" ]; then printf '{\n\temail %s\n}\n\n' "$EMAIL"; fi
      printf '%s {\n\treverse_proxy 127.0.0.1:3000\n\trequest_body {\n\t\tmax_size 20GB\n\t}\n}\n' "$DOMAIN"
    } | sudo tee /etc/caddy/Caddyfile >/dev/null
    sudo systemctl reload caddy || sudo systemctl restart caddy
    URL="https://$DOMAIN"
  else
    URL="http://<server-ip>:3000 (only reachable through an SSH tunnel — see the guide)"
  fi

  echo
  echo "✓ Signal Room is installed and starts automatically on boot."
  echo "  Open: $URL"
  echo "  (Also open ports 80 and 443 in your cloud provider's firewall — see the guide.)"
  if [ -n "$ADMIN_PASSWORD_SHOWN" ]; then
    echo
    echo "  Sign in with:  admin  /  $ADMIN_PASSWORD_SHOWN"
    echo "  This password is shown only once. Change it in Settings after signing in."
  fi
  echo "  Update later with: bash $APP_DIR/scripts/update.sh"
}

main "$@"
