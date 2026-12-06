# Catatan Rencana Perubahan (`wa-bot`)

> **Aturan:** File ini menyimpan seluruh histori eksekusi fitur serta rencana ide berikutnya sebelum dieksekusi ke kode.

---

## ✅ Selesai Dieksekusi

### 1. Pembaruan Command `!info` (`src/commands/general/info.ts`)
- Mencakup seluruh **18 poin terkunci**, dikunci khusus **Owner & Whitelist**, dan tidak menampilkan informasi sisa storage/disk host.

### 2. Multi-Platform Downloader Tanpa Gofile (`src/services/downloader/` & `src/commands/downloader/`)
- Command aktif (1 perintah = 1 file): `.dl`, `.tt`, `.ig`, `.yt`, `.yta`, `.x`, `.reddit`, `.mystats`.
- Termasuk **TikTok Tanpa Watermark** (`.tt` / `.tiktok` untuk video HD, foto slideshow, dan `.tt audio <link>` untuk MP3 + fallback `yt-dlp`).
- Pengiriman langsung ke WhatsApp hingga `MAX_MEDIA_MB` (default `200 MB`; di atas `100 MB` otomatis dikirim sebagai Dokumen WA).

### 3. Audit Log Standar Syslog/AAA + Auto Security Alert (`src/services/audit/` & `src/commands/owner/`)
- Tabel `audit_logs` di SQLite (retensi otomatis 90 hari), severity RFC 5424 (`info`, `warning`, `error`, `alert`), redaksi otomatis field sensitif & sanitasi URL ke nama domain saja.
- `.logs` (filter `stats`, `all`, `error`, `denied`, `security`, `dl`, `ai`, `sticker`, `admin`, `system`, `today`, `user <nomor>`).
- `.logexport` (ekspor laporan `.csv` langsung ke dokumen WA, aman dari *CSV Formula Injection*).
- **Auto Security Alert:** notifikasi WhatsApp otomatis ke Owner jika ada pelaku ditolak `>= 5x` dalam `10 menit` (dengan cooldown `30 menit` per pelaku).

### 4. Operational Health Check Menyeluruh (`src/services/health/` & `src/commands/owner/health.ts`)
- `.health` memeriksa 7 subsistem: koneksi WA & `creds.json`, integritas SQLite (`PRAGMA quick_check`) + ukuran DB/WAL + jumlah baris seluruh tabel, versi `yt-dlp`/`ffmpeg`/`ffprobe` + encoder (`libwebp`, `libwebp_anim`, `libopus`, `libmp3lame`), status API keys (`GEMINI_API_KEY`, `RAPIDAPI_KEY`, `REDDIT_PROXY_URL`), masa kedaluwarsa file cookie, antrean proses + *event loop lag* + file temp gantung, serta telemetri 24 jam.
- `.health clean` membersihkan file temp gantung (`> 30 menit`) secara aman.

### 5. Sticker Maker & WhatsApp Beta Sound Sticker (`src/services/media/` & `src/commands/media/`)
- `.s` / `.sticker`: foto, GIF, atau video pendek → stiker WebP 512×512 (`<= 100 KB` statis / `<= 500 KB` animasi) dengan injeksi metadata RIFF EXIF (`STICKER_PACK_NAME` & `STICKER_AUTHOR` atau kustom `Pack | Author`).
- `.toimg`: konversi stiker statis maupun animasi ke gambar PNG (sekaligus mengekstrak file audio jika yang di-reply adalah Sound Sticker).
- `.ssound` / `.stikersound` / `.sa`: membuat **WhatsApp Beta Sound Sticker** (protobuf `audioStickerMessage` field 134 + embedded `AudioMessage` Ogg Opus 48 kHz mono pada field 26 `StickerMessage`), mendukung 1 langkah dari video pendek, 1 langkah dari gambar + reply VN, maupun 2 langkah bertahap (stiker + audio terpisah).

