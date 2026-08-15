#!/usr/bin/env bash
#
# dsh-tavily-firecrawl uninstaller (combined bundle)
# Removes the provider bundle, its wiring patch, and the standard-web preset.
# API keys in $DSH_HOME/.env are left untouched.
#
# Usage:
#   ./uninstall.sh [--profile <name>] [--keep-preset]
set -euo pipefail

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="web"
KEEP_PRESET=0

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:?--profile needs a value}"; shift 2 ;;
    --profile=*) PROFILE="${1#--profile=}"; shift ;;
    --keep-preset) KEEP_PRESET=1; shift ;;
    -h|--help) echo "usage: $0 [--profile <name>] [--keep-preset]"; exit 0 ;;
    *) echo "$0: unknown argument: $1" >&2; exit 2 ;;
  esac
done

PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
BEGIN_MARKER="# --- dsh-tavily-firecrawl: begin ---"
END_MARKER="# --- dsh-tavily-firecrawl: end ---"

echo "==> Uninstalling dsh-tavily-firecrawl from $PROFILE_DIR"

# 1. bundle package + node_modules symlink
rm -rf "$PROFILE_DIR/vendor/dsh-tavily-firecrawl"
rm -f "$PROFILE_DIR/node_modules/dsh-tavily-firecrawl"
echo "==> bundle package and symlink removed"

# 2. manifest dependency
if [ -f "$PROFILE_DIR/package.json" ]; then
  node - "$PROFILE_DIR/package.json" <<'NODE'
const fs = require('fs')
const [path] = process.argv.slice(2)
const pkg = JSON.parse(fs.readFileSync(path, 'utf8'))
delete pkg.dependencies?.['dsh-tavily-firecrawl']
fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n')
NODE
  echo "==> dependency removed from profile manifest"
fi

# 3. wiring patch block (between the install markers)
PATCH_FILE="$PROFILE_DIR/cordis.patch.yml"
if [ -f "$PATCH_FILE" ] && grep -qF "$BEGIN_MARKER" "$PATCH_FILE"; then
  sed -i.bak "/$BEGIN_MARKER/,/$END_MARKER/d" "$PATCH_FILE"
  rm -f "$PATCH_FILE.bak"
  TRIMMED="$(tr -d '[:space:]' < "$PATCH_FILE")"
  if [ -z "$TRIMMED" ]; then printf '[]\n' > "$PATCH_FILE"; fi
  echo "==> wiring patch removed from $PATCH_FILE"
fi

# 4. preset
if [ "$KEEP_PRESET" = 0 ] && [ -d "$DSH_HOME/.agent-presets/standard-web" ]; then
  rm -rf "$DSH_HOME/.agent-presets/standard-web"
  echo "==> preset standard-web removed"
fi

echo
echo "==> Done. Restart dsh to finish. Keys in $DSH_HOME/.env were left untouched."
echo "    If a profile patch set agent-presets.default to standard-web, revert it"
echo "    manually (remove the '- id: agent-presets' entry from cordis.patch.yml)."
