#!/bin/sh
# Supervisor untuk Android rooted dengan Linux chroot.
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_DIR="$(CDPATH= cd -- "${SCRIPT_DIR}/../.." && pwd)"
LOG_DIR="${REPO_DIR}/data/logs"
LOG_FILE="${LOG_DIR}/wabot.log"
MAX_LOG_BYTES=5242880

if ! command -v stdbuf >/dev/null 2>&1; then
  echo "[supervisor] Pasang GNU coreutils di chroot untuk rotasi log langsung." >&2
  exit 1
fi
mkdir -p "${LOG_DIR}"
cd "${REPO_DIR}"
export NODE_ENV=production TZ=Asia/Jakarta
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=256}"

# Satu pembaca FIFO memegang aliran stdout/stderr selama bot hidup.
# head membatasi byte pada setiap file, termasuk untuk baris yang sangat panjang.
write_logs() {
  touch "${LOG_FILE}"
  size=$(wc -c < "${LOG_FILE}")
  while :; do
    if [ "$size" -ge "$MAX_LOG_BYTES" ]; then
      mv -f "${LOG_FILE}" "${LOG_FILE}.1"
      size=0
    fi
    stdbuf -o0 head -c "$((MAX_LOG_BYTES - size))" >> "${LOG_FILE}"
    size=$(wc -c < "${LOG_FILE}")
    [ "$size" -ge "$MAX_LOG_BYTES" ] || break
  done
}

runtime_dir=$(mktemp -d "${TMPDIR:-/tmp}/wabot-supervisor.XXXXXX")
fifo="${runtime_dir}/output"
trap 'rm -f "$fifo"; rmdir "$runtime_dir"' EXIT
mkfifo "$fifo"

child_pid=""
stopping=0
stop() {
  stopping=1
  if [ -n "$child_pid" ]; then
    kill -TERM "$child_pid" 2>/dev/null || true
  fi
}
trap stop INT TERM

echo "[supervisor] Memulai Muhayara.Kai di ${REPO_DIR}..."
while [ "$stopping" -eq 0 ]; do
  write_logs < "$fifo" &
  writer_pid=$!
  node --disable-warning=ExperimentalWarning dist/index.js > "$fifo" 2>&1 &
  child_pid=$!
  [ "$stopping" -eq 0 ] || stop
  exit_code=0
  wait "$child_pid" || exit_code=$?
  if [ "$stopping" -eq 1 ]; then
    wait "$child_pid" 2>/dev/null || true
  fi
  child_pid=""
  wait "$writer_pid"
  [ "$stopping" -eq 0 ] || break
  if [ "$exit_code" -eq 42 ]; then
    echo "[supervisor] Sesi WA 401 Logged Out (kode 42). Berhenti rapi tanpa restart-loop." | write_logs
    break
  fi
  echo "[supervisor] Proses bot berhenti (kode ${exit_code}). Restart dalam 5 detik..." | write_logs
  sleep 5 &
  child_pid=$!
  [ "$stopping" -eq 0 ] || stop
  wait "$child_pid" || true
  child_pid=""
done