### 6. AI Assistant & Vision Terbaru (`src/services/ai/` & `src/commands/ai/`)
- Menggunakan `@google/genai` (`^3.5.0`) **Interactions API (`v1`)** dengan model default `gemini-4-hydrogen`.
- `.ai` / `.tanya`: percakapan berlanjut (*stateful* via `previous_interaction_id` di tabel `ai_sessions`), Vision gambar/stiker yang dikirim atau di-reply, konteks pesan teks yang di-reply, serta `.ai reset`.
- `.aimodel`: menampilkan katalog model terbaru (`gemini-4-hydrogen`, `gemini-4-argon`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemma-4-31b-it`, `gemma-4-26b-a4b-it`) dan pergantian model live oleh Owner.

---

## ⏸️ Ditunda Sesuai Arahan User (Deferred)

### 1. Role Bertingkat & Kuota Download Dinamis
- **Alasan ditunda:** Pemakai bot saat ini masih sedikit (di bawah 50 orang / masih hitungan jari), sehingga proteksi `ACCESS_MODE=whitelist` + cooldown + anti-spam + AAA Audit Log sudah sangat mencukupi tanpa kerumitan kuota bertingkat.

### 2. Slice 2 — Dukungan Grup Whitelist & Moderasi Ringan
- Akan dikerjakan ketika user siap membuka akses bot ke grup pilihan (`!wlgrup`).

---

## 🌐 Blueprint Kandidat Berikutnya: Network Engineer Toolkit (Menunggu Persetujuan User)

Seluruh fitur di bawah dirancang **100% tanpa eksekusi shell bebas (`exec`)** (murni perhitungan bitwise TypeScript, modul `node:dns/promises`, `node:tls`, dan `fetch` terproteksi anti-SSRF):

1. **`.ipcalc <ip/prefix>` & `.vlsm <network/prefix> <daftar_host...>` (Kalkulator CIDR & VLSM Instan):**
   - **CIDR:** menghitung Network Address, Broadcast, Netmask, Wildcard Mask (untuk ACL Cisco/MikroTik), First–Last Usable Host, Total Host, Tipe IP (RFC 1918 Private / CGNAT / Public / Link-Local), dan representasi biner oktet.
   - **VLSM:** mengurutkan kebutuhan host dari terbesar ke terkecil secara otomatis, mengalokasikan blok subnet paling efisien tanpa tumpang-tindih (*overlap*), dan menampilkan sisa ruang IP yang belum terpakai.
2. **`.dns <domain> [tipe]` (Multi-Record DNS & Resolver Checker):**
   - Query `A`, `AAAA`, `CNAME`, `MX`, `NS`, `TXT` (SPF/DMARC), `SOA`, dan *Reverse DNS (`PTR`)* jika input berupa IP, lengkap dengan waktu respons (ms) dan perbandingan resolver (mis. Cloudflare `1.1.1.1` vs Google `8.8.8.8` via DoH/UDP untuk cek propagasi).
3. **`.ssl <domain>` (TLS/SSL Certificate Inspector):**
   - Mengecek masa berlaku sertifikat TLS (sisa hari sebelum expired), Issuer (Let's Encrypt / Cloudflare / DigiCert), Subject Alternative Names (SAN), dan versi protokol TLS (`TLSv1.3`).
4. **`.headers <url>` (HTTP Security & Server Header Inspector):**
   - Mengecek status HTTP, waktu respons (TTFB), server/CDN (`cloudflare`, `nginx`), serta kelengkapan *Security Headers* (`Strict-Transport-Security`, `CSP`, `X-Frame-Options`) dengan proteksi penuh anti-SSRF.
5. **`.mac <alamat_mac>` & `.port <nomor>` (OUI Vendor Lookup & Referensi Port/Protokol):**
   - Identifikasi vendor perangkat jaringan (Cisco, MikroTik/RouterBOARD, Ubiquiti, TP-Link, Apple, Intel, dll.) dari 3 oktet awal MAC Address secara lokal + kamus port TCP/UDP standar.
