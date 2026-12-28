#!/bin/sh
set -eu

entry=src/index.ts
private_entry=standalonescript/bot2.ts

# Select once, outside the watcher. Unattended starts keep the usual entry point.
if [ -t 0 ]; then
  printf '%s\n' '' '1. Jalankan Bot 2 biasa'
  if [ -f "$private_entry" ]; then
    printf '%s\n' '2. Jalankan Bot 2 + Private'
  fi
  printf '%s\n' '3. Dashboard Bot 2 (lokal)' '4. Dashboard Bot 1 (tunnel SSH)' '0. Keluar'
  while :; do
    printf 'Pilih mode [1]: '
    IFS= read -r mode || exit 0
    case "$mode" in
      ''|1) break ;;
      2) if [ -f "$private_entry" ]; then entry=$private_entry; break; fi
         printf '%s\n' 'Mode Private tidak tersedia.' ;;
      3) exec node --disable-warning=ExperimentalWarning --import tsx src/dashboard/server.ts ;;
      4) printf '%s\n' 'Membuka tunnel Bot 1. Setelah tersambung, buka http://127.0.0.1:3847 · Ctrl+C untuk menutup tunnel.'
         exec ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:3847:127.0.0.1:3847 muhayara-vm ;;
      0) exit 0 ;;
      *) printf '%s\n' 'Masukkan salah satu nomor di menu.' ;;
    esac
  done
fi

exec tsx watch --exclude './data/**' --exclude './standalonescript/downloads/**' "$entry"
