#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=_common.sh
source "$(dirname "$0")/_common.sh"
ci::start test-demo

# Same root derivation as test-e2e.sh: no `git rev-parse`, because the playwright container's workspace is owned by another uid.
REPO_ROOT="$(cd -- "$(dirname -- "$0")/../.." && pwd)"
# Appears only in apps/web/src/demo (the demo server's unhandled-call log), so finding it in a production bundle means the fake API shipped.
MARKER='[demo] no handler for'
# Must match baseURL in e2e/playwright.demo.config.ts.
PORT=4179
# Must match the --base in .github/workflows/docs.yml, so a base-path break (asset URLs, lazily loaded chunks) fails here instead of after deploy.
BASE=/binance-trading-bot/demo/

OUT="$(mktemp -d)"
PREVIEW_PID=""
cleanup() {
  local status=$?
  trap - EXIT
  # Negative pid kills the whole group: `bun x` forks a node child that outlives a plain kill of its parent and keeps the port bound.
  if [[ -n "$PREVIEW_PID" ]]; then kill -- "-$PREVIEW_PID" 2>/dev/null || true; fi
  rm -rf "$OUT"
  exit "$status"
}
trap cleanup EXIT

cd "$REPO_ROOT/apps/web"

# 1. The default build must not contain the fake API. Without the positive control in step 2 an absent marker proves nothing, since a renamed log line would pass forever.
bun x vite build --outDir "$OUT/prod" --emptyOutDir >/dev/null
if grep -rqF -- "$MARKER" "$OUT/prod"; then
  echo "test-demo: the production bundle contains the demo backend ('$MARKER'):" >&2
  grep -rlF -- "$MARKER" "$OUT/prod" >&2
  exit 1
fi

# 2. The demo build must contain it.
bun run build:demo --base "$BASE" --outDir "$OUT/demo" --emptyOutDir >/dev/null
if ! grep -rqF -- "$MARKER" "$OUT/demo"; then
  echo "test-demo: the demo bundle lacks the marker '$MARKER'; the production check above proves nothing" >&2
  exit 1
fi

# 3. Serve the demo build and walk it in a browser.
# Job control gives the preview its own process group so cleanup can kill it and its children together.
# A server already on the port would answer the readiness probe before this preview fails to bind, so the walk would test the wrong build.
if curl -s -o /dev/null "http://127.0.0.1:$PORT/"; then
  echo "test-demo: port $PORT is already in use" >&2
  exit 1
fi
set -m
bun x vite preview --base "$BASE" --outDir "$OUT/demo" --host 127.0.0.1 --port "$PORT" --strictPort >"$OUT/preview.log" 2>&1 &
PREVIEW_PID=$!
set +m
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT$BASE" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$PREVIEW_PID" 2>/dev/null; then
    cat "$OUT/preview.log" >&2
    echo "test-demo: vite preview exited before it was ready" >&2
    exit 1
  fi
  sleep 1
done
# A stale server already bound to the port would answer curl while our preview died, so the walk would test the wrong build.
kill -0 "$PREVIEW_PID" 2>/dev/null || { cat "$OUT/preview.log" >&2; echo "test-demo: vite preview is not running" >&2; exit 1; }
curl -fsS "http://127.0.0.1:$PORT$BASE" >/dev/null || { cat "$OUT/preview.log" >&2; echo "test-demo: vite preview never became ready" >&2; exit 1; }

cd "$REPO_ROOT/e2e"
bun x playwright test -c playwright.demo.config.ts
