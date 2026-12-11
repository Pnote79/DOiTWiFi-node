#!/bin/sh
set -e
cd /app
if [ ! -d node_modules/bcryptjs ]; then
  echo "[INIT] Installing bcryptjs..."
  npm install --omit=dev --no-audit --no-fund
fi
exec node --no-warnings --max-old-space-size=96 src/server.js
