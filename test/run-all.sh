#!/usr/bin/env bash
# Run every suite, and LINT the suites themselves.
#
# Written 2026-08-30 after appending a test block below a stray `exit` for the
# FOURTH time. Each time the suite reported success and ran zero of the new
# assertions; each time I noticed by accident. Manual care demonstrably does not
# fix this, so the check is now mechanical.
#
# It also exists because I kept eyeballing `tail -1` of a suite's output to
# decide whether it passed — and files-e2e.sh ends with a server log line, so I
# once nearly reported seven failures as green. Read the verdict, never the last
# line.
set -u
cd "$(dirname "${BASH_SOURCE[0]}")/.."
fail=0

echo "== linting the suites =="
for f in test/*.sh; do
  [[ "$(basename "$f")" == run-all.sh ]] && continue
  bash -n "$f" || { echo "  SYNTAX  $f"; fail=1; continue; }
  # Any assertion after the exit is an assertion that never runs.
  ex=$(grep -n '^exit ' "$f" | head -1 | cut -d: -f1)
  if [[ -n "$ex" ]]; then
    after=$(awk -v n="$ex" 'NR>n && /^ *ok /' "$f" | wc -l)
    if [[ "$after" -gt 0 ]]; then
      echo "  DEAD    $f — $after assertion(s) below the exit on line $ex; they never run"
      fail=1
      continue
    fi
  fi
  echo "  ok      $f"
done

# Tests own 29000-29999; 21xxx/22xxx is where real mirrors and bridges live.
# 2026-12-27: transcript-unreadable.sh used 22092 for its fake channel. That had
# become Hark's real bridge, the fake could not bind, nobody checked, and the test
# typed "probe while unreadable" into a live mind. commands.sh and pending-unknown.sh
# had been "failing" for weeks for the same reason: they were testing other
# people's mirrors. So: never a live-range port, and never a port in use.
if bad=$(grep -nE '\b2[12][0-9]{3}\b' test/*.sh test/*.mjs | grep -v '^test/run-all.sh:'); then
  echo "  LIVE-RANGE PORT in a test (use 29xxx):"; echo "$bad" | sed 's/^/      /'; exit 1
fi
for p in $(grep -ohE '\b29[0-9]{3}\b' test/*.sh test/*.mjs | sort -u); do
  if ss -ltnH "sport = :$p" 2>/dev/null | grep -q .; then
    echo "  PORT $p is in use; a test would talk to whoever owns it. Not running."; exit 1
  fi
done

echo
echo "== running =="
total=0
for f in test/*.mjs; do
  printf '  %-26s ' "$f"
  if out=$(node "$f" 2>&1); then
    n=$(grep -cE '^ *ok ' <<<"$out"); total=$((total+n)); echo "all passed ($n)"
  else
    echo "FAILED"; echo "$out" | grep -E '^FAIL' | sed 's/^/      /'; fail=1
  fi
done
for f in test/*.sh; do
  [[ "$(basename "$f")" == run-all.sh ]] && continue
  printf '  %-26s ' "$f"
  out=$(bash "$f" 2>&1); rc=$?
  # The VERDICT line, never the last line — they are not the same thing.
  v=$(grep -E '^passed=' <<<"$out" | tail -1)
  [[ -z "$v" ]] && { echo "NO VERDICT LINE — suite did not reach its summary"; fail=1; continue; }
  n=$(sed 's/passed=\([0-9]*\).*/\1/' <<<"$v"); total=$((total+n))
  echo "$v"
  [[ "$rc" -eq 0 ]] || { echo "$out" | grep -E '^FAIL' | sed 's/^/      /'; fail=1; }
done

echo
echo "TOTAL ASSERTIONS: $total"
[[ "$fail" -eq 0 ]] && echo "ALL GREEN" || echo "SOMETHING FAILED"
exit $fail
