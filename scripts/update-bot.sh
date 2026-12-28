#!/usr/bin/env bash
# Bisa dipanggil dari direktori mana pun, termasuk melalui pintasan ~/update-wa.
set -euo pipefail
script=$(readlink -f -- "${BASH_SOURCE[0]}")
cd "$(dirname "$script")/.."
exec 9<"$(git rev-parse --git-dir)"
flock -n 9 || { echo 'Update lain masih berjalan. Tunggu sampai selesai.' >&2; exit 1; }
exec node scripts/update-bot.mjs "$@"
