#!/usr/bin/env bash
# Kiri を起動する。nvm の node に PATH を通してから electron を実行。
set -e
cd "$(dirname "$0")"

export NVM_DIR="${NVM_DIR:-$HOME/.config/nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 || true

if [ ! -x node_modules/electron/dist/electron ]; then
  echo "依存をインストールします (初回のみ)…"
  npm install
fi

exec node_modules/.bin/electron .
