#!/usr/bin/env bash
# Topology stress harness: the single entry point (see tools/topology/README.md).
#   1. node leg:   node --test tools/topology-harness.mjs   (renderer side: matrix + regression cases)
#   2. pytest leg: tests/test_topology_*.py                 (real broker: contract check against the
#                  fake's STATUS table, broker rows, cross-process cases with the real hosted pump)
# Exits non-zero on any failure in either leg, and on any todo / xfail that PASSES (strict): a fixed
# bug must be promoted to a plain test, so its fix stays guarded. Prints one summary line per leg.
# TOPOLOGY_SUMMARY=<file> also writes every test name with its status (for run-to-run diffs).
# TALK_TEST_PLUGIN=<plugin.js> runs the harness against another copy (e.g. an installed one).
# TOPOLOGY_LEGS='node pytest' (default) selects legs. The pytest leg runs
#   PYTHONDONTWRITEBYTECODE=1 "${UVX:-uvx}" --offline --python 3.12 --with fastapi --with httpx --with pillow pytest
# or, when set, TOPOLOGY_PYTEST instead (e.g. TOPOLOGY_PYTEST='python -m pytest' on CI without uvx).
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2

legs="${TOPOLOGY_LEGS:-node pytest}"
tap="$(mktemp "${TMPDIR:-/tmp}/topology-harness.XXXXXX")"
pylog="$(mktemp "${TMPDIR:-/tmp}/topology-pytest.XXXXXX")"
trap 'rm -f "$tap" "$pylog"' EXIT
rc=0
summary=""

# ── Leg 1: node (renderer side) ─────────────────────────────────────────
if [[ " $legs " == *" node "* ]]; then
  node --test --test-reporter=tap tools/topology-harness.mjs >"$tap" 2>&1
  status=$?

  # Top-level test results only (subtests are indented). Strip the "# Subtest" noise and durations.
  results="$(grep -E '^(not )?ok [0-9]+ - ' "$tap" | sed -E 's/^(not ok|ok) [0-9]+ - /\1\t/')"
  cell=$'^(ok|not ok)\t(local|hosted-here|remote-viewer|multi-profile)/'
  case=$'^(ok|not ok)\tcase/'
  cells_pass=$(printf '%s\n' "$results" | grep -E "$cell" | grep -vE '# (SKIP|TODO)' | grep -cE '^ok' || true)
  cells_na=$(printf '%s\n' "$results" | grep -E "$cell" | grep -cE '# SKIP' || true)
  cells_todo=$(printf '%s\n' "$results" | grep -E "$cell" | grep -cE '# TODO' || true)
  cases_pass=$(printf '%s\n' "$results" | grep -E "$case" | grep -vE '# (SKIP|TODO)' | grep -cE '^ok' || true)
  cases_todo=$(printf '%s\n' "$results" | grep -E "$case" | grep -cE '# TODO' || true)
  failed=$(printf '%s\n' "$results" | grep -E '^not ok' | grep -vcE '# TODO' || true)
  todo_passed=$(printf '%s\n' "$results" | grep -E '^ok' | grep -E '# TODO' || true)
  total=$(printf '%s\n' "$results" | grep -cE '^(ok|not ok)' || true)

  echo "topology harness: cells pass $cells_pass, N/A $cells_na, todo $cells_todo; cases pass $cases_pass, todo $cases_todo; failed $failed; tests $total"
  summary="$(printf '%s\n' "$results" | sed -E 's/ # (TODO|SKIP) .*/ # \1/')"

  if [ "$failed" != "0" ] || [ "$status" != "0" ]; then
    echo "FAILED tests (node leg):"
    printf '%s\n' "$results" | grep -E '^not ok' | grep -vE '# TODO' | sed 's/^/  /'
    [ "$total" = "0" ] && sed -n '1,40p' "$tap"
    rc=1
  fi
  if [ -n "$todo_passed" ]; then
    echo "STRICT TODO: these todo tests now PASS; promote them (remove the todo / KNOWN entry):"
    printf '%s\n' "$todo_passed" | sed -E 's/ # TODO .*//; s/^/  /'
    rc=1
  fi
fi

# ── Leg 2: pytest (real broker) ─────────────────────────────────────────
if [[ " $legs " == *" pytest "* ]]; then
  if [ -n "${TOPOLOGY_PYTEST:-}" ]; then
    read -r -a runner <<<"$TOPOLOGY_PYTEST"
  else
    uvx="${UVX:-uvx}"
    # Hermes ships uvx in its own bin when it is not on PATH.
    if [ -z "${UVX:-}" ] && ! command -v uvx >/dev/null 2>&1 && [ -x "${HOME:-}/.hermes/bin/uvx" ]; then uvx="$HOME/.hermes/bin/uvx"; fi
    runner=("$uvx" --offline --python 3.12 --with fastapi --with httpx --with pillow pytest)
  fi
  shopt -s nullglob
  files=(tests/test_topology_*.py)
  shopt -u nullglob
  if [ "${#files[@]}" = "0" ]; then
    echo "topology broker leg (pytest): no tests/test_topology_*.py found"
    rc=1
  else
    PYTHONDONTWRITEBYTECODE=1 "${runner[@]}" -q -p no:cacheprovider -rA -W ignore::DeprecationWarning "${files[@]}" >"$pylog" 2>&1
    pystatus=$?
    last="$(grep -E '^=*\s*[0-9]+ (passed|failed|skipped|xfailed|xpassed|errors?)' "$pylog" | tail -1)"
    n() { printf '%s\n' "$last" | grep -oE "[0-9]+ $1" | grep -oE '^[0-9]+' || echo 0; }
    py_pass=$(n 'passed'); py_skip=$(n 'skipped'); py_xfail=$(n 'xfailed'); py_xpass=$(n 'xpassed')
    py_failed=$(( $(n 'failed') + $(n 'errors?') ))
    py_total=$(( py_pass + py_skip + py_xfail + py_xpass + py_failed ))
    echo "topology broker leg (pytest): pass $py_pass, N/A $py_skip, xfail $py_xfail; failed $py_failed; tests $py_total"
    # Per-test status lines without reasons or timings, sorted (pytest's order is already stable).
    pyresults="$(grep -E '^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS) ' "$pylog" | sed -E 's/^(SKIPPED) \[[0-9]+\] /\1 /; s/^(\S+) (\S+).*/\1 \2/' | sort)"
    summary="$summary"$'\n'"$pyresults"
    if [ "$pystatus" != "0" ] || [ "$py_failed" != "0" ] || [ "$py_xpass" != "0" ] || [ "$py_total" = "0" ]; then
      echo "FAILED tests (pytest leg; a strict xfail that passes shows as FAILED ... [XPASS(strict)]):"
      grep -E '^(FAILED|ERROR|XPASS) ' "$pylog" | sed 's/^/  /'
      [ "$py_total" = "0" ] && sed -n '1,40p' "$pylog"
      rc=1
    fi
  fi
fi

if [ -n "${TOPOLOGY_SUMMARY:-}" ]; then
  printf '%s\n' "$summary" >"$TOPOLOGY_SUMMARY"
fi
exit $rc
