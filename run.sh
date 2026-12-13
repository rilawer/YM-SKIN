#!/usr/bin/env bash
set -Eeuo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/ym-skin"
mkdir -p "$STATE_DIR"
LOG_FILE="$STATE_DIR/launcher.log"
exec > >(tee -a "$LOG_FILE") 2>&1

notify_user() {
  local title="$1" message="$2"
  if command -v notify-send >/dev/null 2>&1; then
    notify-send --app-name="YM Skin 4.9.2" "$title" "$message" || true
  fi
}

fail() {
  echo "[YM Skin 4.9.2] ERROR: $*" >&2
  notify_user "Не удалось запустить YM Skin 4.9.2" "$* Подробности: $LOG_FILE"
  exit 1
}

# Load the user's NVM installation for launches from the Mint application menu.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [[ -s "$NVM_DIR/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh"
  if nvm ls 22 2>/dev/null | grep -qE 'v22\.'; then
    nvm use 22 >/dev/null
  fi
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  fail "Node.js 22+ и npm не найдены. Установи Node.js и повтори запуск."
fi
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 22 )); then
  fail "Нужен Node.js 22 или новее. Сейчас установлена версия $(node -v)."
fi

echo "[$(date -Is)] Starting YM Skin 4.9.2 with Node $(node -v)"

# Repair interrupted or incomplete Electron installs instead of trusting node_modules alone.
if [[ ! -x node_modules/.bin/electron ]]; then
  echo "[YM Skin 4.9.2] Electron не найден или установлен не полностью — восстанавливаю зависимости..."
  npm install --no-audit --no-fund || fail "Не удалось установить зависимости. Проверь интернет и журнал запуска."
fi

[[ -x node_modules/.bin/electron ]] || fail "Electron не установился. Удали node_modules и запусти приложение снова."

set +e
npm start
STATUS=$?
set -e
if (( STATUS != 0 )); then
  fail "Приложение завершилось с кодом $STATUS."
fi
