#!/bin/sh
# Ultra-fast PreToolUse gate (<25ms vs ~209ms Node cold start).
# Only invokes Node for exact JSON parsing & allowlist checks when a locked marker matches.

set -u

resolve_data_dir() {
  if [ -n "${SESSION_HANDOFF_DATA_DIR:-}" ]; then
    case "$SESSION_HANDOFF_DATA_DIR" in
      *'$'*) ;;
      *) printf '%s' "$SESSION_HANDOFF_DATA_DIR"; return 0 ;;
    esac
  fi
  if [ -n "${PLUGIN_DATA:-}" ]; then
    case "$PLUGIN_DATA" in
      *'$'*) ;;
      *) printf '%s' "$PLUGIN_DATA"; return 0 ;;
    esac
  fi
  printf '%s' "${HOME}/.gemini/antigravity/plugin_data/session-handoff"
}

DATA_DIR=$(resolve_data_dir)
LOCKED_DIR="$DATA_DIR/locked"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

# Fast exit if marker dir already exists and is empty
if [ -d "$LOCKED_DIR" ]; then
  has_marker=""
  for f in "$LOCKED_DIR"/*; do
    if [ -f "$f" ]; then
      has_marker="1"
      break
    fi
  done
  if [ -z "$has_marker" ]; then
    cat >/dev/null
    printf '{}'
    exit 0
  fi
elif [ ! -f "$DATA_DIR/config.json" ]; then
  cat >/dev/null
  printf '{}'
  exit 0
fi

TMP_IN=$(mktemp "${TMPDIR:-/tmp}/sh-pretool.XXXXXX") || {
  cat >/dev/null
  printf '{}'
  exit 0
}
trap 'rm -f "$TMP_IN"' EXIT HUP INT TERM
cat > "$TMP_IN"

# Fallback to Node when locked dir has not been materialized yet
if [ ! -d "$LOCKED_DIR" ]; then
  node --no-warnings "$SCRIPT_DIR/handoff-pretool-hook.mjs" < "$TMP_IN"
  exit $?
fi

# Match ANY conversationId field in payload against locked markers (immune to key ordering)
CIDS=$(grep -oE '"conversationId"[[:space:]]*:[[:space:]]*"[^"]*"' "$TMP_IN" 2>/dev/null \
  | sed -E 's/.*"conversationId"[[:space:]]*:[[:space:]]*"([^"]*)"/\1/; s/[^a-zA-Z0-9._-]+/_/g' \
  | cut -c1-80)

for cid in $CIDS; do
  if [ -n "$cid" ] && [ -f "$LOCKED_DIR/$cid" ]; then
    node --no-warnings "$SCRIPT_DIR/handoff-pretool-hook.mjs" < "$TMP_IN"
    exit $?
  fi
done

printf '{}'
exit 0
