# Catatan Rencana Perubahan (`wa-bot`)

> **Aturan:** File ini menyimpan seluruh rencana perubahan atau ide fitur baru sebelum dieksekusi ke kode. Eksekusi hanya dilakukan setelah user meninjau dan menyetujui item di bawah ini.

---

## ✅ Selesai Dieksekusi (Menunggu Verifikasi CLI & Live WA)

### 1. Pembaruan Command `!info` (`src/commands/general/info.ts`)
- **Status:** `SELESAI DIIMPLEMENTASIKAN`
- Mencakup seluruh **18 poin terkunci** (Bot & Koneksi + hitung reconnect, Uptime Bot & Uptime Perangkat, Command Aktif, Top 5 Command Stats, User Owner/Whitelist & Mapping JID, Runtime + PID, RAM Bot, CPU Bot, Event Loop Lag, Hostname, OS & Kernel, CPU Perangkat + Load Avg, RAM Perangkat, Baterai laptop/Android, serta Identitas Pemanggil).
- Dikunci khusus **Owner & Whitelist** (`!ctx.isOwner && !ctx.isWhitelisted` ditolak meskipun mode akses diubah) dan **tanpa** informasi sisa storage/disk.

### 2. Porting Multi-Platform Downloader dari `muhayara_kai_bot` (`src/services/downloader/` & `src/commands/downloader/`)
- **Status:** `SELESAI DIIMPLEMENTASIKAN`
- Command baru (1 perintah = 1 file): `.dl`, `.ig`, `.yt`, `.yta`, `.x`, `.reddit`, `.mystats` (mendukung kirim link langsung maupun *reply* ke pesan berisi link, maks 5 link per pesan).
- Mekanisme yang dibawa & diperkuat dari bot Telegram:
  - **Instagram:** Cascade 3 provider RapidAPI + *Meta Anycast CDN fallback* (`scontent.cdninstagram.com`) + fallback langsung `yt-dlp`.
  - **YouTube:** Analisa interaktif daftar resolusi + estimasi ukuran (`360p`/`480p`/`720p`/`1080p`/`Audio MP3`, berlaku 10 menit via `.yt <link>` → `.yt <nomor>`) maupun mode cepat 1 langkah (`.yt 720 <link>`, `.yta <link>`), fallback `player_client` saat HTTP 403, dan **langsung dikirim ke WhatsApp tanpa Gofile** (`MAX_MEDIA_MB=200`, > 100 MB otomatis dikirim sebagai Dokumen WA).
  - **Twitter/X:** FixTweet API gratis (video bitrate tertinggi, multi-foto, GIF animasi `gifPlayback: true`) + fallback `yt-dlp`.
  - **Reddit:** JSON langsung (`old.reddit.com`, opsional `reddit_cookies.json` & Cloudflare Worker `REDDIT_PROXY_URL`), merge video+audio `v.redd.it` via `ffmpeg`, galeri foto, RedGIFs/eksternal, + fallback `yt-dlp`.
  - **Keamanan & RAM ARM64:** Anti-SSRF DNS IP privat/loopback di setiap redirect, streaming file langsung dari disk via `Sender.mediaQueue`, dan auto-hapus folder temp per job di blok `finally`.

---

## 📋 Kandidat Fitur Berikutnya (BELUM Dieksekusi — Menunggu Pilihan User)

### A. Fitur dari Bot Telegram (`muhayara_kai_bot`) yang Cocok Dipasang ke WA
1. **Smart Home Lokal Tuya / Bardi (`.lampu` — Khusus Owner):**
   - Porting dari `smarthome.py`: kontrol lampu pintar Bardi/Tuya langsung lewat protokol LAN lokal (On/Off, Mode `white`/`colour`, Brightness `1–100%`, Warna Hex `#RRGGBB` → HSV) tanpa cloud pihak ketiga. Sangat pas saat nanti bot jalan 24/7 di HP Android di Wi-Fi rumah.
2. **Audit Log Standar Syslog/AAA + Auto Security Alert (`.logs`, `.logexport` — Khusus Owner):**
   - Porting dari `audit_service.py`: tabel `audit_logs` di SQLite (retensi otomatis 90 hari), filter (`denied`, `error`, `dl`, `limit`, `security`, `today`, `user`), export ke file `.csv` langsung ke chat WA (aman dari CSV Injection), dan notifikasi otomatis ke WA Owner jika ada user mencoba akses perintah Owner 5x/10 menit.
3. **Role Bertingkat, Kuota Download Dinamis, Ban & Maintenance (`.ban`, `.unban`, `.userinfo`, `.maintenance`, `.setlimit`, `.myid`, `.globalstats`):**
   - Porting sistem kuota per 10 menit (`special`, `member`, `user`), `/ban` (kirim 1x info blokir lalu diam permanen demi anti-ban), dan `/maintenance on [pesan]` (maks 1 balasan/menit per user).
4. **Health Check Operasional & Temp Sweeper (`.health` — Khusus Owner):**
   - Cek kesiapan binary `yt-dlp` & `ffmpeg`, ketersediaan file cookie (`youtube_cookies.txt`, `reddit_cookies.json`, `ig_cookies.txt`), status `RAPIDAPI_KEY`, rasio sukses/gagal download 24 jam, dan bersih-bersih file temp tua.
5. **YouTube Playlist Downloader versi Aman WA (`.ytpl`):**
   - Porting fitur playlist MP3/video dengan **batas aman khusus WhatsApp** (maks 5–10 lagu per sekali jalan dengan jeda antrean, bukan 100 lagu sekaligus agar tidak memicu deteksi spam WA).
6. **Info Kontak Owner (`.contacts`):**
   - Menampilkan info kontak dari `.env` (`CONTACT_NAME`, `CONTACT_GITHUB`, `CONTACT_INSTAGRAM`, `CONTACT_EMAIL`).

> ⚠️ **Fitur Bot Telegram yang SENGAJA DITOLAK untuk WA:**  
> **`/broadcast` (Kirim pesan massal ke seluruh user):** Aman di Bot API resmi Telegram, tetapi di WhatsApp Web/Baileys merupakan pemicu utama **banned permanen** dari Meta.

---

### B. Rekomendasi Fitur Tambahan Khas WhatsApp & Network Engineering
1. **TikTok / Pinterest Tanpa Watermark di `.dl` & `.tt`:** Menambah domain `tiktok.com` (`vt.tiktok.com` / `vm.tiktok.com`) ke `DownloaderService` yang sudah ada.
2. **Slice 2 — Dukungan Grup Whitelist & Moderasi Ringan:** Mengizinkan bot di grup pilihan tertentu (`!wlgrup add`), `antilink`, `muted`, `hidetag`/`tagall`.
3. **Sticker Maker Cepat (`.s` / `.sticker` & `.toimg`):** Ubah foto/GIF/video pendek jadi stiker WhatsApp WebP animasi (`ffmpeg` `libwebp_anim` + metadata pack `Muhayara.Kai`).
4. **AI Assistant & Vision (`.ai` / `.tanya`):** Integrasi `@google/genai` (`gemini-2.5-flash`) untuk tanya jawab teks maupun analisa gambar yang di-reply.
5. **Reminder / Pengingat Pribadi (`.remind`):** Pengingat berbasis SQLite + `croner` yang tahan restart.
6. **Network Engineer Toolkit (`.ipcalc`, `.dns`, `.headers`):** Kalkulator subnetting IPv4 CIDR/VLSM instan di chat + DNS lookup aman (tanpa eksekusi shell bebas) untuk menunjang kuliah/praktikum jaringan.
