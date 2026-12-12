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
  git -C /opt/supreme-erp reset --hard origin/master
else
  git clone https://github.com/ramansuryan/supreme-scs-erp.git /opt/supreme-erp
fi

cd /opt/supreme-erp
if [ ! -f .env ]; then
  SESSION_SECRET="$(openssl rand -hex 32)"
  read -r -s -p "Enter a strong ADMIN_PASSWORD: " ADMIN_PASSWORD
  echo
  if [ -z "$ADMIN_PASSWORD" ]; then
    echo "ADMIN_PASSWORD cannot be empty."
    exit 2
  fi
  printf 'PORT=3000\nSESSION_SECRET=%s\nADMIN_PASSWORD=%s\nDATA_DIR=/data\nCOOKIE_SECURE=true\nAPP_URL=https://supremeerp.tech\nNODE_ENV=production\n' \
    "$SESSION_SECRET" "$ADMIN_PASSWORD" > .env
  chmod 600 .env
fi

docker compose pull caddy
docker compose up -d --build
docker compose ps
