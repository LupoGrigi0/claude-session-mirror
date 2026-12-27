#!/usr/bin/env bash
# /filters: the page's noise filters, shared between devices, surviving a restart.
set -u
DIR=$(mktemp -d); PORT=29101
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pass=0; fail=0
ok(){ if [ "$1" = "1" ]; then echo "  ok  $2"; pass=$((pass+1)); else echo "FAIL  $2"; fail=$((fail+1)); fi; }
is(){ [ "$1" = "$2" ] && ok 1 "$3" || { ok 0 "$3"; echo "      got: $1"; }; }
echo '{"type":"summary","summary":"seed"}' > "$DIR/s.jsonl"
boot(){ MIRROR_INSTANCE=filt MIRROR_TRANSCRIPT="$DIR/s.jsonl" MIRROR_DATA_DIR="$DIR/data" MIRROR_BIND=127.0.0.1 MIRROR_PORT=$PORT \
        node "$SRC/src/mirror-server.mjs" > "$DIR/log" 2>&1 & SRV=$!
        for _ in $(seq 1 40); do curl -sf "$U/health" >/dev/null 2>&1 && break; sleep 0.25; done; }
U="http://127.0.0.1:$PORT"; trap 'kill $SRV 2>/dev/null; rm -rf "$DIR"' EXIT
post(){ curl -s -o "$DIR/r" -w '%{http_code}' -X POST "$U/filters" -H "Content-Type: ${CT:-application/json}" ${OR:+-H "Origin: $OR"} -d "$1"; }
boot
is "$(curl -s $U/filters)" '{"ok":true,"filters":null}' "nothing saved yet: null, not an empty list"
curl -sN "$U/events" > "$DIR/sse" & CU=$!; sleep 0.7
is "$(post '{"peer":true,"rules":[{"s":"[keepalive]","on":true,"start":true}]}')" 200 "a list is saved"
is "$(curl -s $U/filters)" '{"ok":true,"filters":{"peer":true,"harness":false,"rules":[{"s":"[keepalive]","on":true,"start":true}]}}' "and comes back the same"
sleep 0.4; kill $CU 2>/dev/null
grep '"type":"filters"' "$DIR/sse" | grep -q '"ephemeral":true' && ok 1 "other open devices are told at once" || ok 0 "other open devices are told at once"
is "$(OR=http://evil.example post '{"rules":[]}')" 403 "another site cannot change them"
is "$(CT=text/plain post '{"rules":[]}')" 415 "nor a plain form post"
is "$(post 'garbage')" 400 "garbage is refused"
is "$(post '{"rules":[{"s":""}]}')" 400 "an empty filter is refused"
is "$(curl -s $U/filters | grep -c keepalive)" 1 "and none of those touched the saved list"
kill $SRV; wait $SRV 2>/dev/null; boot
is "$(curl -s $U/filters | grep -c keepalive)" 1 "it survives a restart"
grep -q keepalive "$DIR"/data/filt.jsonl 2>/dev/null && ok 0 "the event log is untouched" || ok 1 "the event log is untouched"
echo "passed=$pass failed=$fail"
exit $((fail > 0))
