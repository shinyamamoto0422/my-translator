#!/usr/bin/env bash
# Start the caption relay and a Cloudflare quick tunnel, then print (and copy)
# the viewer URL. Share that URL only with teammates: anyone with it can read
# the captions. Stop with Ctrl-C (the URL dies with it).
set -euo pipefail
cd "$(dirname "$0")"

for cmd in bun cloudflared openssl; do
  command -v "$cmd" >/dev/null || { echo "$cmd が見つかりません（brew install $cmd）"; exit 1; }
done

[ -d node_modules ] || bun install --silent

if [ -z "${ANTHROPIC_API_KEY:-}" ] && ! command -v ant >/dev/null; then
  echo "ANTHROPIC_API_KEY が無いので、AI 訳（まとめ直し）は止めて直訳だけを流します。"
  export CAPTION_REFINE=0
fi

RELAY_KEY="$(openssl rand -hex 16)"
export RELAY_KEY
LOG="$(mktemp -t caption-relay)"

bun server.ts &
RELAY_PID=$!
TUNNEL_PID=""
trap 'kill $RELAY_PID $TUNNEL_PID 2>/dev/null; rm -f "$LOG"' EXIT

# trycloudflare sometimes refuses a new quick tunnel for a while; try a few times.
URL=""
for attempt in 1 2 3 4; do
  : >"$LOG"
  cloudflared tunnel --no-autoupdate --url http://127.0.0.1:4318 >"$LOG" 2>&1 &
  TUNNEL_PID=$!
  for _ in $(seq 1 30); do
    URL="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG" | head -1 || true)"
    [ -n "$URL" ] && break
    kill -0 "$TUNNEL_PID" 2>/dev/null || break
    sleep 1
  done
  [ -n "$URL" ] && break
  kill "$TUNNEL_PID" 2>/dev/null || true
  echo "トンネルを作れませんでした（${attempt}回目）。少し待って作り直します…"
  sleep $((attempt * 10))
done
if [ -z "$URL" ]; then
  echo "トンネルの URL が取れませんでした。ログ:"; cat "$LOG"; exit 1
fi

VIEW="$URL/?k=$RELAY_KEY"
printf '%s' "$VIEW" | pbcopy 2>/dev/null || true
echo
echo "仲間に送る字幕のページ（クリップボードにコピーしました）:"
echo "  $VIEW"
echo
echo "自分で見るとき（手元だけ）:"
echo "  http://127.0.0.1:4318/?k=$RELAY_KEY"
echo
echo "アプリで ▶ を押すと、このページに字幕が流れます。止めるときは Ctrl-C。"
wait
