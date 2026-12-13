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

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Не найден Node.js 22+ и npm. Сначала установи Node.js 22 или новее."
  exit 1
fi
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 22 )); then
  echo "Нужен Node.js 22 или новее. Сейчас: $(node -v)"
  exit 1
fi

echo "Устанавливаю YM Skin 4.9.2..."
npm install --no-audit --no-fund
npm run check

mkdir -p "$HOME/.local/share/applications"
DESKTOP_FILE="$HOME/.local/share/applications/ym-skin.desktop"
cat > "$DESKTOP_FILE" <<DESKTOP
[Desktop Entry]
Version=1.0
Type=Application
Name=YM Skin 4.9.2
Comment=Кастомизация Яндекс Музыки
Exec=/bin/bash "$PROJECT_DIR/run.sh"
TryExec=/bin/bash
Icon=$PROJECT_DIR/assets/icons/256x256.png
Terminal=false
Categories=AudioVideo;Player;
StartupNotify=false
DESKTOP
chmod 644 "$DESKTOP_FILE"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true
fi

echo "Готово. YM Skin 4.9.2 добавлен в меню приложений Linux Mint."
echo "Журнал запуска: ${XDG_STATE_HOME:-$HOME/.local/state}/ym-skin/launcher.log"
