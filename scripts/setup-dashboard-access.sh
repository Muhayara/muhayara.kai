#!/usr/bin/env bash
# Bot 1 only. Run from the VPS as the service account after updating the release.
set -euo pipefail
cd /opt/wa-bot
[[ $(id -un) == muhayara && $(systemctl show wa-bot-dashboard.service -p User --value) == muhayara ]]
[[ -f dist/dashboard/refresh-access.js ]] || { echo 'Jalankan update wa-bot dahulu.'; exit 1; }
sudo grep -q '^DASHBOARD_TOKEN=.' /etc/wa-bot-dashboard.conf || { echo 'Pertahankan token dashboard untuk SSH.'; exit 1; }
config=/etc/wa-bot-access.json
if [[ -e "$config" ]]; then
  echo "Konfigurasi sudah ada. Untuk koreksi gunakan sudoedit $config lalu jalankan ulang."
else
  read -rp "Team name Cloudflare (tanpa .cloudflareaccess.com): " team
  read -rp "Application Audience (AUD) Tag: " aud
  read -rp "Alamat email Owner Only: " email
  umask 077
  tmp=$(mktemp)
  trap 'rm -f -- "$tmp"' EXIT
  printf '%s\n' "$team" "$aud" "$email" | node --input-type=module -e '
    import {readFileSync} from "node:fs";
    import {z} from "zod/mini";
    const [team,aud,email] = readFileSync(0,"utf8").trim().split("\n").map(s=>s.trim().toLowerCase());
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(team) || !/^[a-f0-9]{64}$/.test(aud) || !z.email().safeParse(email).success) {
      console.error("Team name, AUD atau email tidak valid.");process.exit(1);
    }
    console.log(JSON.stringify({team,aud,email}));
  ' > "$tmp"
  sudo install -m 0640 -o root -g "$(id -gn)" "$tmp" "$config"
fi
sudo install -m 0644 deploy/dashboard/wa-bot-access-keys.{timer,service} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start wa-bot-access-keys.service
sudo systemctl enable --now wa-bot-access-keys.timer
sudo systemctl restart wa-bot-dashboard.service
echo 'Cek domain via jendela privat. Menu 4 tetap menggunakan token lokal.'
