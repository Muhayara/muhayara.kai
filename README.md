# Muhayara.Kai (`wa-bot`)

Bot WhatsApp modular berbasis **TypeScript** dan **`@whiskeysockets/baileys` v7** (`7.1.0`) yang dirancang ringan untuk berjalan di Linux PC maupun HP Android root (Linux ARM64 / chroot, tanpa Docker dan tanpa Termux).

## Status Saat Ini: Slice 1 (Personal Chat / DM Only)
- Mendukung login via **QR Terminal** maupun **Pairing Code**.
- Menggunakan **`node:sqlite`** bawaan Node.js (`>= 22.13.0`, mode WAL, tanpa kompilasi `node-gyp`).
- Mendukung identitas dual Baileys v7 (`@s.whatsapp.net` + `@lid`) dengan sinkronisasi otomatis ke SQLite.
- Mode default **`DM_ONLY=true`** & **`ACCESS_MODE=whitelist`** (mengabaikan pesan grup & nomor asing secara aman).
- Command dasar aktif: `ping`, `help`, `info`, dan `wl` (manajemen whitelist oleh Owner).

## Persyaratan Sistem
- **Node.js** `>= 22.13.0`
- **pnpm** (atau `npm`)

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
