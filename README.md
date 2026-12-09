# Muhayara.Kai (`wa-bot`)

Bot WhatsApp modular berbasis **TypeScript** dan **`@whiskeysockets/baileys` v7** (`7.1.0`) yang dirancang ringan, aman, dan hemat RAM untuk berjalan di Linux PC maupun HP Android root (Linux ARM64 / chroot, tanpa Docker dan tanpa Termux).

## Fitur Aktif
- **Core Aman Anti-Ban & Whitelist Selektif (DM + Grup):** Login **QR Terminal** / **Pairing Code**, `markOnlineOnConnect: false` (offline saat idle), identitas dual `@s.whatsapp.net` + `@lid`, serta `ACCESS_MODE=whitelist`:
  - **User & Grup Whitelist Cerdas (`.add`, `.wl`):** Tambah nomor cepat (`.add 0812xxx` / `.add 62812xxx`), tambah grup berdasarkan pencarian nama (`.add <nama grup> [| catatan]` dengan deteksi grup ambigu), atau ketik `.add` langsung di dalam grup. Grup asing yang belum di-whitelist diabaikan **100% senyap**.
- **Database `node:sqlite` Bawaan Node.js (`>= 22.13.0`):** Mode WAL tanpa kompilasi C++ (`node-gyp`).
- **Audit Log Standar Syslog/AAA & Auto Security Alert (`.logs`, `.logexport`):**
  - Pencatatan terstruktur berbasis severity RFC 5424 (`info`, `warning`, `error`, `alert`), retensi otomatis 90 hari, laporan masalah 24 jam (`.logs stats`), ekspor dokumen `.csv` anti-Formula-Injection (`.logexport`), serta **notifikasi peringatan otomatis ke WA Owner** jika ada percobaan akses ilegal berulang (`5x / 10 menit`).
- **Health Check Operasional Menyeluruh (`.health`, `.health clean`):**
  - Memeriksa koneksi WA, `creds.json`, integritas SQLite (`PRAGMA quick_check`), ketersediaan `yt-dlp` / `ffmpeg` / `ffprobe` + encoder (`libwebp`, `libwebp_anim`, `libopus`, `libmp3lame`), API keys, masa berlaku file cookie, antrean proses, pembersih file temp gantung, dan telemetri 24 jam.
- **Multi-Platform Downloader Tanpa Watermark (11 Platform + Cari Lagu Instan):** Unduh langsung ke WhatsApp (streaming dari disk, file > 100 MB otomatis dikirim sebagai Dokumen WA) diperkuat **JereXD Multi-Account Pool (`jere_xd1` + `jere_xd2`)** dengan *round-robin* & *automatic failover*:
  - **TikTok** (`.tt`, `.tiktok`): Video HD tanpa watermark, foto slideshow, & ekstraksi audio MP3 (`.tt audio <link>`) via TikWM + JereXD + fallback `yt-dlp`
  - **Instagram** (`.ig`): Deteksi cerdas 3 jenis postingan (`Gambar Biasa`, `Gambar + Musik IG` otomatis dimux menjadi MP4 bersuara, dan `Video/Reels Bersuara`)
  - **YouTube & Cari Lagu** (`.yt`, `.yta`, `.play <judul lagu>`): Analisa resolusi interaktif (`360p`–`1080p` / `MP3`), unduh lagu instan dari judul via `.play`, dengan fallback JereXD + `yt-dlp`
  - **Facebook** (`.fb`), **Threads** (`.threads`), **Pinterest** (`.pin`), **CapCut** (`.capcut`), **Spotify** (`.spotify`), **SoundCloud** (`.soundcloud`), **Twitter / X** (`.x`), **Reddit** (`.reddit`)
  - **Auto-Detect & Statistik:** `.dl <link>` (mendeteksi ke-11 platform otomatis) dan `.mystats`
