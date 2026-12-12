#!/usr/bin/env bash
# ==============================================================================
# 1-Command Git Sync & Safe Updater (PC -> GitHub -> HP Server ARM64)
# Penggunaan di HP Server (via SSH): ./scripts/update-bot.sh
# Aman 100%: TIDAK menyentuh file .env maupun folder sesi/database ./data/
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SERVICE_NAME="${WA_BOT_SERVICE:-wa-bot}"

cd "${REPO_DIR}"

echo "🔄 [1/4] Menarik update terbaru dari GitHub (fast-forward only)..."
git pull --ff-only

echo "📦 [2/4] Memastikan dependensi sinkron..."
pnpm install --frozen-lockfile

echo "🛠️  [3/4] Kompilasi TypeScript -> dist/..."
pnpm build

echo "🚀 [4/4] Memeriksa supervisor bot..."
RESTARTED_ANY=0
if command -v systemctl >/dev/null 2>&1; then
  for svc in "${SERVICE_NAME}" "${WA_BOT_SELF_SERVICE:-wa-bot-self}"; do
    if [ -n "${svc}" ] && systemctl is-active --quiet "${svc}" 2>/dev/null; then
      echo "   Merestart systemd service '${svc}'..."
      sudo systemctl restart "${svc}"
      sudo systemctl status "${svc}" --no-pager -n 6
      RESTARTED_ANY=1
    fi
  done
fi

if [ "${RESTARTED_ANY}" -eq 0 ]; then
  echo "   Build selesai! Jika memakai supervisor chroot (deploy/chroot/run-wabot.sh),"
  echo "   kirim sinyal restart lembut: pkill -TERM -f 'node.*dist/index.js' (supervisor akan menyalakan ulang otomatis)."
fi

echo "✅ Update Muhayara.Kai selesai dengan bersih!"
