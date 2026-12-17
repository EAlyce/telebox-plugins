#!/usr/bin/env bash
# TeleBox plugins one-click install: download latest plugins into telebox/plugins
set -euo pipefail
TELEBOX_DIR="${1:-${TELEBOX_DIR:-$HOME/telebox}}"
if [ ! -f "$TELEBOX_DIR/package.json" ]; then
  echo "telebox not found at $TELEBOX_DIR; pass its path: install-plugins.sh /path/to/telebox" >&2
  exit 1
fi
mkdir -p "$TELEBOX_DIR/plugins"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
echo "==> Downloading telebox-plugins (main)"
curl -fsSL https://github.com/EAlyce/telebox-plugins/archive/refs/heads/main.tar.gz -o "$TMP/plugins.tar.gz"
tar -xzf "$TMP/plugins.tar.gz" -C "$TMP"
cp "$TMP"/telebox-plugins-main/plugins/*.ts "$TELEBOX_DIR/plugins/"
echo "==> Installed $(ls "$TELEBOX_DIR"/plugins/*.ts | wc -l) plugins into $TELEBOX_DIR/plugins"
echo "    Reload in Telegram with .reload or restart telebox."
