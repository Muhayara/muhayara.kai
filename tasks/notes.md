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
- `.s` / `.sticker`: foto, GIF, atau video pendek (maks. `8 detik`) → stiker WebP 512×512 (`<= 100 KB` statis / `<= 500 KB` animasi) dengan injeksi metadata RIFF EXIF (`STICKER_PACK_NAME` & `STICKER_AUTHOR` atau kustom `Pack | Author`).
- `.toimg` (alias `.topng`, `.togif`, `.tovid`, `.tomp3`):
  - Stiker statis → Gambar **PNG**.
  - Stiker animasi tanpa suara → **GIF WhatsApp** (`gifPlayback: true`, full `ANMF` RGBA delta canvas compositor).
  - Stiker bersuara (*Sound Sticker*) → **Video MP4 ringan bersuara**, atau **file `.mp3`** dengan `.toimg mp3` / `.tomp3`.
- `.ssound` / `.stikersound` / `.sa`: membuat **WhatsApp Beta Sound Sticker** berdurasi maksimal **`9.9 detik`** (`MAX_SOUND_DURATION_SEC = 9.9`), encode WebP + Opus paralel, dan stanza `relayMessage` bertipe `<message type="media">` + `<enc mediatype="sticker">` tanpa retry delay.

### 6. AI Assistant & Vision Terbaru + Optimasi IPv4 Keep-Alive (`src/services/ai/` & `src/commands/ai/`)
- Menggunakan `@google/genai` (`^3.5.0`) **Interactions API (`v1`)** dengan custom **IPv4 Keep-Alive HTTP Fetch** (`ipv4-fetch.ts`) + `dns.setDefaultResultOrder("ipv4first")` agar bebas dari delay IPv6 blackhole di Linux.
- `.ai` / `.tanya`: percakapan berlanjut (*stateful*), Vision gambar/stiker, konteks reply, serta `.ai reset`.
- `.aimodel`: mendukung `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-flash-latest`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemma-4-31b-it`, `gemma-4-26b-a4b-it`, pengaturan `.aimodel think <level>`, serta preset kilat `.aimodel fast` (`gemini-3.5-flash-lite` + `minimal`).

### 7. Shortcut Tambah Whitelist Cepat `.add` (`src/commands/owner/add.ts`)
- `.add <nomor_target> [catatan]` khusus Owner: otomatis menormalisasi format lokal `08xx` → `628xx`, format spasi/strip `+62 812-...`, maupun reply pesan user, lengkap dengan resolusi LID otomatis dan pencatatan AAA Audit Log.

---

## 📋 Rencana Tahap Berikutnya (Menunggu Konfirmasi Eksekusi)

### A. Rencana Pembuka & Pengunduh Foto / Video View-Once (`1x Lihat`)
Tujuan: Membuka dan mengunduh ulang media **View-Once (1x Lihat)** di WhatsApp menjadi foto/video/audio normal yang bisa dilihat berkali-kali dan disimpan ke galeri.

1. **Arsitektur & Penanganan Jebakan Protokol Baileys v7:**
   - **Deteksi 3 Format Protobuf View-Once WA:**
     1. Wrapper klasik & V2: `viewOnceMessage`, `viewOnceMessageV2`, dan `viewOnceMessageV2Extension` (VN/Audio 1x lihat).
     2. Format langsung WA terbaru di `quotedMessage`: `imageMessage`, `videoMessage`, atau `audioMessage` dengan properti `viewOnce === true`.
     3. **Antisipasi *Stripped MediaKey* pada Quote WA Terbaru:** Banyak versi WhatsApp Android/iOS sengaja menghapus `mediaKey` dan `directPath` di dalam `contextInfo.quotedMessage` saat pesan View-Once sudah dibuka atau ketika di-*reply*.
        - **Solusi Hemat RAM & 0 Disk Idle:** Saat pesan masuk melewati `ConnectionManager` (`messages.upsert`), jika terdeteksi mengandung pesan View-Once, simpan objek metadata protobuf-nya saja ke `LRUCache<msgId, proto.IMessage>` di memori (maks. `500` entri, TTL `60 menit`, hanya ~0.5 KB/pesan di RAM, **tanpa** download file sebelum diminta). Saat command dijalankan dengan me-*reply* pesan View-Once tersebut, bot mencocokkan `contextInfo.stanzaId` ke cache untuk memulihkan `mediaKey` & `directPath` utuh.
2. **Desain Command (`1 Command = 1 File` → `src/commands/media/rvo.ts`):**
   - **Nama Command & Alias:** `.rvo` (alias: `.vo`, `.viewonce`, `.buka`).
   - **Cara Pakai:**
     - *Reply* pesan Foto/Video/VN 1x lihat dengan `.rvo` (atau `.buka`) → bot mengunduh stream terenkripsi ke `data/tmp/`, mengirimkannya kembali sebagai Foto / Video / Audio normal beserta *caption* aslinya, lalu menghapus file temp di blok `finally`.
     - **Mode Kirim ke Chat Pribadi (`.rvo p` / `.rvo dm`):** Mengirim hasil media langsung ke DM pribadi peminta/Owner (sangat berguna saat kelak dipakai di grup pada Slice 2 agar tidak terlihat anggota grup lain).
3. **Keamanan, Batas Ukuran & Audit AAA:**
   - Batas unduhan masuk: maks. `35 MB` (streaming ke disk, aman untuk RAM Android ARM64).
   - Dicatat di `audit_logs` dengan `action: "VIEW_ONCE"` (hanya mencatat jenis media `image`/`video`/`audio` & ukuran byte tanpa menyimpan konten sensitif).
4. **Keputusan yang Perlu Dikonfirmasi User Sebelum Dieksekusi:**
   - **Hak Akses `.rvo` / `.buka`:** Dikunci **khusus Owner saja** (`permission: "owner"`), atau boleh dipakai **User Whitelist** juga (`permission: "whitelist"`)?
   - **Nama Trigger Favorit:** Apakah setuju utama `.rvo` dengan alias `.vo` dan `.buka`?

---

### B. Rencana Slice 2 — Dukungan Grup Whitelist & Perintah `.add <nama grup>`
Tujuan: Membuka akses bot secara selektif hanya ke grup WhatsApp yang diizinkan Owner, menggunakan perintah `.add` yang sama secara cerdas.

1. **Skema Database (`BotDatabase` — `src/services/db/store.ts`):**
   - Tabel baru `whitelisted_groups`:
     - `jid TEXT PRIMARY KEY` (format `120363xxxxxx@g.us`)
     - `name TEXT NOT NULL` (nama subjek grup terakhir saat ditambahkan/diperbarui)
     - `note TEXT NOT NULL DEFAULT ''`
     - `added_by TEXT NOT NULL`
     - `created_at INTEGER NOT NULL`
2. **Filter Keamanan Grup Anti-Ban (`IntakeFilter` & `CommandRouter`):**
   - Jika pesan berasal dari `@g.us`:
     - Hanya grup yang `chatId`-nya terdaftar di `whitelisted_groups` yang boleh lanjut ke `CommandRouter` (kecuali Owner mengetik `.add` langsung di dalam grup tersebut untuk mendaftarkannya!).
     - Grup asing yang belum di-whitelist **diabaikan 100% secara senyap** (tanpa balasan error dan tanpa typing indicator).
   - Di dalam grup yang sudah di-whitelist: anggota grup tersebut dapat memakai command kategori umum/downloader/stiker/AI sesuai kebijakan grup, sedangkan command admin tetap terkunci Owner.
3. **Alur Cerdas Perintah `.add` pada Slice 2 (`src/commands/owner/add.ts`):**
   - **`.add 62812xxx` / `.add 0812xxx`** → terdeteksi sebagai nomor telepon → masuk ke `whitelisted_users`.
   - **`.add` (tanpa argumen, diketik Owner langsung di dalam grup)** → otomatis mendaftarkan JID & nama grup tersebut ke `whitelisted_groups`.
   - **`.add <nama grup>` (diketik Owner dari DM maupun grup, mis. `.add Keluarga Besar` atau `.add Tim NOC`)**:
     1. Bot memanggil daftar grup yang diikuti bot (`sock.groupFetchAllParticipating()`, di-cache singkat 60 detik agar hemat query ke server WA).
     2. Mencari kecocokan nama grup secara *case-insensitive*:
        - Prioritas 1: **Exact match** (sama persis) → langsung tambahkan ke `whitelisted_groups`.
        - Prioritas 2: **Partial/substring match** → jika hanya **1 grup** yang cocok, langsung tambahkan; jika ada **lebih dari 1 grup** dengan nama mirip, bot menampilkan daftar kandidat beserta namanya agar Owner bisa memperjelas nama grup tanpa salah whitelist grup.
   - Dilengkapi dukungan hapus grup via `.wl del <nama grup>` dan tampilan daftar grup aktif di `.wl list` & `.info`.

---

## ⏸️ Ditunda Sesuai Arahan User (Deferred)

### 1. Role Bertingkat & Kuota Download Dinamis
- **Alasan ditunda:** Pemakai bot saat ini masih sedikit (di bawah 50 orang / masih hitungan jari), sehingga proteksi `ACCESS_MODE=whitelist` + cooldown + anti-spam + AAA Audit Log sudah sangat mencukupi.

---

## 🌐 Blueprint Kandidat Lainnya: Network Engineer Toolkit (Opsional)

Seluruh fitur dirancang **100% tanpa eksekusi shell bebas (`exec`)** (murni perhitungan bitwise TypeScript, modul `node:dns/promises`, `node:tls`, dan `fetch` terproteksi anti-SSRF):
1. **`.ipcalc <ip/prefix>` & `.vlsm <network/prefix> <daftar_host...>`** — Kalkulator CIDR & VLSM instan.
2. **`.dns <domain> [tipe]`** — Multi-record DNS (`A`, `AAAA`, `CNAME`, `MX`, `NS`, `TXT`, `SOA`, `PTR`) + perbandingan resolver.
3. **`.ssl <domain>`** — Inspeksi masa berlaku & SAN sertifikat TLS/SSL.
4. **`.headers <url>`** — Inspeksi HTTP response & *Security Headers* anti-SSRF.
5. **`.mac <alamat_mac>` & `.port <nomor>`** — OUI Vendor Lookup & kamus port TCP/UDP.
