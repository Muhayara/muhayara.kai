#!/bin/sh
set -eu

entry=src/index.ts
private_entry=standalonescript/bot2.ts

# Select once, outside the watcher. Unattended starts keep the usual entry point.
if [ -t 0 ] && [ -f "$private_entry" ]; then
  printf '%s\n' '' '1. Jalankan Bot 2 biasa' '2. Jalankan Bot 2 + Private' '0. Keluar'
  while :; do
    printf 'Pilih mode [1]: '
    IFS= read -r mode || exit 0
    case "$mode" in
      ''|1) break ;;
      2) entry=$private_entry; break ;;
      0) exit 0 ;;
      *) printf '%s\n' 'Masukkan 1, 2, atau 0.' ;;
    esac
  done
fi

exec tsx watch --exclude './data/**' --exclude './standalonescript/downloads/**' "$entry"
