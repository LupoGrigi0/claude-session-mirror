#!/usr/bin/env bash
# The mirror's copy of a session is readable by its owner only, even when the
# directory already existed with loose permissions and the shell's umask is open.
set -u
[ "$(uname)" = Linux ] || { echo "passed=0 failed=0"; exit 0; }
DIR=$(mktemp -d); PORT=29111; chmod 755 "$DIR"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pass=0; fail=0
ok(){ if [ "$1" = "1" ]; then echo "  ok  $2"; pass=$((pass+1)); else echo "FAIL  $2"; fail=$((fail+1)); fi; }
umask 002
mkdir -p "$DIR/data"; chmod 775 "$DIR/data"; echo '{}' > "$DIR/data/old-file.json"
echo '{"type":"user","uuid":"a","timestamp":"2026-12-27T00:00:00Z","message":{"role":"user","content":"hello"}}' > "$DIR/s.jsonl"
MIRROR_INSTANCE=own MIRROR_TRANSCRIPT="$DIR/s.jsonl" MIRROR_DATA_DIR="$DIR/data" MIRROR_BIND=127.0.0.1 MIRROR_PORT=$PORT \
  node "$SRC/src/mirror-server.mjs" > "$DIR/log" 2>&1 & SRV=$!; trap 'kill $SRV 2>/dev/null; rm -rf "$DIR"' EXIT
for _ in $(seq 1 40); do curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break; sleep 0.25; done
echo '{"type":"user","uuid":"b","timestamp":"2026-12-27T00:00:01Z","message":{"role":"user","content":"after start"}}' >> "$DIR/s.jsonl"
for _ in $(seq 1 40); do [ -s "$DIR/data/own.jsonl" ] && break; sleep 0.25; done
ok "$([ -s "$DIR/data/own.jsonl" ] && echo 1)" "the log was written (else the rest proves nothing)"
ok "$([ "$(stat -c %a "$DIR/data")" = 700 ] && echo 1)" "an existing 775 directory is closed: $(stat -c %a "$DIR/data")"
n=$(find "$DIR/data" -mindepth 1 -not -name old-file.json -perm /go+rwx | wc -l)
ok "$([ "$n" = 0 ] && echo 1)" "nothing written since is open to group or others ($n)"
# the bridge's folder, and never a home directory
mkdir -p "$DIR/h/.web-bridge"; chmod 755 "$DIR/h"; chmod 775 "$DIR/h/.web-bridge"
bridge(){ HOME="$DIR/h" BRIDGE_TARGET=t BRIDGE_PORT=29113 BRIDGE_CLAUDE=/bin/true "$@" timeout 3 node "$SRC/bin/bridge-linux.mjs" > "$DIR/blog" 2>&1; }
bridge env
ok "$([ "$(stat -c %a "$DIR/h/.web-bridge")" = 700 ] && echo 1)" "the bridge closes its folder: $(stat -c %a "$DIR/h/.web-bridge")"
ok "$([ "$(find "$DIR/h/.web-bridge" -type f | wc -l)" -gt 0 ] && [ "$(find "$DIR/h/.web-bridge" -type f -perm /go+rwx | wc -l)" = 0 ] && echo 1)" "and what it writes there"
bridge env BRIDGE_WORKDIR="$DIR/h"
ok "$([ "$(stat -c %a "$DIR/h")" = 755 ] && echo 1)" "a home directory used as workdir is left alone"
echo "passed=$pass failed=$fail"
exit $((fail > 0))
