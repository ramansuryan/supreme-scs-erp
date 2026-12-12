#!/usr/bin/env bash
set -euo pipefail

apt-get update
apt-get install -y ca-certificates curl git openssh-server

if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose v2 is required."
  exit 1
fi

install -d -m 0755 /opt/supreme-erp
if [ -d /opt/supreme-erp/.git ]; then
  git -C /opt/supreme-erp fetch origin
  git -C /opt/supreme-erp reset --hard origin/main
else
  git clone https://github.com/ramansuryan/supreme-scs-erp.git /opt/supreme-erp
fi

cd /opt/supreme-erp
if [ ! -f .env ]; then
  cat > .env <<'EOF'
PORT=3000
SESSION_SECRET=REPLACE_WITH_RANDOM_SECRET
ADMIN_PASSWORD=REPLACE_WITH_STRONG_PASSWORD
DATA_DIR=/data
COOKIE_SECURE=true
APP_URL=https://supremeerp.tech
NODE_ENV=production
EOF
  echo "Created /opt/supreme-erp/.env with placeholders. Update it before continuing."
  exit 2
fi

docker compose pull caddy
docker compose up -d --build
docker compose ps
