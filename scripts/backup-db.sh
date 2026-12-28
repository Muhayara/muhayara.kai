#!/usr/bin/env bash
# ==============================================================================
# Atomic Weekly SQLite Backup untuk bot.db (whitelist, grup, pengingat, profil)
# Aman dijalankan SAAT bot sedang aktif 24/7 (menggunakan VACUUM INTO atomik).
# Menyimpan 4 arsip terbaru di ./data/backups/ agar disk tetap hemat.
# ==============================================================================
set -euo pipefail
# Reserve exit 2 for offsite failures after the local snapshot is ready.
trap 'exit 1' ERR

# Refuse a privileged direct invocation before creating WAL, archive or OAuth files.
if (( EUID == 0 )); then
  echo "[backup] Jalankan sebagai akun bot. Untuk cron root gunakan maintain-server.sh --backup-only." >&2
  exit 1
fi
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DB_FILE="${DB_PATH:-${REPO_DIR}/data/bot.db}"
BACKUP_DIR="${BACKUP_DIR:-${REPO_DIR}/data/backups}"
KEEP_COUNT="${BACKUP_KEEP_COUNT-4}"
# Validate before creating a snapshot or touching any existing archive. Avoid
# Bash arithmetic on arbitrary input, octal literals and overflowing integers.
if [[ ! "$KEEP_COUNT" =~ ^[1-9][0-9]{0,8}$ ]]; then
  echo "[backup] BACKUP_KEEP_COUNT harus bilangan bulat positif (1–999999999)." >&2
  exit 1
fi

if [ ! -f "${DB_FILE}" ]; then
  echo "[backup] Database tidak ditemukan di ${DB_FILE}, melewati backup." >&2
  exit 1
fi

# One advisory lock per database inode, shared by cron and the Owner command.
# Acquire before installing the status trap so a busy attempt cannot overwrite it.
exec 9<"$DB_FILE"
if flock -n -E 75 9; then
  :
else
  lock_exit=$?
  if [ "$lock_exit" = 75 ]; then
    echo "[backup] Backup database ini masih berjalan." >&2
    exit 75
  fi
  exit 1
fi

# Status is best effort. It must never change the backup/maintenance exit code.
drive_status=local-failure
backup_step=snapshot
write_status() {
  node "${SCRIPT_DIR}/backup-status.mjs" "$DB_FILE" "${GZ_OUT:-}" "$drive_status" "${verified_at:-}" "$backup_step" 2>/dev/null ||
    echo "[backup] Status diagnostik tidak dapat disimpan." >&2
}
finish_backup() {
  local result=$?
  trap - ERR
  write_status
  if [[ -n "${staging:-}" ]]; then rm -rf -- "$staging"; fi
  exit "$result"
}
staging=
trap finish_backup EXIT
trap 'if [[ "$drive_status" == failed || "$drive_status" == pending ]]; then drive_status=failed; exit 2; fi; exit 1' TERM INT

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

STAMP="$(date +%Y%m%d-%H%M%S)"
GZ_OUT="${BACKUP_DIR}/bot-${STAMP}.db.gz"
staging="$(mktemp -d "${BACKUP_DIR}/.verify.XXXXXXXX")"
RAW_OUT="${staging}/bot-${STAMP}.db"
STAGED_ARCHIVE="${RAW_OUT}.gz"

echo "💾 [backup] Membuat snapshot atomik SQLite dari ${DB_FILE}..."
node --disable-warning=ExperimentalWarning -e '
  const { DatabaseSync } = require("node:sqlite");
  const src = process.argv[1];
  const dst = process.argv[2];
  const db = new DatabaseSync(src);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const escaped = dst.replace(/'\''/g, "'\'''\''");
    db.exec(`VACUUM INTO '\''${escaped}'\''`);
  } finally {
    db.close();
  }
' "${DB_FILE}" "${RAW_OUT}"

gzip -f "${RAW_OUT}"
chmod 600 "${STAGED_ARCHIVE}"

backup_step=verify
echo "[backup] Memverifikasi arsip sebelum rotasi dan unggahan..."
if ! node --disable-warning=ExperimentalWarning "${SCRIPT_DIR}/verify-backup.mjs" "${STAGED_ARCHIVE}"; then
  echo "[backup] Verifikasi gagal. Arsip tidak dipublikasikan atau diunggah ke Google Drive." >&2
  exit 1
fi

# Publikasikan arsip terverifikasi secara atomik dan jangan timpa arsip dengan timestamp yang sama.
backup_step=publish
ln -- "${STAGED_ARCHIVE}" "${GZ_OUT}"
verified_at="$(date +%s)"
backup_step=upload
drive_status=pending
write_status

