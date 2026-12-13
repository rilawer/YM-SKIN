#!/usr/bin/env bash
set -Eeuo pipefail
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [[ -s "$NVM_DIR/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh"
  if nvm ls 22 2>/dev/null | grep -qE 'v22\.'; then nvm use 22 >/dev/null; fi
fi

command -v node >/dev/null 2>&1 || { echo "Node.js 22+ is required"; exit 1; }
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
(( NODE_MAJOR >= 22 )) || { echo "Node.js 22+ is required; found $(node -v)"; exit 1; }
command -v dpkg-deb >/dev/null 2>&1 || { echo "Install dpkg-deb (dpkg-dev) first"; exit 1; }

npm install --no-audit --no-fund
npm run check
npm run dist:deb

echo "DEB build finished. See: $PROJECT_DIR/dist/"
