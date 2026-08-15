#!/usr/bin/env bash
#
# dsh-tavily-firecrawl installer (combined bundle: Tavily search + Firecrawl fetch)
# Installs into a DSH profile without needing pnpm or the dsh CLI.
#
# Usage:
#   ./install.sh [--profile <name>] [--enable-fetch-default]
#
#   --profile <name>        target profile (default: web)
#   --enable-fetch-default  also make the standard-web preset (web_fetch on)
#                           the default for new sessions
#
# Requirements: bash, node (dsh runs on node anyway). Idempotent: re-running is safe.
set -euo pipefail

DIST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="web"
APPLY_DEFAULT_PRESET=0

usage() {
  sed -n '3,11p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:?--profile needs a value}"; shift 2 ;;
    --profile=*) PROFILE="${1#--profile=}"; shift ;;
    --enable-fetch-default) APPLY_DEFAULT_PRESET=1; shift ;;
    -h|--help) usage ;;
    *) echo "install.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done

PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
BEGIN_MARKER="# --- dsh-tavily-firecrawl: begin ---"
END_MARKER="# --- dsh-tavily-firecrawl: end ---"

echo "==> Installing dsh-tavily-firecrawl"
echo "    DSH_HOME : $DSH_HOME"
echo "    profile  : $PROFILE ($PROFILE_DIR)"

# 1. the bundle package into vendor/ ------------------------------------------
mkdir -p "$PROFILE_DIR/vendor/dsh-tavily-firecrawl" "$PROFILE_DIR/node_modules"
cp -R "$DIST_DIR/lib" "$PROFILE_DIR/vendor/dsh-tavily-firecrawl/"
cp "$DIST_DIR/package.json" "$DIST_DIR/cordis.patch.yml" "$PROFILE_DIR/vendor/dsh-tavily-firecrawl/"
echo "==> bundle package copied to $PROFILE_DIR/vendor/dsh-tavily-firecrawl"

# 2. node_modules symlink (the loader resolves the bare package name) ----------
ln -sfn ../vendor/dsh-tavily-firecrawl "$PROFILE_DIR/node_modules/dsh-tavily-firecrawl"
echo "==> node_modules symlink created"

# 3. profile manifest: create if missing, always record the link: dep ----------
if [ ! -f "$PROFILE_DIR/package.json" ]; then
  cat > "$PROFILE_DIR/package.json" <<EOF
{
  "name": "dsh-profile-$PROFILE",
  "private": true,
  "dependencies": {},
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"]
    }
  }
}
EOF
  echo "==> created profile manifest $PROFILE_DIR/package.json"
fi
node - "$PROFILE_DIR/package.json" <<'NODE'
const fs = require('fs')
const [path] = process.argv.slice(2)
const pkg = JSON.parse(fs.readFileSync(path, 'utf8'))
pkg.dependencies = {
  ...(pkg.dependencies ?? {}),
  'dsh-tavily-firecrawl': 'link:./vendor/dsh-tavily-firecrawl',
}
fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n')
NODE
echo "==> dependency recorded in profile manifest"

# 4. wiring patch into cordis.patch.yml (idempotent) ---------------------------
PATCH_FILE="$PROFILE_DIR/cordis.patch.yml"
if grep -q "web-tavily-firecrawl" "$PATCH_FILE" 2>/dev/null; then
  echo "==> wiring patch already present in $PATCH_FILE, skipping"
else
  BLOCK="$(cat "$DIST_DIR/cordis.patch.yml")"
  if [ "$APPLY_DEFAULT_PRESET" = 1 ]; then
    BLOCK="$BLOCK
$(cat "$DIST_DIR/enable-web-fetch-default.patch.yml")"
  fi
  if [ ! -f "$PATCH_FILE" ]; then
    printf '%s\n%s\n%s\n' "$BEGIN_MARKER" "$BLOCK" "$END_MARKER" > "$PATCH_FILE"
  else
    TRIMMED="$(tr -d '[:space:]' < "$PATCH_FILE")"
    if [ "$TRIMMED" = "[]" ] || [ -z "$TRIMMED" ]; then
      printf '%s\n%s\n%s\n' "$BEGIN_MARKER" "$BLOCK" "$END_MARKER" > "$PATCH_FILE"
    else
      printf '\n%s\n%s\n%s\n' "$BEGIN_MARKER" "$BLOCK" "$END_MARKER" >> "$PATCH_FILE"
    fi
  fi
  echo "==> wiring patch merged into $PATCH_FILE"
fi

# 5. preset with web_fetch enabled ---------------------------------------------
mkdir -p "$DSH_HOME/.agent-presets"
if [ -d "$DSH_HOME/.agent-presets/standard-web" ]; then
  echo "==> preset standard-web already exists, keeping it"
else
  cp -R "$DIST_DIR/presets/standard-web" "$DSH_HOME/.agent-presets/"
  echo "==> preset standard-web copied to $DSH_HOME/.agent-presets"
fi

# 6. keys file ----------------------------------------------------------------
if [ ! -f "$DSH_HOME/.env" ]; then
  cat > "$DSH_HOME/.env" <<'EOF'
# dsh-tavily-firecrawl: uncomment and fill in your keys, then restart dsh.
#TAVILY_API_KEY=tvly-xxxx
#FIRECRAWL_API_KEY=fc-xxxx
EOF
  chmod 600 "$DSH_HOME/.env"
  echo "==> created $DSH_HOME/.env (add your keys there)"
else
  echo "==> $DSH_HOME/.env exists — add TAVILY_API_KEY / FIRECRAWL_API_KEY if missing"
fi

cat <<EOF

==> Done. Next steps:
  1. Add your API keys: TAVILY_API_KEY and FIRECRAWL_API_KEY in $DSH_HOME/.env
     (or export them in your launch environment).
  2. Restart dsh (your usual dsh web command).
  3. web_search now uses Tavily. web_fetch (Firecrawl) is available in sessions
     that run a preset with fetch: true — pick "standard-web" in Settings, or
     re-run with --enable-fetch-default to make it the default for new sessions.
EOF
