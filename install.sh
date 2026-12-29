#!/usr/bin/env bash
set -eu
target="${1:-$HOME/SillyTavern}"
target="$(cd "$target" && pwd)"
cd "$(dirname "$0")"
if [ "${2:-}" != "--remove" ]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
node install.mjs "$target" "${2:-}"