- **Sticker Maker, Sound Sticker, AI Image Tools & View-Once Opener (`.s`, `.toimg`, `.ssound`, `.ssoundc`, `.hd`, `.removebg`, `.rvo`):**
  - Pembuatan stiker statis (`<= 100 KB`) & animasi (`<= 500 KB`) dengan default **Utuh Tanpa Crop (`full`)** untuk `.s` (tambahkan `.s crop`, `.s atas`, atau `.s bawah` bila ingin di-crop 1:1) dan metadata RIFF EXIF pack/author.
  - **AI Ultra HD & Penghapus Background (`.hd`, `.removebg`)**: Penjernih foto/stiker `2x` / `4x` Ultra HD (`.hd`, `.hd 4`) dan penghapus background menjadi **PNG Transparan** (`.removebg`) atau langsung menjadi **Stiker WA Transparan** (`.removebg s`).
  - Konversi balik cerdas (`.toimg`: stiker statis → PNG, stiker animasi → GIF, Sound Sticker → video MP4 bersuara yang tampil langsung di chat dan bisa di-reply dengan `.sac`. Gunakan `.toimg webm` untuk mempertahankan transparansi sebagai dokumen, atau `.toimg mp3` untuk audio saja).
  - **Stiker Bersuara (WhatsApp Beta Sound Sticker, maks. `10 detik`, WebP `< 500 KB`)**: `.ssound` untuk rasio utuh tanpa crop (`full` + padding transparan) dan `.ssoundc` untuk otomatis crop `1:1` tepat di tengah (`center`), mendukung **mode 2-langkah urutan bebas bolak-balik** serta penyaringan pesan ganda WhatsApp `[HD]` (`associatedChildMessage`).
  - **Pembuka Media View-Once / 1x Lihat (`.rvo`, `.vo`, `.buka`, `.rvo dm`)** lengkap dengan cache metadata RAM anti-*stripped mediaKey* untuk Foto, Video, dan Voice Note 1x lihat.
- **Moderasi & Utilitas Grup Whitelist Seimbang (`.groupinfo`, `.antilink`, `.welcome`, `.goodbye`, `.mute`, `.group`, `.hidetag`, `.tagall`, `.addmember`, `.kick`, `.linkgrup`, `.revokelink`, `.promote`, `.demote`, `.del`):**
  - Perlindungan **Anti-Link WA** otomatis, pasangan sapaan masuk & keluar grup (`.welcome` ↔ `.goodbye`), mode senyap member biasa (`.mute`), izin kirim pesan (`.group admin` atau `.group semua`) dan edit info grup (`.group lock/unlock`), pengumuman `.hidetag` & `.tagall`, manajemen anggota & tautan seimbang (`.addmember` ↔ `.kick`, `.linkgrup` ↔ `.revokelink`, `.promote` ↔ `.demote`), serta hapus pesan (`.del`).
- **AI Assistant, Vision & Utilitas Produktivitas (`.ai`, `.aimodel`, `.remind`, `.calc`, `.tr`):**
  - Berbasis SDK resmi `@google/genai` (`Interactions API` `v1`) dengan default `gemini-4-hydrogen`, mendukung percakapan berlanjut (*stateful multi-turn*), analisa foto/gambar (*Vision*), rangkuman pesan yang di-reply, dan pergantian model secara live (`.aimodel`).
  - **Pengingat Waktu Persisten WIB (`.remind`)**: Mendukung durasi relatif (`15m`, `1h30m`), jam WIB (`07:30`), maupun tanggal spesifik (`YYYY-MM-DD HH:mm`), tersimpan di SQLite sehingga tetap bertahan melewati restart bot.
  - **Kalkulator Ilmiah Aman (`.calc`)** (murni parser TypeScript tanpa `eval`) dan **Penerjemah Instan Stateless (`.tr`)**.
- **Hardening Server HP ARM64 24/7 (`AUTH_STORAGE=sqlite` & Deploy Kit):**
  - Mendukung penyimpanan sesi Baileys & Signal keys atomik di SQLite WAL terpisah (`./data/auth.db` via `pnpm auth:migrate`) untuk mencegah keausan flash memori HP (UFS/eMMC), lengkap dengan `systemd` unit, supervisor ringan chroot (`~2 MB` RAM), skrip sinkronisasi 1 perintah `./scripts/update-bot.sh`, dan panduan lengkap di [docs/ARM64-DEPLOY.md](docs/ARM64-DEPLOY.md).

## Persyaratan Sistem
- **Node.js** `>= 22.13.0`
- **pnpm** (atau `npm`)
- **System binaries:** `ffmpeg` (dengan `libwebp`, `libopus`, dan `libvpx-vp9` untuk WebM transparan) dan `yt-dlp`
- **Supervisor chroot:** GNU coreutils (`stdbuf` dan `head`) untuk rotasi log langsung pada 5 MiB.

## Cara Menjalankan
1. Install dependensi:
   ```bash
   pnpm install
   ```
2. Salin konfigurasi contoh lalu sesuaikan:
   ```bash
   cp .env.example .env
   ```
   Isi `OWNER_NUMBERS` dengan nomor WhatsApp Owner (format internasional tanpa `+`, misal `62812xxxxxxx`), dan isi `GEMINI_API_KEY` dari Google AI Studio untuk mengaktifkan fitur `.ai`.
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

## Lisensi
Proyek ini dirilis di bawah [MIT License](LICENSE).
