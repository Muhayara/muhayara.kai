#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"
umask 077
PYTHON_BIN="$ROOT_DIR/.venv/bin/python"
if [[ ! -x "$PYTHON_BIN" ]]; then
  PYTHON_BIN="$(command -v python3)"
fi

check_gold() {
  local status=0
  "$PYTHON_BIN" -u preflight.py "$@" || status=$?
  if [[ $status == 130 ]]; then exit 130; fi
}

while true; do
  echo "Gold • WhatsApp"
  echo " [1] Semua sumber (Threads dan Bluesky)"
  echo " [2] Threads saja"
  echo " [3] Bluesky saja"
  echo " [6] Periksa kesiapan Gold dan pratinjau lokal"
  echo " [7] Login Threads"
  echo " [8] Keluar"
  read -r -p "Pilih opsi: " opt || exit 0
  case "$opt" in
    1) check_gold threads bluesky ;;
    2|4) check_gold threads ;;
    3) check_gold bluesky ;;
    6) check_gold ;;
    7) "$PYTHON_BIN" -u threads/login_threads.py || true ;;
    8) exit 0 ;;
    *) echo "Pilihan tidak valid." ;;
  esac
done
