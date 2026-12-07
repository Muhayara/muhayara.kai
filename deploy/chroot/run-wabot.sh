#!/bin/sh
# ==============================================================================
# Ultra-Lightweight POSIX Supervisor untuk Android Rooted Linux Chroot (Tanpa systemd)
# Overhead RAM ~2 MB (menghemat ~80 MB dibanding PM2!)
# ==============================================================================
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_DIR="$(CDPATH= cd -- "${SCRIPT_DIR}/../.." && pwd)"
LOG_DIR="${REPO_DIR}/data/logs"
LOG_FILE="${LOG_DIR}/wabot.log"
MAX_LOG_BYTES=5242880 # 5 MB rotasi otomatis agar penyimpanan HP tidak penuh

mkdir -p "${LOG_DIR}"
cd "${REPO_DIR}"

export NODE_ENV=production
export TZ=Asia/Jakarta
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=256}"

CHILD_PID=""
STOPPING=0

cleanup() {
  STOPPING=1
  echo "[supervisor] Menerima sinyal berhenti, meneruskan SIGTERM ke proses bot..."
  if [ -n "${CHILD_PID}" ] && kill -0 "${CHILD_PID}" 2>/dev/null; then
    kill -TERM "${CHILD_PID}" 2>/dev/null || true
    wait "${CHILD_PID}" 2>/dev/null || true
  fi
  exit 0
}

trap cleanup INT TERM

echo "[supervisor] Memulai Muhayara.Kai 24/7 loop di ${REPO_DIR}..."

while [ "${STOPPING}" -eq 0 ]; do
  if [ -f "${LOG_FILE}" ]; then
    CURRENT_SIZE="$(wc -c < "${LOG_FILE}" | tr -d ' ')"
    if [ "${CURRENT_SIZE}" -ge "${MAX_LOG_BYTES}" ]; then
      mv -f "${LOG_FILE}" "${LOG_FILE}.1"
    fi
  fi

  node --disable-warning=ExperimentalWarning dist/index.js >> "${LOG_FILE}" 2>&1 &
  CHILD_PID=$!
  wait "${CHILD_PID}" || true
  EXIT_CODE=$?

  if [ "${STOPPING}" -eq 1 ]; then
    break
  fi

  echo "[supervisor] Proses bot berhenti (kode ${EXIT_CODE}). Restart dalam 5 detik..." >> "${LOG_FILE}"
  sleep 5
done
