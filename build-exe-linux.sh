#!/usr/bin/env bash
# Сборка Windows-версии (.exe) на Linux. Результат: папка dist/
set -e
cd "$(dirname "$0")"

if ! command -v wine >/dev/null 2>&1 && ! command -v wine64 >/dev/null 2>&1; then
  echo "Wine не найден. Ставлю (нужен пароль sudo)..."
  sudo dpkg --add-architecture i386 || true
  sudo apt update
  sudo apt install -y wine64 wine32 || sudo apt install -y wine64
fi

[ -d node_modules ] || npm install
npm run dist:win

echo
echo "Готово. Файлы лежат в папке dist/:"
ls -1 dist/*.exe 2>/dev/null || true
