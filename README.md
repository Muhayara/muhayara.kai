# Muhayara.Kai (`wa-bot`)

Bot WhatsApp modular berbasis **TypeScript** dan **`@whiskeysockets/baileys` v7** (`7.1.0`) yang dirancang ringan untuk berjalan di Linux PC maupun HP Android root (Linux ARM64 / chroot, tanpa Docker dan tanpa Termux).

## Fitur Aktif
- **Core Aman Anti-Ban:** Login **QR Terminal** / **Pairing Code**, `markOnlineOnConnect: false` (offline saat idle), dukungan identitas dual `@s.whatsapp.net` + `@lid`, `DM_ONLY=true`, dan `ACCESS_MODE=whitelist`.
- **Database `node:sqlite` Bawaan Node.js (`>= 22.13.0`):** Mode WAL tanpa kompilasi C++ (`node-gyp`).
- **Command Umum & Owner:** `ping`, `help`, `info` (18 metrik sistem & bot, khusus Owner & Whitelist), `wl` (kelola whitelist).
- **Multi-Platform Downloader:** Unduh langsung ke WhatsApp (streaming dari disk, tanpa perantara pihak ketiga seperti Gofile; file > 100 MB otomatis dikirim sebagai Dokumen WA) untuk:
  - **Instagram** (`.ig`): Cascade RapidAPI + Meta Anycast CDN fallback + fallback `yt-dlp`
  - **YouTube** (`.yt`, `.yta`): Analisa pilihan kualitas interaktif (`360p`–`1080p` / `MP3`) maupun mode cepat
  - **Twitter / X** (`.x`): Video bitrate tertinggi, multi-foto, dan GIF via FixTweet + fallback `yt-dlp`
  - **Reddit** (`.reddit`): Video `v.redd.it` dengan audio (merge via `ffmpeg`), galeri foto, GIF
  - **Auto-Detect & Statistik:** `.dl <link>` dan `.mystats`

## Persyaratan Sistem
- **Node.js** `>= 22.13.0`
- **pnpm** (atau `npm`)
- **System binaries (untuk Downloader):** `yt-dlp` dan `ffmpeg`

## Cara Menjalankan
1. Install dependensi:
   ```bash
   pnpm install
   ```
2. Salin konfigurasi contoh lalu sesuaikan:
   ```bash
   cp .env.example .env
   ```
   Isi `OWNER_NUMBERS` dengan nomor WhatsApp Owner (format internasional tanpa `+`, misal `62812xxxxxxx`). Kosongkan `PAIRING_NUMBER` untuk scan QR, atau isi dengan nomor cadangan bot untuk login via Pairing Code.
3. Verifikasi & jalankan:
   ```bash
   pnpm typecheck
   pnpm test
   pnpm dev
   ```

## Scripts
- `pnpm dev` — Menjalankan bot dalam mode development (`tsx watch`)
- `pnpm build` — Kompilasi TypeScript ke `dist/`
- `pnpm start` — Menjalankan hasil build produksi (`node dist/index.js`)
- `pnpm typecheck` — Pemeriksaan tipe TypeScript ketat (`tsc --noEmit`)
- `pnpm test` — Menjalankan unit & integration test (`vitest run`)
