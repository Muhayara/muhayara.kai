#!/usr/bin/env bash
# ==============================================================================
# Atomic Weekly SQLite Backup untuk bot.db (whitelist, grup, pengingat, profil)
# Aman dijalankan SAAT bot sedang aktif 24/7 (menggunakan VACUUM INTO atomik).
# Menyimpan 4 arsip terbaru di ./data/backups/ agar disk tetap hemat.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DB_FILE="${DB_PATH:-${REPO_DIR}/data/bot.db}"
BACKUP_DIR="${BACKUP_DIR:-${REPO_DIR}/data/backups}"
KEEP_COUNT="${BACKUP_KEEP_COUNT:-4}"

if [ ! -f "${DB_FILE}" ]; then
  echo "[backup] Database tidak ditemukan di ${DB_FILE}, melewati backup." >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

STAMP="$(date +%Y%m%d-%H%M%S)"
RAW_OUT="${BACKUP_DIR}/bot-${STAMP}.db"
GZ_OUT="${RAW_OUT}.gz"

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
chmod 600 "${GZ_OUT}"

# Rotasi otomatis: simpan hanya KEEP_COUNT backup terbaru
mapfile -t ALL_BACKUPS < <(ls -1t "${BACKUP_DIR}"/bot-*.db.gz 2>/dev/null || true)
if [ "${#ALL_BACKUPS[@]}" -gt "${KEEP_COUNT}" ]; then
  for old in "${ALL_BACKUPS[@]:${KEEP_COUNT}}"; do
    rm -f "${old}"
  done
fi

SIZE_KB="$(du -k "${GZ_OUT}" | awk '{print $1}')"
echo "✅ [backup] Selesai: ${GZ_OUT} (${SIZE_KB} KB, total tersimpan: $(ls -1 "${BACKUP_DIR}"/bot-*.db.gz | wc -l)/${KEEP_COUNT})"
