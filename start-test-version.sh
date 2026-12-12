#!/usr/bin/env bash
# Test version for Mac/Linux: ./start-test-version.sh
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Install Node.js LTS from https://nodejs.org first."; exit 1; }
[ -f node_modules/leaflet/package.json ] && [ -f node_modules/archiver/package.json ] || npm install --omit=dev
export DATA_DIR="$PWD/test-data" PORT=3000 SESSION_SECRET=test-only-secret
[ -f "$DATA_DIR/erp.db" ] || node scripts/make-test-data.js
echo "Open http://localhost:3000  —  login admin / admin123"
node src/server.js
