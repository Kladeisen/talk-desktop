#!/usr/bin/env bash
# Strict-todo runner for tools/live-updates-test.mjs (voice live updates, plan t_dbf4d131).
# Fails when any test fails AND when a `# TODO` test passes: a todo that passes must be promoted
# to a normal test. Output is the TAP stream without timings, so repeated runs are identical.
# Usage: bash tools/live-updates-test.sh          (TALK_TEST_PLUGIN=<plugin.js> to test another copy)
set -u
if [ -n "${TALK_TEST_PLUGIN:-}" ]; then
  TALK_TEST_PLUGIN="$(cd "$(dirname "$TALK_TEST_PLUGIN")" && pwd)/$(basename "$TALK_TEST_PLUGIN")"
  export TALK_TEST_PLUGIN
fi
cd "$(dirname "$0")/.." || exit 2

out="$(node --test --test-reporter=tap tools/live-updates-test.mjs 2>&1)"
rc=$?
printf '%s\n' "$out" | grep -v -E '^[[:space:]]*(duration_ms:|# duration_ms)'

status=0
if [ "$rc" -ne 0 ]; then
  echo "live-updates: FAIL (node --test exited $rc)" >&2
  status=1
fi
promoted="$(printf '%s\n' "$out" | grep -E '^ok .*# TODO' || true)"
if [ -n "$promoted" ]; then
  echo "live-updates: FAIL, todo tests now pass; promote them (drop the todo option):" >&2
  printf '%s\n' "$promoted" >&2
  status=1
fi
if [ "$status" -eq 0 ]; then
  todo="$(printf '%s\n' "$out" | grep -c -E '^not ok .*# TODO' || true)"
  pass="$(printf '%s\n' "$out" | grep -c -E '^ok ' || true)"
  echo "live-updates: OK ($pass pass, $todo todo)"
fi
exit "$status"
