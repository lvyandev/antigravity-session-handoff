#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
TARGET_BASE="${ANTIGRAVITY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
DEST="$TARGET_BASE/session-handoff"
DATA_DIR="${SESSION_HANDOFF_DATA_DIR:-$HOME/.gemini/antigravity/plugin_data/session-handoff}"

usage() {
  cat <<'EOF'
Usage: ./install.sh [--uninstall]

Options:
  --uninstall   Remove the installed plugin directory (preserves plugin_data).
  -h, --help    Show this help message.

Environment:
  ANTIGRAVITY_PLUGINS_DIR   Override plugin base directory (default: ~/.gemini/config/plugins)
EOF
}

ACTION="install"
for arg in "$@"; do
  case "$arg" in
    --uninstall)
      ACTION="uninstall"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "$ACTION" = "uninstall" ]; then
  if [ -d "$DEST" ]; then
    rm -rf "$DEST"
    echo "Removed plugin directory: $DEST"
  else
    echo "Plugin directory not found (already removed): $DEST"
  fi
  echo "User handoff config & archives are preserved at: $DATA_DIR"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 18) is required but was not found in PATH." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Error: Node.js >= 18 is required (found $(node -v))." >&2
  exit 1
fi

mkdir -p "$TARGET_BASE"
rm -rf "$DEST"
mkdir -p "$DEST"

for item in plugin.json mcp_config.json hooks.json README.md assets lib scripts server skills; do
  if [ ! -e "$REPO_ROOT/$item" ]; then
    echo "Error: missing required plugin file/directory: $REPO_ROOT/$item" >&2
    exit 1
  fi
  cp -a "$REPO_ROOT/$item" "$DEST/"
done

echo "Installed session-handoff into: $DEST"
echo ""
echo "Next step:"
echo "  1. Open Antigravity -> Customizations / Plugins and enable 'Session Handoff'."
echo "  2. If upgrading an existing installation, toggle 'Session Handoff' off and back on once to reload the MCP server."