# Rotasi otomatis: simpan hanya KEEP_COUNT backup terbaru
mapfile -t ALL_BACKUPS < <(ls -1t "${BACKUP_DIR}"/bot-*.db.gz 2>/dev/null || true)
if [ "${#ALL_BACKUPS[@]}" -gt "${KEEP_COUNT}" ]; then
  for old in "${ALL_BACKUPS[@]:${KEEP_COUNT}}"; do
    rm -f "${old}"
  done
fi

SIZE_KB="$(du -k "${GZ_OUT}" | awk '{print $1}')"
echo "✅ [backup] Lokal selesai: ${GZ_OUT} (${SIZE_KB} KB, total tersimpan: $(ls -1 "${BACKUP_DIR}"/bot-*.db.gz | wc -l)/${KEEP_COUNT})"

trap - ERR
drive_status=failed

# Upload otomatis ke Google Drive (dipisahkan per hostname agar backup PC & Azure tidak bercampur)
HOST_TAG="$(hostname -s 2>/dev/null | tr -cd 'a-zA-Z0-9._-' || echo 'host')"
[ -n "${HOST_TAG}" ] || HOST_TAG="host"
RCLONE_DEST="${BACKUP_RCLONE_REMOTE:-gdrive:Backup-wabot/${HOST_TAG}}"
RCLONE_REMOTE_NAME="${RCLONE_DEST%%:*}"
RCLONE_CFG_ARGS=()
if [ -n "${RCLONE_CONFIG:-}" ]; then
  RCLONE_CFG_ARGS=(--config "${RCLONE_CONFIG}")
elif [[ -n "${XDG_CONFIG_HOME:-${HOME:-}}" ]]; then
  default_config="${XDG_CONFIG_HOME:-${HOME}/.config}/rclone/rclone.conf"
  if [[ -f "$default_config" ]]; then
    RCLONE_CFG_ARGS=(--config "$default_config")
  fi
fi

backup_step=no_rclone
if ! command -v rclone >/dev/null 2>&1; then
  echo "ℹ️  [backup] Google Drive: Dilewati (rclone belum terpasang)."
  drive_status=skipped
  exit 0
fi

backup_step=config_read
if (( ${#RCLONE_CFG_ARGS[@]} )) && [[ ! -f "${RCLONE_CFG_ARGS[1]}" || ! -r "${RCLONE_CFG_ARGS[1]}" ]]; then
  echo "⚠️  [backup] Google Drive: Berkas konfigurasi rclone tidak dapat dibaca (backup lokal tetap aman)." >&2
  exit 2
fi
if (( ${#RCLONE_CFG_ARGS[@]} )); then
  backup_step=config_write
  cfg="${RCLONE_CFG_ARGS[1]}"
  cfg_dir="$(dirname -- "$cfg")"
  # OAuth refresh replaces the file atomically in its parent directory.
  if [[ ! -w "$cfg" || ! -w "$cfg_dir" || ! -x "$cfg_dir" ]]; then
    echo "⚠️  [backup] Google Drive: konfigurasi rclone tidak dapat diperbarui. Periksa izin file dan direktori (backup lokal tetap aman)." >&2
    exit 2
  fi
fi

backup_step=list
if ! RCLONE_REMOTES="$(timeout --foreground -k 2s 8s rclone "${RCLONE_CFG_ARGS[@]}" listremotes)"; then
  echo "⚠️  [backup] Google Drive: GAGAL membaca daftar remote (backup lokal tetap aman)." >&2
  exit 2
fi

backup_step=no_remote
if ! grep -Fxq -- "${RCLONE_REMOTE_NAME}:" <<< "${RCLONE_REMOTES}"; then
  echo "ℹ️  [backup] Google Drive: Dilewati (remote '${RCLONE_REMOTE_NAME}:' belum terpasang di host ini)."
  drive_status=skipped
  exit 0
fi

backup_step=upload
echo "☁️  [backup] Mengunggah ke ${RCLONE_DEST} via rclone..."
if ! timeout --foreground -k 2s 35s rclone "${RCLONE_CFG_ARGS[@]}" copy "${GZ_OUT}" "${RCLONE_DEST}"; then
  echo "⚠️  [backup] Google Drive: GAGAL unggah ke ${RCLONE_DEST} (backup lokal tetap aman)." >&2
  exit 2
fi

drive_status=uploaded
# Bersihkan arsip Google Drive pada folder host ini yang lebih lama dari 35 hari
timeout --foreground -k 2s 6s rclone "${RCLONE_CFG_ARGS[@]}" delete "${RCLONE_DEST}" --include "bot-*.db.gz" --min-age 35d >/dev/null 2>&1 || true
echo "✅ [backup] Google Drive: Berhasil diunggah ke ${RCLONE_DEST}"
