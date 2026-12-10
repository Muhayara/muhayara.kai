#!/usr/bin/env bash
# ==============================================================================
# Heartbeat ke healthchecks.io untuk wa-bot (cek systemd + koneksi WhatsApp).
# - Jika wa-bot.service mati -> ping /fail (termasuk exit 42: 401/440).
# - Jika wa-bot.service hidup, cek wa-health.json di direktori DB_PATH.
#   * connected=true & fresh (<= 3 menit) -> OK
#   * reconnecting dalam masa toleransi (< 3 menit) -> OK (beri waktu reconnect)
#   * status terminal, kedaluwarsa, atau hilang setelah toleransi startup -> /fail
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SERVICE_NAME="${WA_BOT_SERVICE:-wa-bot}"
PING_URL="${HEALTHCHECK_PING_URL:-}"
GRACE_MS="${WA_RECONNECT_GRACE_MS:-180000}"

if [ -z "${PING_URL}" ] && [ -f "${REPO_DIR}/.env" ]; then
  PING_URL="$(grep -E '^HEALTHCHECK_PING_URL=' "${REPO_DIR}/.env" | tail -n 1 \
    | sed -E "s/^HEALTHCHECK_PING_URL=//; s/^[\"']//; s/[\"']\$//; s/[[:space:]]+\$//" || true)"
fi

if [ -z "${PING_URL}" ]; then
  echo "[heartbeat] HEALTHCHECK_PING_URL belum diisi di .env, melewati ping." >&2
  exit 0
fi

send_fail() {
  local reason="$1"
  curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "${reason}" "${PING_URL%/}/fail"
}

state="$(systemctl is-active "${SERVICE_NAME}" 2>/dev/null || true)"
if [ "${state}" != "active" ]; then
  exit_status="$(systemctl show -p ExecMainStatus --value "${SERVICE_NAME}" 2>/dev/null || echo "?")"
  reason="wa-bot ${state:-unknown} (exit ${exit_status:-?})"
  if [ "${exit_status}" = "42" ]; then
    reason="${reason}: sesi WhatsApp putus (401 Logged Out / 440 Replaced), perlu cek sesi"
  fi
  send_fail "${reason}"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  send_fail "wa-bot aktif tetapi Node.js tidak tersedia untuk membaca status WhatsApp"
  exit 0
fi

active_since_us="$(systemctl show -p ActiveEnterTimestampMonotonic --value "${SERVICE_NAME}" 2>/dev/null || true)"
if ! check_msg="$(node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const { createRequire } = require("node:module");
  const [repo, configuredFile, configuredGrace, activeSinceUs] = process.argv.slice(1);
  const graceMs = Number(configuredGrace) > 0 ? Number(configuredGrace) : 180000;

  try {
    let healthFile = configuredFile ? path.resolve(repo, configuredFile) : "";
    if (!healthFile) {
      let dbPath = process.env.DB_PATH;
      const envPath = path.join(repo, ".env");
      if (dbPath === undefined && fs.existsSync(envPath)) {
        const dotenv = createRequire(path.join(repo, "package.json"))("dotenv");
        dbPath = dotenv.parse(fs.readFileSync(envPath)).DB_PATH;
      }
      healthFile = path.join(path.dirname(path.resolve(repo, (dbPath ?? "data/bot.db").trim())), "wa-health.json");
    }

    let raw;
    try {
      raw = fs.readFileSync(healthFile, "utf8");
    } catch (err) {
      const startedAtUs = Number(activeSinceUs);
      const uptimeMs = (Number(process.hrtime.bigint() / 1000n) - startedAtUs) / 1000;
      if (err.code === "ENOENT" && startedAtUs > 0 && uptimeMs >= 0 && uptimeMs < graceMs) {
        console.log("OK");
      } else {
        console.log(err.code === "ENOENT" ? "FAIL:wa-health.json hilang" : "FAIL:gagal membaca wa-health.json");
      }
      process.exit(0);
    }

    const h = JSON.parse(raw);
    const now = Date.now();
    const ageMs = now - h.updatedAtMs;
    if (h.state === "logged_out_401" || h.state === "replaced_440") {
      console.log("FAIL:WhatsApp terminal state " + h.state);
    } else if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > graceMs) {
      console.log("FAIL:wa-health.json kedaluwarsa atau timestamp tidak valid");
    } else if (h.connected === true) {
      console.log("OK");
    } else {
      const downMs = now - h.disconnectedSinceMs;
      if (!Number.isFinite(downMs) || downMs < 0 || downMs >= graceMs) {
        console.log("FAIL:WhatsApp belum terhubung (state=" + (h.state || "unknown") + ")");
      } else {
        console.log("OK");
      }
    }
  } catch {
    console.log("FAIL:gagal membaca status WhatsApp");
  }
' "${REPO_DIR}" "${WA_HEALTH_FILE:-}" "${GRACE_MS}" "${active_since_us}")"; then
  check_msg="FAIL:gagal menjalankan pemeriksaan status WhatsApp"
fi

if [[ "${check_msg}" != "OK" ]]; then
  send_fail "wa-bot aktif tetapi ${check_msg#FAIL:}"
  exit 0
fi

curl -fsS -m 10 --retry 3 -o /dev/null "${PING_URL}"
