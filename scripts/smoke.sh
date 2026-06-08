#!/usr/bin/env bash
# ヘッドレス起動スモーク: レンダラが [kiri] ready へ到達 = 全モジュールが正しく統合。
# 実GPUが無い環境では Xvfb を使う。実機なら単に `npm start` でよい。
set -e
cd "$(dirname "$0")/.."

LOG=/tmp/kiri_smoke.log
if command -v xvfb-run >/dev/null 2>&1; then
  timeout 25 xvfb-run -a -s "-screen 0 1600x1000x24" \
    node_modules/.bin/electron . --enable-logging=stderr 2>"$LOG" || true
else
  timeout 25 node_modules/.bin/electron . --enable-logging=stderr 2>"$LOG" || true
fi

if grep -aq "\[kiri\] ready" "$LOG"; then
  echo "PASS: Kiri booted cleanly (all modules integrated)"
  exit 0
else
  echo "FAIL: boot did not reach [kiri] ready"
  tail -10 "$LOG"
  exit 1
fi
