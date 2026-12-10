#!/usr/bin/env bash
# ==============================================================================
# Heartbeat ke healthchecks.io (atau layanan sejenis) untuk wa-bot.
# Dijalankan cron setiap 5 menit. Jika wa-bot.service aktif -> ping sukses.
# Jika mati (mis. 401 Logged Out exit 42) -> ping /fail sehingga Owner dapat email.
# Jika server/VM mati total, ping berhenti dan healthchecks.io tetap mengirim email.
# URL dibaca dari env HEALTHCHECK_PING_URL atau baris HEALTHCHECK_PING_URL= di .env.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SERVICE_NAME="${WA_BOT_SERVICE:-wa-bot}"
PING_URL="${HEALTHCHECK_PING_URL:-}"

if [ -z "${PING_URL}" ] && [ -f "${REPO_DIR}/.env" ]; then
  PING_URL="$(grep -E '^HEALTHCHECK_PING_URL=' "${REPO_DIR}/.env" | tail -n 1 \
    | sed -E "s/^HEALTHCHECK_PING_URL=//; s/^[\"']//; s/[\"']\$//; s/[[:space:]]+\$//" || true)"
fi

if [ -z "${PING_URL}" ]; then
  echo "[heartbeat] HEALTHCHECK_PING_URL belum diisi di .env, melewati ping." >&2
  exit 0
fi

state="$(systemctl is-active "${SERVICE_NAME}" 2>/dev/null || true)"

if [ "${state}" = "active" ]; then
  curl -fsS -m 10 --retry 3 -o /dev/null "${PING_URL}"
else
  exit_status="$(systemctl show -p ExecMainStatus --value "${SERVICE_NAME}" 2>/dev/null || echo "?")"
  reason="wa-bot ${state:-unknown} (exit ${exit_status:-?})"
  if [ "${exit_status}" = "42" ]; then
    reason="${reason}: sesi WhatsApp 401 Logged Out, perlu scan QR ulang"
  fi
  curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "${reason}" "${PING_URL%/}/fail"
fi
