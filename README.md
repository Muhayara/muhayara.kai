# Muhayara.Kai (`wa-bot`)

Bot WhatsApp modular berbasis **TypeScript** dan **`@whiskeysockets/baileys` v7** (`7.1.0`). Bot utama berjalan di Ubuntu Server pada Azure VM. Pengembangan dan pengujian memakai Bot 2 di PC. Rencana server Android ARM64 ditunda.

[Fitur dan izin](PRD.md) · [Arsitektur](ARCHITECTURE.md) · [Deploy dan pemulihan](DEPLOY.md) · [Rencana aktif](tasks/PLAN.md) · [Progres](tasks/progress.md) · [Panduan agen](AGENTS.md)

## Dashboard pemantauan

Jalankan `pnpm dev` di terminal interaktif. Gunakan dua terminal bila ingin membuka kedua dashboard bersamaan.

| Pilihan | Dashboard | Alamat di laptop |
|---|---|---|
| 3 | Bot 2, membaca data lokal | [127.0.0.1:3848](http://127.0.0.1:3848) |
| 4 | Bot 1, tunnel SSH ke `muhayara-vm` | [127.0.0.1:3847](http://127.0.0.1:3847) |

Bot 1 juga mendukung [login Owner melalui Cloudflare Access](DEPLOY.md#login-owner-melalui-cloudflare-access) tanpa token kedua di domain. Akses SSH tetap memakai token lokal.

Pilihan 4 memerlukan layanan dashboard yang sudah berjalan di VPS. Kedua pilihan terpisah dari sesi WhatsApp. Tekan Ctrl+C untuk menutup dashboard lokal atau tunnel terkait. Lihat [panduan dashboard](DEPLOY.md#dashboard-web-opsional) untuk instalasi dan penggantian port Bot 2.

## Antrean dan reset AI

`.ai` memproses satu giliran per chat dengan maksimal tiga permintaan termasuk yang aktif. Gemini berbagi dua slot aktif dan delapan tempat total dengan terjemahan, ringkasan serta prompt foto. Foto `.ai` baru diunduh setelah mendapat giliran. `.ai reset` mengabaikan jawaban lama dan pekerjaan yang menunggu dari sesi itu. Permintaan yang telanjur terkirim ke provider masih mungkin menggunakan kuota. Chat lain tidak ikut direset. Saat Owner mencabut whitelist grup, bot menghapus referensi sesi AI lokal grup itu dalam transaksi yang sama. Respons yang terlambat diabaikan. Grup yang diberi akses kembali memulai percakapan baru.

Log operasional Pino menyamarkan identitas WhatsApp, alamat media sementara dan kredensial umum sebelum ditulis ke JSON atau pretty. Audit Owner tetap memakai identitas asli untuk pencarian dan ekspor.

## Fitur Aktif
- **Core Aman Anti-Ban & Whitelist Selektif (DM + Grup):** Login **QR Terminal** / **Pairing Code**, `markOnlineOnConnect: false` (offline saat idle), identitas dual `@s.whatsapp.net` + `@lid`, serta `ACCESS_MODE=whitelist`:
  - Owner mengelola `.wl`, `.whitelist`, penambahan nomor dan pencarian grup melalui DM. Untuk mengizinkan grup saat ini, kirim `.add` di grup tanpa argumen dan tanpa membalas pesan. Grup di luar daftar tetap senyap untuk perintah lain.
  - Ketika akses DM pengguna dicabut dalam mode whitelist, bot membatalkan pengingat DM yang menunggu, melepas antrean DM dan menghapus referensi sesi AI lokal. Akses grup yang sah tetap berjalan. Kiriman yang sudah diajukan ke WhatsApp tidak dapat ditarik kembali.
- **Database `node:sqlite` Bawaan Node.js (`>= 22.13.0`):** Mode WAL tanpa kompilasi C++ (`node-gyp`), dilengkapi tabel `profile_names` untuk menyimpan nama profil WhatsApp asli (`pushName` / `notify`) lintas LID ↔ PN.
- **Insiden command di DM Owner** (di luar mode self). Ketik `.errors` untuk 24 jam terakhir, `.errors 7d` untuk tren, atau `.errors mediafire` untuk satu command. Gunakan ID laporan pada `.errors E001` dan `.errors selesai E001`. Ambil ringkasan CSV lewat `.errors export 7d`. Insiden berulang dikelompokkan tanpa notifikasi otomatis.
- **Audit Log Standar Syslog/AAA & Auto Security Alert (`.logs`, `.logexport`):**
  - Laporan dan CSV hanya tersedia di DM Owner, termasuk lewat alias. Di grup, Owner mendapat petunjuk membuka DM. Anti-Link mencatat jenis tautan dan hasil penghapusan. Saat laporan dibaca, bot menyamarkan kode undangan di catatan lama tanpa mengubah SQLite.
  - Pencatatan terstruktur berbasis severity RFC 5424 (`info`, `warning`, `error`, `alert`), retensi otomatis 90 hari, laporan masalah 24 jam (`.logs stats`), ekspor dokumen `.csv` anti-Formula-Injection (`.logexport`), serta **notifikasi peringatan otomatis ke WA Owner** jika ada percobaan akses ilegal berulang (`5x / 10 menit`).
- **Health Check Operasional Menyeluruh (`.health`, `.health clean`):**
  - Memeriksa koneksi WA, `creds.json` / `auth.db`, integritas SQLite (`PRAGMA quick_check`), ketersediaan `yt-dlp` / `ffmpeg` / `ffprobe` + encoder (`libwebp`, `libwebp_anim`, `libopus`, `libmp3lame`), API keys, masa berlaku file cookie, antrean proses, pembersih file temp gantung, dan telemetri 24 jam.
  - `.health` dan `.health resources` membedakan ukuran berkas yang masih menunggu unggahan dari total media yang sedang dikirim atau menunggu konfirmasi. ACK tertunda menghitung pesan yang masih menunggu jawaban server WhatsApp, termasuk pengingat dan Gold.
  - `.health perf compress` menampilkan median dan P95 sejak pesan masuk untuk pemberitahuan persiapan, balasan pertama sesudah persiapan dan konfirmasi server atas hasil terakhir. Ganti `compress` dengan nama perintah lain. Notifikasi antrean dan reaksi tidak dihitung sebagai jawaban. Konfirmasi server tidak menunjukkan kapan pesan tampil di HP.
  - `.health backup` khusus Owner menampilkan usia snapshot terakhir yang lolos verifikasi, keberadaan dan kecocokan ukuran arsip lokal serta hasil unggahan Google Drive yang dicatat skrip. Pemeriksaan ini tidak membuka arsip atau menghubungi Drive. Status mulai tersedia setelah `scripts/backup-db.sh` versi terbaru berjalan. Skrip menulis `<DB_PATH>.backup-status.json` secara atomik. Pastikan penjadwal dan bot memakai lokasi database dan direktori backup yang sama. Skrip membaca variabel lingkungan proses, sehingga jalur khusus `DB_PATH` dan `BACKUP_DIR` perlu disetel juga di penjadwal. Default arsip ada di `data/backups/`.
  - `.health quota` khusus Owner menampilkan perkiraan permintaan CloudConvert, Groq, iLoveAPI dan Gemini untuk database bot ini, batas harian, HTTP 429 dan waktu tunggu. Penghitungan berganti hari pukul 00.00 WIB. Saldo aktual dan penggunaan oleh aplikasi atau bot lain perlu dicek di dashboard masing-masing.
  - `CLOUDCONVERT_DAILY_LIMIT`, `GROQ_DAILY_LIMIT`, `ILOVEAPI_DAILY_LIMIT` dan `GEMINI_DAILY_LIMIT` bersifat opsional. Nilai bawaan `0` hanya memantau. Angka positif membatasi jumlah upaya tugas API per hari. Satu job CloudConvert atau iLoveAPI dihitung satu kali meski ada beberapa langkah HTTP. Pemulihan sesi Gemini yang kedaluwarsa memerlukan permintaan tambahan. Upaya yang gagal tetap masuk hitungan karena penggunaan kredit tidak selalu bisa dipastikan.
  - SQLite mencegah pesan sama memicu tugas API yang sama selama 24 jam. Penanda berupa hash identitas pesan, tanpa isi media. Pesan baru tetap dihitung meskipun berkasnya sama. HTTP 429 mengaktifkan jeda sesuai Retry-After, dengan bawaan 60 detik.
  - `.health resources` khusus Owner menampilkan HEAD saat diperiksa, waktu build, RAM dan puncak seluruh cgroup layanan, swap, jumlah OOM kill, jeda event loop, antrean aktif dan menunggu, serta waktu tunggu median/P95. Jika cgroup v2 tidak tersedia, hanya RSS Node yang ditampilkan. Tanda ✓ pada kunci menunjukkan konfigurasi terisi. Bot tidak memakai kuota untuk pemeriksaan ini.
  - Bot menyimpan hasil pemeriksaan alat selama 60 detik. PDF lokal dan opsi `api` sama-sama membutuhkan worker Python dengan pikepdf dan Pillow untuk validasi. Groq Whisper membutuhkan FFmpeg dengan libopus dan filter audio.
  - Transkode dan validasi berat berbagi satu slot dengan lima tempat tunggu bergiliran antar-chat. Pada host atau cgroup hingga 1.536 MiB, transkode lokal dibatasi setara 1080p. Video unduhan yang tidak bisa dikonversi dapat dikirim sebagai dokumen bila sumbernya lolos pemeriksaan.
- **Multi-Platform Downloader Tanpa Watermark (11 Platform + Cari Lagu Instan):** Unduh langsung ke WhatsApp (streaming dari disk, file > 100 MB otomatis dikirim sebagai Dokumen WA) diperkuat **JereXD Multi-Account Pool (`jere_xd1` + `jere_xd2`)** dengan *round-robin*, *automatic failover*, dan **Universal Codec Normalizer** (auto-transcode `VP9`/`AV1`/`HEVC` → `H.264 + AAC + faststart`):
  - **TikTok** (`.tt`, `.tiktok`): Video HD tanpa watermark, foto slideshow, & ekstraksi audio MP3 (`.tt audio <link>`) via TikWM + JereXD + fallback `yt-dlp`
  - **Instagram** (`.ig`): Deteksi cerdas 3 jenis postingan (`Gambar Biasa`, `Gambar + Musik IG` otomatis dimux menjadi MP4 bersuara, dan `Video/Reels Bersuara`)
  - **YouTube & Cari Lagu** (`.yt`, `.yta`, `.play <judul lagu>`): Analisa resolusi interaktif (`360p`–`1080p` / `MP3`), unduh lagu instan dari judul via `.play`, dengan fallback JereXD + `yt-dlp`
  - **Facebook** (`.fb`), **Threads** (`.threads`), **Pinterest** (`.pin`), **CapCut** (`.capcut`), **Spotify** (`.spotify`), **SoundCloud** (`.soundcloud`), **Twitter / X** (`.x`), **Reddit** (`.reddit`)
  - **Auto-Detect & Statistik:** `.dl <link>` (mendeteksi ke-11 platform otomatis) dan `.mystats`
  - Untuk album TikTok dan Instagram, bot melaporkan nomor media yang gagal, belum dikonfirmasi, atau belum dikirim. Album yang terkena batas 15 foto TikTok juga ditandai parsial. Statistik bertambah sekali setelah seluruh hasil berhasil diproses dan dikonfirmasi server WhatsApp. Konfirmasi server belum menjamin media sudah tampil di HP.
- **Sticker Maker, Sound Sticker, Creative Tools & View-Once Opener (`.s`, `.sa`/`.ssound`, `.sac`/`.ssoundc`, `.wm`, `.smeme`, `.ttp`, `.qc`, `.toimg`, `.hd`, `.removebg`, `.rvo`):**
  - **Stiker Biasa & Animasi (`.s`):** default **Utuh Tanpa Crop (`full`)** (tambahkan `.s crop`, `.s atas`, atau `.s bawah` untuk 1:1), ukuran aman **`< 950 KB`** (di bawah batas 1 MB WA), default `24fps`, durasi mengikuti GIF/video hingga **`180 detik`**, mendukung argumen spesifik seperti `.s 30s 60fps` (otomatis menurunkan detail & FPS bila > 950 KB tanpa memotong durasi).
  - **Stiker Bersuara (WhatsApp Beta Sound Sticker — `.sa`/`.ssound` utuh & `.sac`/`.ssoundc` crop 1:1):** batas keras **`30 detik`** sesuai player audio WhatsApp, default **`24fps`**, ukuran **`< 950 KB`**, mendukung argumen spesifik seperti `.sa 25s 60fps`, mode 2-langkah urutan bebas bolak-balik, serta sinkronisasi loop A/V (`85 ms` pre-lead + `ANMF` lock).
  - **Ganti Identitas Tanpa Penurunan Kualitas (`.wm`, `.take`, `.swm`, `.steal`):** mengganti nama Pack & Author pada stiker statis, animasi, maupun Sound Sticker dengan menukar chunk `EXIF` secara langsung (0% re-encoding visual maupun audio).
  - **Stiker Kreatif (`.smeme`, `.ttp`, `.qc`):**
    - `.smeme <atas> | <bawah>`: tempel teks meme putih ber-outline hitam pada stiker yang sudah jadi maupun foto.
    - `.ttp <teks>`: stiker teks transparan 512×512.
    - `.qc [putih|gelap] <teks>`: stiker bubble chat WhatsApp otentik (lebar dinamis, jam sebaris, ekor bubble, foto profil WA asli, dan nama profil WA `pushName`/`notify`).
  - **AI Ultra HD & Penghapus Background (`.hd`, `.removebg`):** penjernih `2x` / `4x` Ultra HD (`.hd`, `.hd 4`) dan hapus background menjadi PNG transparan (`.removebg`) atau langsung Stiker WA transparan (`.removebg s`).
  - **Detail video stiker suara** — `.sac 64p 15fps` memulai pemrosesan pada detail 64 piksel dan maksimal 15 FPS. Kanvas akhir tetap 512 × 512. Video tanpa suara dapat digabung dengan audio pada langkah kedua. Video yang gagal diperiksa tidak disimpan sebagai draf.
  - **Info media (`.mediainfo`)** — Balas video, audio, voice note atau dokumen video/audio hingga 35 MB. Laporan menampilkan durasi, ukuran, bitrate total, codec dan detail audio. Untuk video, bot juga membaca resolusi tampilan, rotasi, rasio dan FPS. Tanda `—` berarti data tidak tersedia. Pengukuran berlaku untuk file yang diterima WhatsApp.
  - **Konversi Balik Cerdas (`.toimg`):** stiker statis → PNG, stiker animasi → GIF (dengan pemangkasan margin transparan otomatis), Sound Sticker → video MP4 bersuara inline (`.toimg webm` untuk WebM transparan, `.toimg mp3` untuk audio).
  - **Pembuka Media View-Once / 1x Lihat (`.rvo`, `.vo`, `.buka`, `.rvo dm`):** lengkap dengan cache metadata RAM anti-*stripped mediaKey* untuk Foto, Video, dan Voice Note 1x lihat.
- **Moderasi & Utilitas Grup Whitelist Seimbang (`.groupinfo`, `.antilink`, `.welcome`, `.goodbye`, `.mute`, `.group`, `.hidetag`, `.tagall`, `.addmember`, `.kick`, `.linkgrup`, `.revokelink`, `.promote`, `.demote`, `.del`):**
  - Perlindungan **Anti-Link WA**, sapaan masuk & keluar grup (`.welcome` ↔ `.goodbye`), mode senyap member biasa (`.mute`), izin kirim pesan (`.group admin` / `.group semua` / `.group close` / `.group open`) dan edit info grup (`.group lock/unlock`), `.hidetag` & `.tagall`, manajemen anggota & tautan seimbang, serta hapus pesan (`.del`).
- **AI Assistant, Vision & Utilitas Produktivitas (`.ai`, `.aimodel`, `.remind`, `.calc`, `.tr`):**
  - Berbasis `@google/genai` (`Interactions API` `v1`), mendukung percakapan berlanjut, analisa foto/gambar, dan pergantian model live (`.aimodel`).
  - Di grup, `.remind list` dan `.remind del <id>` hanya berlaku untuk pengingat milik pengirim di grup tersebut, termasuk jika pengirim adalah Owner. Lewat DM, pengguna dapat mengelola pengingat sendiri lintas chat. Hanya dari DM Owner dapat membatalkan pengingat pengguna lain. Pengingat yang sudah masuk tahap pengiriman tidak dapat dibatalkan.
  - Respons Gemini dibatasi 8 MiB saat diterima dan 8 MiB setelah dekompresi. Dekompresi asinkron membantu menjaga respons perintah lain saat dua permintaan AI aktif.
  - **Pengingat persisten WIB** — Contoh `.remind 1jam30menit Rapat` atau `.remind 07:30 Sarapan`. Tanggal spesifik harus valid. Bot menandai pengingat selesai setelah server WhatsApp mengonfirmasi ID pesan. Jika koneksi terputus sebelum pengiriman dimulai, pengingat tetap menunggu. Jika WhatsApp menolak pesan, bot dapat mencoba lagi selama masa toleransi 15 menit. Jika konfirmasi hilang setelah pengiriman dimulai, status `unconfirmed` dicatat tanpa pengiriman ulang otomatis untuk menghindari duplikat.
  - **Kalkulator Ilmiah Aman (`.calc`)** tanpa `eval`, dan **Penerjemah Instan (`.tr`)**.
- **Hardening Server 24/7 (`AUTH_STORAGE=sqlite`, Anti Restart-Loop, Backup Google Drive & Zero-Reboot Maintenance):**
  - Penyimpanan sesi Baileys & Signal keys atomik di SQLite WAL terpisah (`./data/auth.db` via `pnpm auth:migrate`).
  - Logout sesi tertaut (401) atau koneksi digantikan (440) dapat menghentikan proses dengan kode `42`. Unit systemd memakai `RestartPreventExitStatus=42` untuk mencegah restart berulang.
  - Skrip operasional siap pakai:
    - [Update Bot 1](DEPLOY.md#4-memperbarui-bot-1) — AI menyiapkan `release.json` di laptop. Setelah commit dan push, masuk dengan `ssh muhayara-vm` lalu jalankan `update wa-bot`. VPS memakai paket siap jalan tanpa pnpm.
    - `./scripts/backup-db.sh` — snapshot atomik `bot.db` (`VACUUM INTO`, aman saat bot hidup), verifikasi arsip sebelum rotasi 4 arsip lokal dan upload otomatis ke Google Drive via `rclone` (`gdrive:Backup-wabot/<hostname>`).
    - `./scripts/maintain-server.sh` — pemeliharaan mingguan otomatis tanpa reboot VPS (backup `bot.db` + `yt-dlp -U` + upgrade `ffmpeg`/`nodejs`/`fonts` saja). Jika unggahan Drive gagal setelah snapshot lokal terverifikasi, maintenance tetap lanjut. Arsip yang gagal diverifikasi tidak diunggah.
    - `./scripts/heartbeat.sh` — ping ke healthchecks.io tiap 5 menit (`HEALTHCHECK_PING_URL`), dengan status koneksi WhatsApp dari `wa-health.json` di direktori `DB_PATH`. Gunakan `WA_HEALTH_FILE` di konfigurasi cron jika service memakai jalur database khusus yang tidak ada di `.env`.
    - `deploy/journald/wa-bot-journal.conf` — batas log `journald` 200 MB agar disk tidak penuh.

### Kompresi CloudConvert, stiker Brat dan QR

Kelima command mengikuti whitelist. Stiker Brat dan QR diproses lokal. Semua varian `.compress` mengunggah file ke CloudConvert dan memakai kredit akun. Gunakan `.antrean` untuk melihat pekerjaan sendiri dan `.batal` untuk membatalkan yang masih menunggu.

| Perintah | Cara pakai |
|---|---|
| `.compress` | Balas foto atau video, atau tulis sebagai caption. Bot memberi tahu saat mulai, lalu menampilkan ukuran sebelum dan sesudah kompresi. Jika hasil tidak lebih kecil, bot hanya memberi tahu. |
| `.compress 24fps doc` | Opsi `24fps` membatasi FPS video yang lebih tinggi. Tanpa opsi ini, FPS sumber dipertahankan. Opsi `doc` bisa dipakai sendiri untuk menghindari kompresi ulang WhatsApp. |
| `.brat halo bro` | Stiker 512×512 dengan teks hitam rata kiri di atas latar putih. Maksimal 200 karakter. Bisa juga membalas pesan teks. |
| `.bratvid halo bro` | Teks rata kiri muncul kata demi kata di atas latar putih, maksimal 24 kata dan 200 karakter. Bisa juga membalas pesan teks. |
| `.qr halo bro` | Buat QR PNG dari teks atau pesan yang dibalas, maksimal 1.600 byte UTF-8. |
| `.scanqr` | Balas foto QR atau kirim foto dengan caption. Hasil dibalas sebagai teks di chat yang sama. Bot tidak membuka tautan, meminta pratinjau, atau menjalankan isi QR. Hindari memindai QR rahasia di grup. |

**Pengaturan CloudConvert untuk `.compress`**

1. Di [API Keys](https://cloudconvert.com/dashboard/api/v2/keys), pilih **Live** dan **Create API Key**. Beri nama sesuai bot. Centang hanya `task.read` dan `task.write` sesuai [izin Jobs API](https://cloudconvert.com/docs/api-reference/jobs).
2. Simpan token di `CLOUDCONVERT_API_KEY=` pada `.env` masing-masing host dan mulai ulang bot. Jangan salin token ke Git, log atau chat. Jika kunci kosong, kredit habis atau layanan gagal, bot tidak menjalankan kompresi lokal.
3. Balas media dengan `.compress` hanya jika diizinkan mengirim file asli beserta metadata ke pihak ketiga. Nama file unggahan disamarkan. Bot meminta penghapusan job setelah selesai atau gagal. Proses yang tidak menghemat ukuran tetap dapat memakai kredit. Pengguna whitelist berbagi kuota proyek.

Batas masuk 35 MB termasuk dokumen media. Foto JPG, PNG atau WebP statis hingga 24 megapiksel dikonversi ke JPEG, atau PNG sebagai dokumen untuk foto transparan. Video maksimal 10 menit dan 4K dikonversi ke MP4 H.264 CRF 28 preset medium dengan AAC 128 kbps bila ada audio. Sharp dan ffprobe tetap dibutuhkan untuk pemeriksaan lokal. Antrean CloudConvert terpisah menampung satu proses aktif dan maksimal lima pekerjaan menunggu. Waktu layanan dibatasi 330 detik. Pengiriman hasil ke WhatsApp menunggu konfirmasi. Perintah `.compresspdf` tetap memiliki pilihan lokal dan iLoveAPI.

### Pengolahan PDF lokal dan iLoveAPI

| Command | Cara pakai |
|---|---|
| `.pdf` | Balas satu foto JPG, PNG atau WebP statis. Foto ditempatkan utuh di halaman A4 potret atau lanskap, dengan area transparan berwarna putih. |
| `.mergepdf` | Balas tiap PDF sesuai urutan yang diinginkan. Gabungkan minimal 2 berkas dengan `.mergepdf selesai`. Teks tetap bisa disalin jika aslinya berupa teks. |
| `.compresspdf` | Balas satu PDF. Bot merapikan struktur data dan bila penghematannya kurang dari 10%, mencoba mengompresi ulang foto. Kualitas foto bisa berkurang. Hanya hasil yang lebih kecil yang dikirim. |

Untuk beberapa foto, ketik `.pdf mulai`, lalu balas tiap foto dengan `.pdf tambah`. Cek urutan dengan `.pdf status`, lalu kirim `.pdf selesai` atau `.pdf batal`. Alur yang sama berlaku untuk `.mergepdf mulai`, `.mergepdf tambah`, `.mergepdf status`, `.mergepdf selesai` dan `.mergepdf batal`. Tunggu konfirmasi tiap penambahan. Draf terpisah per pengguna, chat dan command, tersimpan selama 5 menit tanpa perubahan, serta hilang saat restart. Jika pengiriman belum terkonfirmasi, cek chat sebelum mengulangi `selesai`. Gunakan `.batal <id>` untuk pekerjaan yang masih mengantre.

Batas per proses 10 berkas, 30 MB total, 100 halaman dan 100 megapiksel (maksimal 24 megapiksel per gambar). PDF terenkripsi, bertanda tangan digital, formulir, lampiran dan aksi aktif yang terdeteksi ditolak. Secara bawaan semua berkas diproses lokal. Jika pemrosesan gagal, bot tidak mengunggah berkas secara otomatis.

**Cadangan iLoveAPI** — Isi `ILOVEPDF_PUBLIC_KEY` di `.env` dengan Public Key dari [proyek iLoveAPI](https://www.iloveapi.com/user/projects), lalu mulai ulang bot. Dependensi Python PDF tetap diperlukan untuk memeriksa masukan dan hasil.

| Perintah | Berkas yang diunggah ke iLoveAPI |
|---|---|
| `.compresspdf api` | Satu PDF, kompresi tingkat `recommended`. Cocok untuk hasil pindai jika ukuran lebih penting daripada resolusi. |
| `.pdf api` | Satu foto yang dibalas, dalam format JPEG tanpa EXIF. |
| `.pdf selesai api` | Semua foto dalam draf. Orientasi A4 mengikuti foto pertama. Gunakan opsi lokal untuk orientasi berbeda tiap halaman. |
| `.mergepdf selesai api` | Semua PDF dalam draf sesuai urutan penambahan. |

Opsi `api` memakai [kredit proyek](https://www.iloveapi.com/pricing) meskipun hasil kompresi tidak lebih kecil. Gunakan hanya untuk berkas yang diizinkan diunggah. Bot meminta penghapusan tugas di server setelah proses selesai atau gagal. Jika API gagal, ketik `.pdf selesai` atau `.mergepdf selesai` sebelum draf kedaluwarsa untuk melanjutkan secara lokal.

### Transkripsi, ringkasan YouTube dan prompt gambar

| Perintah | Pemrosesan |
|---|---|
| `.transcribe` | Balas VN, audio atau video. Bahasa Indonesia secara default. Gunakan `.transcribe en` atau `.transcribe auto` untuk bahasa lain. Groq Whisper, maksimal 35 MB dan 5 menit. Hasil dapat salah mengenali kata. |
| `.ytsummary <URL>` | Ambil subtitle video YouTube publik maksimal 60 menit. Dahulukan subtitle manual lalu otomatis. Teks hingga 24.000 karakter diringkas Gemini dalam bahasa Indonesia. |
| `.ytsummary transcript <URL>` | Ambil teks tanpa Gemini. Transkrip lebih dari 3.200 karakter dikirim sebagai TXT. |
| `.ytsummary audio <URL>` | Unduh audio publik maksimal 5 menit untuk ditranskripsi oleh Groq lalu ringkas dengan Gemini. Gunakan `.ytsummary transcript audio <URL>` untuk teks saja tanpa Gemini. |
| `.imgprompt` | Balas gambar untuk prompt bahasa Inggris. Bot mengirim JPEG tanpa EXIF dengan sisi terpanjang hingga 1.280 piksel ke Gemini. Hindari gambar sensitif. |

Kedua fitur Gemini memakai `GEMINI_API_KEY` dan kuota Gemini 3.5 Flash Lite dengan `store: false`. Sesi dan pilihan model `.ai` terpisah. Tidak menggunakan JereXD. Cache subtitle publik yang berhasil berlaku 5 menit. YouTube bisa membatasi akses meski video publik.

**Pengaturan Groq Whisper** — Buat kunci di [Groq Console](https://console.groq.com/keys), isi `GROQ_API_KEY` pada `.env` tiap host, lalu mulai ulang bot. Gunakan [Whisper Large V3 Turbo](https://console.groq.com/docs/speech-to-text) untuk transkripsi multibahasa. Jika kunci kosong, perintah audio memberi tahu sebelum mengunduh media. Subtitle biasa tetap berfungsi tanpa Groq.

Perintah `.transcribe`, `.ytsummary audio` dan `.ytsummary transcript audio` mengirim suara ke Groq. Gunakan hanya untuk rekaman yang diizinkan dikirim ke penyedia tersebut. FFmpeg lokal mengambil trek audio pertama, membuang video dan metadata asal, lalu menyiapkan Ogg Opus mono 32 kbps dari suara yang disampel ulang ke 16 kHz. Transkrip mode ringkasan juga diteruskan ke Gemini. Whisper lokal, model dan Python tidak diperlukan untuk transkripsi.

Antrean Groq menampung satu pekerjaan aktif dan maksimal lima menunggu dengan giliran per chat. Gunakan `.antrean` dan `.batal` saat menunggu. Bot menolak media tanpa suara atau lebih dari 5 menit, membatasi permintaan API hingga 60 detik dan mengikuti jeda HTTP 429. Permintaan tidak diulang otomatis. Hasil di atas 3.200 karakter dikirim sebagai TXT.

### Unduhan publik dan paket stiker

Gunakan perintah khusus berikut di WhatsApp. `.dl` tetap memakai daftar platform sebelumnya.

| Perintah | Cara pakai |
|---|---|
| `.ttsticker <URL video>` | Pilih Bagikan lalu Salin tautan di TikTok. Bot membaca maksimal tiga halaman komentar publik dan mencari stiker asli. Komentar teks dan foto biasa dilewati. |
| `.telesticker <URL paket>` | Baca paket `https://t.me/addstickers/NamaPaket` dengan token Telegram opsional. Mendukung WebP dan WebM. TGS dilewati. |
| `.telesticker api <URL paket>` | Baca daftar paket melalui JereXD tanpa token Telegram. |
| `.mediafire <URL>` | Unduh satu file publik sebagai dokumen. File besar dibagi otomatis hingga 32 bagian. Saat Cloudflare meminta verifikasi, bot memeriksa metadata resmi lalu mencoba Prexzy, DavidCyrilTech, BTCH dan terakhir JereXD jika kuncinya tersedia. Gunakan hanya untuk tautan yang boleh dibagikan ke pihak ketiga. |
| `.terabox <URL>` | Baca informasi resmi satu file publik, lalu unduh bila penyedia mengembalikan tautan langsung. |
| `.terabox api <URL>` | Izinkan JereXD menerima tautan berbagi publik jika TeraBox tidak mengembalikan tautan langsung. Ukuran hasil harus sama dengan metadata resmi. |

Setelah daftar stiker muncul, pilih misalnya `.ttsticker 1 3` atau `.telesticker 2`. Pilihan berlaku lima menit untuk pengirim di chat tersebut. Maksimal lima nomor unik per pengiriman, batas sumber 5 MB per stiker. Statistik bertambah satu kali bila semua kiriman terkonfirmasi. Saat gagal sebagian, periksa stiker terakhir sebelum mengulangi nomor yang tersisa.

Hanya opsi `api` pada kedua command di atas memakai kuota JereXD. Untuk menghindarinya pada paket Telegram, simpan token dari [BotFather](https://core.telegram.org/bots/features#botfather) sebagai `TELEGRAM_BOT_TOKEN` di `.env` lokal dan mulai ulang Bot 2. Bot hanya memanggil [getStickerSet](https://core.telegram.org/bots/api#getstickerset) dan [getFile](https://core.telegram.org/bots/api#getfile) beserta unduhan file. Tidak menjalankan polling, webhook atau mengirim pesan ke Telegram.

Gunakan hanya file publik yang tepercaya, tanpa sandi atau login. File mengikuti batas `MAX_MEDIA_MB`. Bot membatasi domain, menolak beberapa format berisiko dan memeriksa ukuran saat streaming. Pemeriksaan tersebut tidak menjamin isi arsip bebas malware.

### Urutan provider downloader

Tabel menunjukkan urutan awal. Setelah tiap jalur punya minimal lima hasil, bot dapat mengubah urutan di antara pilihan setara untuk YouTube publik, X, endpoint JereXD Instagram/Pinterest/Threads dan cadangan gratis MediaFire. Bot mencoba satu per satu. Kualitas, batas biaya dan prioritas cookie tetap berlaku. JereXD tetap terakhir untuk MediaFire.

`.health provider` menampilkan M/U/F/K untuk respons berhasil, URL atau berkas ditemukan, format sesuai dan pengiriman lengkap. Perbandingan panggilan JereXD per file terkonfirmasi dan byte HTTP yang dibuang hanya mencakup jalur yang terukur. Periksa dashboard provider untuk saldo sebenarnya.

`.dl` memilih jalur berdasarkan domain. Provider berkonfigurasi hanya dicoba jika API key, URL proxy, atau file cookie yang diperlukan tersedia.

| Command | Urutan utama → cadangan |
|---|---|
| `.ig` | JereXD `instagram` → JereXD `savefromins` → RapidAPI (Instagram Looter → Instagram Downloader → Post/Reels/Stories Downloader) → yt-dlp publik bila media belum didapat → Instagram V1 dengan cookie → yt-dlp dengan cookie bila media belum didapat |
| `.tt` | TikWM → JereXD → yt-dlp publik → yt-dlp dengan cookie |
| `.yt`, `.yta` | yt-dlp publik → JereXD (`ytmp4` untuk video, `play` untuk audio) → yt-dlp dengan cookie. Analisis pilihan resolusi menggunakan yt-dlp publik lalu yt-dlp dengan cookie. |
| `.x` | FxTwitter → VxTwitter → yt-dlp |
| `.reddit` | JSON Reddit publik → proxy Cloudflare Worker bila dikonfigurasi → yt-dlp → JSON Reddit dengan cookie |
| `.fb` | yt-dlp → JereXD `facebook` |
| `.threads` | JereXD `threadsv2` → `sssthreads` → `threads` → yt-dlp |
| `.pin` | JereXD `pin` → `pinterest-downloader` → yt-dlp |
| `.capcut` | yt-dlp → JereXD `capcut` |
| `.spotify <link>` | JereXD `spotify` |
| `.soundcloud` | yt-dlp (ekstrak audio) |
| `.play`, `.spotify <judul>` | JereXD `play` → yt-dlp `ytsearch1` |

Untuk `.yt <link>`, permintaan bersamaan dengan ID video publik yang sama dapat berbagi pencarian kualitas jika tidak ada cookie YouTube dan parameter tautan sesuai daftar yang diizinkan. Setiap pengguna tetap memilih sendiri di chat asal. Pencarian metadata memiliki antrean terpisah dari unduhan, dengan jumlah proses aktif mengikuti `DOWNLOAD_CONCURRENCY` hingga maksimal dua. Hingga lima video lain dapat mengantre, dengan satu tempat disisakan untuk chat lain. Setiap pencarian menerima maksimal 64 pemohon. Gunakan `.antrean` dan `.batal <id>` saat menunggu. Ketik `.yt 0` tanpa mengutip pesan untuk membatalkan pencarian kualitas atau menu aktif di chat tersebut. Memulai pencarian baru juga melepas permintaan lama milikmu. Jika pemesan terakhir batal, bot langsung melepas slot tunggu atau menghentikan proses metadata yang sudah berjalan. Pencarian grup lain dan unduhan media yang sudah berjalan tetap lanjut.

Untuk TikTok, lookup TikWM dibatasi 4,5 detik dan lookup JereXD 7 detik untuk seluruh key. Jika metadata TikWM menunjukkan durasi minimal 2 menit, bot mencoba versi H.264 publik hingga 15 detik sebelum mengunduh versi HD. Versi H.264 harus lolos pemeriksaan dimensi, durasi, dan audio. Jika percobaan itu gagal, bot kembali ke urutan unduhan biasa, termasuk versi standar jika HD gagal.

Untuk foto Instagram, bot menyimpan foto pertama yang berhasil diunduh sambil mencari URL musik dari provider berikutnya. Jika audionya berhasil diambil, satu foto dikirim bersama MP4 bersuara, sedangkan carousel foto dikirim bersama audio.

### Album parsial dan berkas sementara

Jika laporan album TikTok atau Instagram menawarkan tiket, pengirim asli dapat mengetik `.ulang <kode>` untuk semua nomor yang ditawarkan atau `.ulang <kode> 2` untuk nomor 2. Tiket hanya berlaku di chat asal selama maksimal lima menit, sekali per item. Jika pengiriman berhenti di tengah, nomor yang belum sempat diajukan tetap tersedia memakai kode dan tenggat semula. Bot mengunduh ulang nomor tersebut dari CDN saat diminta. Hasil sukses, penolakan eksplisit saat pengulangan, kegagalan unduh saat pengulangan dan kiriman dengan konfirmasi tidak pasti tidak ditawarkan lagi. Bot memakai kembali tautan CDN yang tersedia tanpa memanggil API pencari lagi. Tautan bisa kedaluwarsa lebih cepat. Restart dan pencabutan akses grup membatalkan tiket. Statistik bertambah sekali ketika seluruh album terkonfirmasi.

`.health resources` memperlihatkan byte yang dipesan dan puncak berkas saat mengunduh, menormalisasi dan menunggu pengiriman. Downloader membatasi gabungan unduhan HTTP album, MediaFire, TeraBox dan berkas paket stiker hingga 256 MiB. Berkas tetap dihitung selama menunggu konfirmasi WhatsApp. Slot jaringan dapat dipakai pekerjaan lain setelah transfer selesai. Satu dokumen besar dapat memakai batas `MAX_MEDIA_MB` saat sendirian. Hasil alat eksternal diperiksa saat berganti tahap sehingga angka ini tidak mencakup semua penulisan sementara di sistem operasi.

**Cadangan MediaFire** hanya menerima tautan berbasis ID publik yang sudah diverifikasi, tanpa nama berkas atau parameter sesi. Bot mengambil isi file dari CDN MediaFire dan memeriksa ukuran serta SHA-256 terhadap metadata resmi. Bot berhenti jika domain atau ID file tidak cocok. Jika semua provider gagal menemukan URL unduhan, coba buka tautan asli di browser.

**MediaFire berukuran besar** memakai bagian sebesar 128 MiB atau `MAX_MEDIA_MB` jika lebih kecil. Maksimum 32 bagian (hingga 4 GiB). Bot memproses satu transfer besar sekaligus dan membutuhkan CDN yang mendukung HTTP Range. Tiap bagian dihapus setelah pengiriman sebelum mengunduh bagian selanjutnya. Sediakan ruang sementara untuk satu bagian, salinan terenkripsi Baileys dan cadangan 64 MiB. Pembagian tetap memakai kuota jaringan untuk seluruh file.

Simpan semua bagian `.001`, `.002` dan seterusnya di folder yang sama tanpa mengganti nama. Setelah lengkap, pilih `.001` di 7-Zip File Manager lalu **File → Combine files**. Bot memeriksa SHA-256 seluruh file sebelum mengirim bagian terakhir. Gunakan `.antrean` di chat asal untuk melihat tahap, bagian terkonfirmasi dan estimasi setelah dua bagian selesai.

**Melanjutkan MediaFire.** Jika bot menawarkan `.mediafire lanjut <kode>`, simpan bagian yang sudah diterima dan gunakan kode di chat asal dalam 15 menit. Hanya pengirim permintaan awal yang dapat memakainya. Kode sekali pakai hilang saat restart atau akses dicabut. Jika konfirmasi kiriman tidak pasti, cek chat dahulu. Jika file berubah atau hash salah, jangan gabungkan bagian lama dengan yang baru.

**Permintaan bersamaan.** Dokumen MediaFire tunggal dari tautan publik identik bisa memakai satu unduhan jika metadata publik dan SHA-256 terverifikasi. Tautan dengan parameter privat, dokumen tanpa verifikasi dan transfer banyak bagian tetap terpisah. Pengiriman WhatsApp dan pembatalan tetap per peminta.

Draf suara `.ssound` dan `.sac` berbagi batas 120 MiB dan 200 draf. Satu chat dapat menyimpan hingga 60 MiB dan 50 draf. Jika batas terlampaui, bot menolak draf baru dan mempertahankan draf sebelumnya. Batas ini berlaku untuk draf tersimpan, terpisah dari media yang sedang diproses. Pencabutan akses melepas draf PDF dan suara, pilihan video YouTube serta daftar paket stiker di chat tersebut. Berkas yang masih dipakai dibersihkan setelah prosesnya berakhir.

### Versi layanan dan akses backup

Backup memakai `flock` (util-linux) dan `timeout` (GNU coreutils). Satu proses memegang kunci per database hingga rotasi dan unggahan selesai. Kode keluar 75 berarti ada backup yang sedang berjalan. Maintenance yang bertabrakan berhenti dan perlu dijalankan lagi setelah backup selesai. Batas waktu unggah Drive 35 detik. Jika terlampaui, periksa `.health backup` dan Drive sebelum mencoba lagi.

Jalankan `pnpm build` setelah memperbarui kode. Di mode produksi, `.health resources` membandingkan HEAD Git dengan identitas build di disk dan build yang dimuat proses. Jika HEAD berbeda, build ulang. Jika proses masih memakai build lama, restart layanan setelah build berhasil. Identitas commit tidak mendeteksi perubahan lokal yang belum di-commit.

Jalankan backup dan rclone sebagai pengguna layanan. Akun ini harus dapat memperbarui `rclone.conf` (600) di direktori rclone (700). Jika memakai cron root, ikuti [migrasi maintenance Bot 1](DEPLOY.md#migrasi-cron-root-bot-1). Skrip maintenance beralih ke pengguna unit untuk backup, sedangkan `backup-db.sh` menolak eksekusi langsung oleh root. Uji `.backup` dan `.health backup` dari DM Owner, lalu cocokkan arsip di Drive.

### Memeriksa arsip backup

```bash
node scripts/verify-backup.mjs ~/Downloads/bot-YYYYMMDD-HHMMSS.db.gz
```

Skrip membaca satu arsip gzip, membuka salinan SQLite sementara dalam mode baca saja, dan melaporkan integritas database serta jumlah data whitelist, pengaturan grup, dan pengingat. Verifikasi juga memeriksa kolom wajib dan menjalankan kueri baca aplikasi, termasuk ketika tabel pengingat kosong. Versi lama tanpa `settings_json` memakai pengaturan grup bawaan saat diverifikasi. Jika verifikasi mingguan gagal, arsip lokal sebelumnya tetap tersimpan dan unggahan Drive dibatalkan. Salinan dibersihkan setelah pemeriksaan. Status keluar `0` berarti pemeriksaan lulus.

## Persyaratan Sistem
- **Node.js** `>= 22.13.0`
- **pnpm** (atau `npm`)
- **System binaries:** `ffmpeg` (dengan `libwebp`, `libopus`, `libvpx-vp9`, `libx264`, `libmp3lame`, `drawtext`), `ffprobe` dan `yt-dlp`
- **Font sistem (untuk `.smeme`, `.ttp`, `.qc`, `.brat`, `.bratvid`):** `fonts-dejavu-core` & `fonts-liberation` (Ubuntu/Debian) atau `noto-fonts` & `ttf-liberation` (Arch Linux)
- **Opsional:** `rclone` untuk unggahan backup ke Google Drive. Lihat [prasyarat Azure](DEPLOY.md#2-instalasi-baru).

- **PDF** membutuhkan Python 3.11+ di Linux, pikepdf dan Pillow. Pasang di `.venv` pada root proyek sesuai petunjuk berikut.
- [Gold untuk WhatsApp](gold/README.md) opsional. Pemantau Threads dan Bluesky memakai Python 3.11+ di Linux, dependensi dari `requirements.txt`, serta Chromium Playwright untuk Threads. Dependensi bot Node.js ada di `package.json` dan `pnpm-lock.yaml`.

## Cara Menjalankan
1. Install dependensi:
   ```bash
   pnpm install
   python3 -m venv .venv
   .venv/bin/python -m pip install -r requirements-pdf.txt
   ```
   Jalankan langkah Python untuk fitur dan tes PDF pada tiap host. Sertakan `scripts/pdf-worker.py` saat menjalankan hasil build. Lingkungan `gold/.venv` tetap terpisah.
2. Untuk instalasi baru, salin konfigurasi contoh bila file tujuan belum ada.
   ```bash
   umask 077 && test ! -e .env && cp .env.example .env
   ```
   Isi `OWNER_NUMBERS` dengan nomor WhatsApp Owner dalam format internasional tanpa `+`. Untuk Bot 2, gunakan [jalur data dan sesi khusus PC](DEPLOY.md#identitas-serta-penyimpanan).
3. Verifikasi & jalankan:
   ```bash
   pnpm typecheck
   pnpm test
   pnpm build
   pnpm dev
   ```

Untuk login dengan `WA_AUTH_METHOD=pairing`, jalankan bot di terminal interaktif saat pertama kali menautkan akun. Masukkan kode dari terminal di menu **Perangkat tertaut** pada HP bot. Setelah sesi tersimpan, bot bisa dijalankan kembali lewat layanan seperti `systemd`.

## Pemeriksaan sebelum commit

Jalankan `node scripts/check-secrets.mjs` untuk memeriksa folder kerja. Setelah
`git add`, periksa indeks dengan `node scripts/check-secrets.mjs --staged`.
Skrip memeriksa nama file privat, pola kredensial umum dan nilai sensitif dari
`.env` lokal tanpa mencetak nilainya. Hasilnya hanya berlaku untuk versi yang
diperiksa. Tinjau perubahan sebelum commit.

## Scripts
- `pnpm dev` — Menu interaktif bot dan dashboard. Tanpa terminal interaktif, langsung menjalankan bot biasa.
- `pnpm build` — Kompilasi TypeScript ke `dist/`
- `pnpm start` — Menjalankan hasil build produksi (`node dist/index.js`)
- `pnpm typecheck` — Pemeriksaan tipe TypeScript ketat (`tsc --noEmit`)
- `pnpm test` — Menjalankan unit & integration test (`vitest run`)
- `pnpm auth:migrate` — Migrasi sesi MultiFile (`./data/auth`) ke SQLite WAL (`./data/auth.db`)

## Lisensi
Proyek ini dirilis di bawah [MIT License](LICENSE).
