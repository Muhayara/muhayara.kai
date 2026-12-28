#!/usr/bin/env bash
# ==============================================================================
# Zero-Reboot Weekly Maintenance untuk Server Azure Ubuntu 24.04 (wa-bot)
# Hanya meng-update komponen yang dibutuhkan wa-bot (TIDAK menyentuh kernel,
# libc6, atau systemd) sehingga VPS TIDAK PERNAH perlu reboot!
# ==============================================================================
set -euo pipefail

if (( EUID == 0 )); then
  # Cron can omit /usr/sbin (runuser) from PATH.
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/sbin:/usr/local/bin
fi
SERVICE_NAME="${WA_BOT_SERVICE:-wa-bot}"

if (( $# > 1 )) || [[ $# == 1 && $1 != --backup-only ]]; then
  echo "Gunakan maintain-server.sh [--backup-only]" >&2
  exit 1
fi

backup_source=weekly
if [[ ${1:-} == --backup-only ]]; then backup_source=check; fi

# The root cron job owns package maintenance only. Resolve the actual service
# identity before opening SQLite or starting any code from the checkout.
backup_as_service() {
  local uid account service_uid work runner key
  local -a settings=()
  uid=$(id -u) || return 1
  if [[ "$uid" != 0 ]]; then
    local dir
    dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || return 1
    BACKUP_SOURCE="$backup_source" bash "$dir/backup-db.sh"
    return $?
  fi

  local unit="${SERVICE_NAME%.service}.service"
  account=$(systemctl show -p User --value "$unit") || return 1
  work=$(systemctl show -p WorkingDirectory --value "$unit") || return 1
  if [[ ! "$account" =~ ^[a-zA-Z_][a-zA-Z0-9_.-]*$ || "$account" == root || "$work" != /* ]]; then
    echo "[maintain] User non-root atau WorkingDirectory layanan tidak valid. Backup dihentikan." >&2
    return 1
  fi
  service_uid=$(id -u "$account") || return 1
  [[ "$service_uid" =~ ^[1-9][0-9]*$ ]] || return 1
  runner=$(command -v runuser) || return 1
  for key in DB_PATH BACKUP_DIR BACKUP_KEEP_COUNT BACKUP_RCLONE_REMOTE RCLONE_CONFIG; do
    if [[ -v "$key" ]]; then settings+=("$key=${!key}"); fi
  done
  # runuser sets HOME for the target account. Do not inherit root's HOME,
  # OAuth credentials, shell startup files, or Node options.
  (cd "$work" && /usr/bin/env -i PATH=/usr/bin:/bin:/usr/local/bin BACKUP_SOURCE="$backup_source" "${settings[@]}" \
    "$runner" -u "$account" -- /bin/bash "$work/scripts/backup-db.sh")
}

echo "🛠️  [maintain] Memulai pemeliharaan mingguan wa-bot ($(date '+%Y-%m-%d %H:%M:%S %Z'))..."

# 1. Backup atomik bot.db terlebih dahulu
backup_exit=0
backup_as_service || backup_exit=$?
if [[ ${1:-} == --backup-only ]]; then exit "$backup_exit"; fi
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
