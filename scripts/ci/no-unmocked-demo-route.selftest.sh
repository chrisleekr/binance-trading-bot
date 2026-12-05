#!/usr/bin/env bash
set -uo pipefail

dir="$(cd -- "$(dirname -- "$0")" && pwd)"
gate="$dir/no-unmocked-demo-route.ts"
fixtures="$dir/__fixtures__/unmocked-demo-route"
failed=0

expect_accept() {
  local name="$1" needle="$2" out rc
  out="$(GUARD_ROOT="$fixtures/$name" bun "$gate" 2>&1)"
  rc=$?
  if [ "$rc" -ne 0 ] || ! grep -qF -- "$needle" <<<"$out"; then
    echo "FAIL: $name expected success containing '$needle' (rc=$rc)"
    echo "$out"
    failed=1
  fi
}

expect_reject() {
  local name="$1" needle="$2" out rc
  out="$(GUARD_ROOT="$fixtures/$name" bun "$gate" 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ] || ! grep -qF -- "$needle" <<<"$out"; then
    echo "FAIL: $name expected rejection containing '$needle' (rc=$rc)"
    echo "$out"
    failed=1
  fi
}

# One read handler, one deny-listed ALL route and one trailing-star ALL route answer the reads, and the POST and ALL catch-alls (the read-only rule and the read hold) neither trip the gate nor answer a read; the POST /start call has no route and is accepted because every write is covered by the read-only rule. The pass fixture holds a `demo/helper.ts` whose own call is skipped (the demo reimplements the API) and a `features/demo/api/demo-read.ts` whose read is counted, so a path filter that drops any folder named `demo` changes the count. A read with literal ids (`demo`, `default`) must match the parameter route. The missing fixture adds a trailing-star route on another prefix, so a star that matched everything would answer its orders read and break it.
expect_accept pass 'web API call sites: 6 (5 reads checked, 1 writes covered by the read-only rule); demo routes: 5'
expect_reject missing 'GET /api/accounts/{}/profiles/{}/orders has no demo route'
# A scoped use() middleware is listed as an ALL route over its prefix; it must not answer the orders read under it.
expect_reject middleware 'GET /api/accounts/{}/profiles/{}/orders has no demo route'
expect_reject method 'GET /api/accounts/{}/profiles/{}/logs has no demo route'
expect_reject empty 'the demo app registers zero routes'
expect_reject catchall 'catch-all route'
expect_reject dynamic 'API path is not static'
expect_reject vacuous 'zero web API call sites found'
expect_reject narrowed 'scan did not reach apps/web/src/main.tsx'

if [ "$failed" -ne 0 ]; then
  echo 'no-unmocked-demo-route self-test: FAILED'
  exit 1
fi
echo 'no-unmocked-demo-route self-test: OK'
