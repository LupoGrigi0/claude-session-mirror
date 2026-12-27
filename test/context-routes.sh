#!/usr/bin/env bash
# /context routes on a running mirror: who may ask, and what an unset mirror says.
set -u
DIR=$(mktemp -d); PORT=29121; U="http://127.0.0.1:$PORT"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pass=0; fail=0
ok(){ if [ "$1" = "1" ]; then echo "  ok  $2"; pass=$((pass+1)); else echo "FAIL  $2"; fail=$((fail+1)); fi; }
code(){ curl -s -o /dev/null -w '%{http_code}' "$@"; }
echo '{"type":"user","uuid":"a","timestamp":"2026-12-27T00:00:00Z","message":{"role":"user","content":"hello"}}' > "$DIR/s.jsonl"
boot(){ env "$@" MIRROR_INSTANCE=cr MIRROR_TRANSCRIPT="$DIR/s.jsonl" MIRROR_DATA_DIR="$DIR/$D" MIRROR_BIND=127.0.0.1 MIRROR_PORT=$PORT node "$SRC/src/mirror-server.mjs" >> "$DIR/log" 2>&1 & SRV=$!
        for _ in $(seq 1 40); do curl -sf "$U/health" >/dev/null 2>&1 && break; sleep 0.25; done; }
trap 'kill $SRV 2>/dev/null; rm -rf "$DIR"' EXIT
D=full; boot A=1
ok "$(curl -s $U/context | grep -c '"state":"not-set-up"')" "a mirror that was never told says so"
ok "$(curl -s -X POST -H 'Content-Type: application/json' -d '{"uuids":["a","b"]}' $U/context/lines | grep -c '"a":1,"b":null')" "lines work even without an Observatory"
ok "$([ "$(code -X POST -H 'Origin: http://evil.example' -d '{"uuids":[]}' $U/context/lines)" = 403 ] && echo 1)" "not from another site"
ok "$([ "$(code -X POST -d '{"uuids":[1]}' $U/context/lines)" = 400 ] && echo 1)" "garbage is refused"
echo '{"observatory":"http://example.com:80"}' > "$DIR/full/profile.json"; sleep 11
ok "$(curl -s $U/context | grep -c '"state":"not-set-up"')" "an address outside this machine and the tailnet is not used"
kill $SRV; wait $SRV 2>/dev/null
D=perm; boot MIRROR_MODE=permissions MIRROR_CHANNEL_URL=http://127.0.0.1:29122
ok "$([ "$(code $U/health)" = 200 ] && echo 1)" "(the permissions-only mirror is up, else the next line proves nothing)"
n=0; for r in /context /context/notes /context/pointer /context/midturn; do [ "$(code $U$r)" = 404 ] && n=$((n+1)); done
ok "$([ $n = 4 ] && echo 1)" "a permissions-only mirror tells nothing ($n of 4 closed)"
echo "passed=$pass failed=$fail"; exit $((fail > 0))
