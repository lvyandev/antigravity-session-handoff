#!/bin/sh
# Ultra-fast PreInvocation gate (POSIX sh, skips Node cold start on 4/5 mid-turn calls).
# Runs Node on invocationNum == 0 (full flow) and every 5th mid-turn call (critical tier check).

set -u

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

TMP_IN=$(mktemp "${TMPDIR:-/tmp}/sh-preinv.XXXXXX") || {
  cat >/dev/null
  printf '{}'
  exit 0
}
trap 'rm -f "$TMP_IN"' EXIT HUP INT TERM
cat > "$TMP_IN"

INV_NUM=$(grep -oE '"invocationNum"[[:space:]]*:[[:space:]]*[0-9]+' "$TMP_IN" 2>/dev/null \
  | head -n 1 \
  | grep -oE '[0-9]+$')

case "$INV_NUM" in
  ''|*[!0-9]*)
    node --no-warnings "$SCRIPT_DIR/handoff-hook.mjs" < "$TMP_IN"
    exit $?
    ;;
esac

# Strip leading zeros for POSIX decimal arithmetic (avoid octal interpretation)
INV_DEC=$(printf '%s' "$INV_NUM" | sed 's/^0*//')
[ -z "$INV_DEC" ] && INV_DEC=0

if [ "$INV_DEC" -eq 0 ] || [ $((INV_DEC % 5)) -eq 0 ]; then
  node --no-warnings "$SCRIPT_DIR/handoff-hook.mjs" < "$TMP_IN"
  exit $?
fi

printf '{}'
exit 0
