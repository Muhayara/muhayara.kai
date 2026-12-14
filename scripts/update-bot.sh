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
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "${SERVICE_NAME}" 2>/dev/null; then
  echo "   Merestart systemd service '${SERVICE_NAME}'..."
  sudo systemctl restart "${SERVICE_NAME}"
  sudo systemctl status "${SERVICE_NAME}" --no-pager -n 6
else
  echo "   Build selesai. Gunakan supervisor untuk menjalankan ulang layanan ${SERVICE_NAME} saja."
fi

echo "✅ Update Muhayara.Kai selesai dengan bersih!"
