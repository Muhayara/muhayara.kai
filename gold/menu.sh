#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"
umask 077
PYTHON_BIN="$ROOT_DIR/.venv/bin/python"
if [[ ! -x "$PYTHON_BIN" ]]; then
  PYTHON_BIN="$(command -v python3)"
fi

# The first source is the primary monitor. All sources run independently.
SOURCES=(threads/threads_grabber.py bluesky/bluesky_grabber.py)
PIDS=()
cleanup() {
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  if (( ${#PIDS[@]} )); then wait "${PIDS[@]}" 2>/dev/null || true; fi
  PIDS=()
}
trap cleanup EXIT
trap 'exit 130' INT TERM

monitor() {
  for script in "$@"; do
    "$PYTHON_BIN" -u "$script" &
    PIDS+=($!)
  done
  echo "Tekan Ctrl+C untuk berhenti."
  wait "${PIDS[@]}" || true
  PIDS=()
}

while true; do
  echo "Gold • WhatsApp"
  echo " [1] Semua sumber (Threads dan Bluesky)"
  echo " [2] Threads saja"
  echo " [3] Bluesky saja"
  echo " [6] Cek grup dan pratinjau lokal"
  echo " [7] Login Threads"
  echo " [8] Keluar"
  read -r -p "Pilih opsi: " opt || exit 0
  case "$opt" in
    1) monitor "${SOURCES[@]}" ;;
    2|4) monitor "${SOURCES[0]}" ;;
    3) monitor "${SOURCES[1]}" ;;
    6) "$PYTHON_BIN" -u whatsapp_notifier.py || true ;;
    7) "$PYTHON_BIN" -u threads/login_threads.py || true ;;
    8) exit 0 ;;
    *) echo "Pilihan tidak valid." ;;
  esac
done
