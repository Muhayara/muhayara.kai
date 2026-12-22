#!/usr/bin/env bash
# ==============================================================================
# Zero-Reboot Weekly Maintenance untuk Server Azure Ubuntu 24.04 (wa-bot)
# Hanya meng-update komponen yang dibutuhkan wa-bot (TIDAK menyentuh kernel,
# libc6, atau systemd) sehingga VPS TIDAK PERNAH perlu reboot!
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SERVICE_NAME="${WA_BOT_SERVICE:-wa-bot}"

echo "🛠️  [maintain] Memulai pemeliharaan mingguan wa-bot ($(date '+%Y-%m-%d %H:%M:%S %Z'))..."

# 1. Backup atomik bot.db terlebih dahulu
backup_exit=0
bash "${SCRIPT_DIR}/backup-db.sh" || backup_exit=$?
case "$backup_exit" in
  0) ;;
  2) echo "⚠️  [maintain] Snapshot lokal berhasil. Maintenance lanjut meski backup Drive gagal." >&2 ;;
  75) echo "[maintain] Backup lain masih berjalan. Maintenance ditunda." >&2; exit 75 ;;
  *) exit "$backup_exit" ;;
esac

# 2. Update yt-dlp (binary standalone — langsung aktif tanpa reboot)
if command -v yt-dlp >/dev/null 2>&1; then
  echo "⬇️  [maintain] Memeriksa pembaruan yt-dlp..."
  sudo yt-dlp -U || true
fi

# 3. Update hanya paket runtime wa-bot via apt (ZERO kernel/libc6/systemd -> ZERO reboot)
NODE_BEFORE="$(node -v 2>/dev/null || echo 'none')"
if command -v apt-get >/dev/null 2>&1; then
  echo "📦 [maintain] Memperbarui paket runtime wa-bot (ffmpeg, nodejs, ca-certificates, fonts)..."
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install --only-upgrade -y \
    ffmpeg nodejs ca-certificates fonts-dejavu-core fonts-liberation || true
fi
NODE_AFTER="$(node -v 2>/dev/null || echo 'none')"

# 4. Restart wa-bot.service HANYA jika versi Node.js berubah (tanpa reboot VPS!)
if [ "${NODE_BEFORE}" != "${NODE_AFTER}" ]; then
  echo "🔄 [maintain] Node.js diperbarui (${NODE_BEFORE} -> ${NODE_AFTER}). Merestart ${SERVICE_NAME}..."
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "${SERVICE_NAME}" 2>/dev/null; then
    sudo systemctl restart "${SERVICE_NAME}"
  fi
fi

echo "✅ [maintain] Pemeliharaan mingguan selesai tanpa reboot VPS!"
