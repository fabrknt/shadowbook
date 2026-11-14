#!/usr/bin/env bash
# Fresh anvil -> deploy -> demo server -> puppeteer recording -> mp4.
set -euo pipefail
cd "$(dirname "$0")/.."
pkill -f "anvil --disable-code-size-limit" 2>/dev/null || true
pkill -f "demo/server.mjs|node server.mjs" 2>/dev/null || true
if lsof -ti tcp:5173 >/dev/null 2>&1 || lsof -ti tcp:8545 >/dev/null 2>&1; then echo "port 5173 or 8545 busy" >&2; exit 1; fi
sleep 1
anvil --disable-code-size-limit --silent --port 8545 &
ANVIL=$!
sleep 2
forge script script/Demo.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --disable-code-size-limit >/dev/null
node demo/server.mjs &
SERVER=$!
trap 'kill $SERVER $ANVIL 2>/dev/null || true' EXIT
sleep 2
node demo/record.mjs
ffmpeg -y -loglevel error -i demo/shadowbook-demo.webm -c:v libx264 -pix_fmt yuv420p -crf 20 -movflags +faststart demo/shadowbook-demo.mp4
echo "mp4: demo/shadowbook-demo.mp4"
