# Operasi Muhayara.Kai di Azure

Panduan untuk operator **Bot 1** pada Ubuntu 24.04 LTS, dengan direktori kerja `/opt/wa-bot` dan unit `wa-bot.service`. Contoh menggambarkan konfigurasi proyek. Periksa nilai efektif pada host sebelum menjalankan perintah.

| Kebutuhan | Mulai di sini |
|---|---|
| Update rutin Bot 1 | [Pintasan update](#4-memperbarui-bot-1) |
| VPS baru atau sesi baru | [Persiapan](#2-instalasi-baru) lalu [konfigurasi dan penautan](#3-konfigurasi-dan-penautan) |
| Backup dan pengawasan | [Operasi rutin](#5-backup-dan-pemantauan) |
| Rilis bermasalah atau data rusak | [Pemulihan](#6-pemulihan) dan [diagnosis](#7-penanganan-gangguan) |

**Aturan operasi.** Contoh memakai Bash. Jalankan satu baris per langkah dalam sesi yang sama dan hentikan bila hasil tidak sesuai. Gunakan akun Linux pemilik aplikasi untuk Git, pnpm, Python, rclone dan penautan. Pakai hak administratif hanya untuk operasi sistem. Jangan salin sesi, data atau seluruh `.env` PC ke produksi. Panduan ini tidak memulai, menghentikan atau memperbarui layanan pribadi Bot 3 secara terpisah.

## 1. Pemeriksaan awal

Untuk instalasi yang sudah ada, cek identitas proses dan batas unit tanpa menampilkan isi environment.

```bash
systemctl show wa-bot.service -p User -p WorkingDirectory -p ExecStart -p FragmentPath -p DropInPaths -p MemoryMax -p ActiveState -p ExecMainStatus
cd /opt/wa-bot && id -un && git status --short --branch && git rev-parse HEAD
free -h && swapon --show && df -h /opt/wa-bot
```

- [Template Bot 1](deploy/systemd/wa-bot.service) mencantumkan `User=kai`. Gunakan akun yang benar pada host. Pengguna yang menjalankan bot harus dapat membaca konfigurasi, menjalankan biner dan menulis data miliknya. Jangan menimpa unit aktif dengan template mentah.
- [Unit Bot 3](deploy/systemd/wa-bot-self.service) memakai `DOTENV_CONFIG_PATH=/opt/wa-bot/.env.self`. Kedua template berbagi checkout, `node_modules`, `.venv`, skrip dan `dist/`. Menargetkan restart Bot 1 saja masih mengubah file yang dapat dimuat Bot 3. Jika harus terisolasi sepenuhnya, siapkan checkout dan direktori kerja terpisah sebelum rilis.
- Profil acuan VM memiliki dua vCPU, RAM sekitar 887 MiB, swap 4 GiB dan disk 29 GB. Batas kedua unit 768 MiB dan 512 MiB jika dijumlahkan melampaui RAM fisik. Hindari build berbarengan dengan unduhan besar atau konversi. Cek ruang untuk dependensi, file sementara serta arsip.
- Pastikan tidak ada perubahan lokal yang belum ditinjau. Jangan menjalankan `git clean`, mereset working tree atau menyalin folder data dari instans lain untuk menyelesaikan konflik.

## 2. Instalasi baru

### Sistem dan repository

Contoh di bawah mengasumsikan akun layanan `muhayara` sudah ada dan operator dapat menjalankan perintah administrasi. Sesuaikan jika nama akun berbeda. Gunakan langkah pembuatan direktori hanya pada instalasi kosong.

```bash
sudo apt-get update && sudo apt-get install -y git ca-certificates curl ffmpeg fonts-dejavu-core fonts-liberation python3 python3-venv util-linux gzip rclone
sudo install -d -m 0750 -o muhayara -g "$(id -gn muhayara)" /opt/wa-bot
```

Sebagai pemilik aplikasi, gunakan URL clone tepercaya tanpa token tertanam dan pilih revisi yang sudah diuji di PC.

```bash
read -r -p 'URL Git proyek: ' REPO_URL && git clone --branch main "$REPO_URL" /opt/wa-bot
cd /opt/wa-bot && git rev-parse HEAD
```

Pasang Node.js **minimal 22.13.0** sesuai [package.json](package.json). Pastikan biner unit mendukung [SQLite bawaan Node](https://nodejs.org/api/sqlite.html). Gunakan [pnpm](https://pnpm.io/installation) yang kompatibel dengan [lockfile](pnpm-lock.yaml) dan [aturan build workspace](pnpm-workspace.yaml). Sediakan [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) pada PATH layanan. Instalasi yang hanya aktif di shell interaktif dapat tidak terbaca oleh systemd.

```bash
command -v node pnpm yt-dlp ffmpeg ffprobe python3 flock
node --version && /usr/bin/node --version && pnpm --version && python3 --version && yt-dlp --version
/usr/bin/node --disable-warning=ExperimentalWarning -e "require('node:sqlite')"
ffprobe -version | head -n 1
ffmpeg -hide_banner -encoders 2>/dev/null | grep -E 'libwebp|libopus|libx264|libvpx-vp9|libmp3lame'
ffmpeg -hide_banner -filters 2>/dev/null | grep -w drawtext
```

Periksa setiap encoder yang dibutuhkan. Jika Node berada di lokasi lain, sesuaikan `ExecStart` dan semua contoh yang memakai `/usr/bin/node`. Pastikan proses anak, cron dan shell memakai versi yang kompatibel.

### Dependensi aplikasi

Khusus penyediaan host baru oleh operator. Siapkan dependensi runtime yang kompatibel dengan host sebelum memasang paket dari commit yang sama. Jalankan pada checkout baru tanpa dist lama.

```bash
python3 -m venv .venv && .venv/bin/python -m pip install -r requirements-pdf.txt
.venv/bin/python -I -c 'import pikepdf, PIL'
node --input-type=module -e "import {unpack} from './scripts/release.mjs'; import {execFileSync} from 'node:child_process'; unpack('release.json','dist',execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim())"
test -s dist/index.js && test -s dist/build-info.json && test -r scripts/pdf-worker.py
```

Gunakan Python 3.11+ dengan [dependensi PDF](requirements-pdf.txt). Pertahankan [worker PDF](scripts/pdf-worker.py), skrip operasi dan dependensi runtime pada host. Menyalin `dist/` saja tidak mencukupi. Pemantau [Gold](gold/README.md) punya lingkungan terpisah. Tidak perlu memasang browser dan dependensi Gold untuk layanan WA biasa.

## 3. Konfigurasi dan penautan

### Identitas serta penyimpanan

Mulai dari [.env.example](.env.example) **hanya bila belum ada konfigurasi**. Jangan memublikasikan QR, kode penautan, isi file, cookie, sesi atau log lengkap.

```bash
cd /opt/wa-bot && umask 077 && test ! -e .env && cp .env.example .env
chmod 600 .env && install -d -m 0700 data data/backups data/cookies
```

Edit `.env` secara privat. Gunakan tabel ini untuk mengecek perbedaan dengan PC, termasuk nilai contoh yang belum sesuai produksi. Parser ada di [env.ts](src/config/env.ts).

| Pengaturan | Bot 1 di VPS | Bot 2 di PC |
|---|---|---|
| `ACCESS_MODE`, `DM_ONLY` | `whitelist`, `true` | `whitelist`, sesuai skenario uji |
| `OWNER_NUMBERS` | Minimal satu nomor Owner valid, 8–16 digit per entri, pisahkan dengan koma | Owner uji |
| `WA_AUTH_METHOD`, `WA_BROWSER_PROFILE` | Profil proyek `qr`, `android` | Sesuaikan metode penautan nomor uji |
| `DB_PATH` | `./data/bot.db` | `./data/dev/bot.db` |
| `AUTH_STORAGE` | `sqlite` | `file` atau `sqlite` terpisah |
| `AUTH_DIR` | `./data/auth` | `./data/dev/auth` |
| `AUTH_DB_PATH` | `./data/auth.db` | `./data/dev/auth.db` |
| `COOKIES_DIR` | `./data/cookies` | `./data/dev/cookies` |
| `BACKUP_DIR` | `./data/backups` | `./data/dev/backups` |
| `BACKUP_RCLONE_REMOTE` | Folder Drive khusus Bot 1 | Tujuan khusus uji jika diaktifkan |

Mengganti `PAIRING_NUMBER` saja tidak memindahkan sesi yang sudah tertaut. `DM_ONLY=true` tetap membolehkan grup whitelist. `ENABLED_COMMANDS` kosong tidak menyaring perintah. Untuk Bot 3, pertahankan [.env.self.example](.env.self.example) sebagai acuan terpisah dengan mode `self`, profil `web`, `DM_ONLY=false` dan jalur `data-self/`. Jangan arahkan sesi atau backup pribadi ke `data/`.

### Opsi per fitur

| Variabel | Kapan dibutuhkan |
|---|---|
| `BOT_NAME`, `PREFIXES`, `LOG_LEVEL` | Nama, daftar prefiks dipisah koma dan tingkat log. Hindari debug berkepanjangan di produksi. |
| `DOWNLOAD_CONCURRENCY`, `MAX_MEDIA_MB` | Mulai dari 1 unduhan aktif dan batas 200 MB. Rentang konfigurasi 1–4 dan 5–2000. Periksa sumber daya sebelum menaikkan. |
| `ENABLE_SOUND_STICKER`, `SOUND_STICKER_MAX_SEC`, `SOUND_STICKER_MAX_KB`, `SOUND_STICKER_MAX_FPS` | Nilai bawaan `true`, `30`, `950`, `24`. Label stiker melalui `STICKER_PACK_NAME` dan `STICKER_AUTHOR`. |
| `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_THINKING_LEVEL`, `GEMINI_TIMEOUT_MS` | Fitur Gemini. Pertahankan model yang didukung [klien AI](src/services/ai/ai-service.ts). |
| `GROQ_API_KEY`, `CLOUDCONVERT_API_KEY`, `ILOVEPDF_PUBLIC_KEY` | Transkripsi, kompresi gambar/video dan PDF dengan opsi API. Jalur PDF lokal tetap membutuhkan Python. |
| `GROQ_DAILY_LIMIT`, `CLOUDCONVERT_DAILY_LIMIT`, `ILOVEAPI_DAILY_LIMIT`, `GEMINI_DAILY_LIMIT` | `0` memantau tanpa memblokir berdasarkan batas lokal. Kuota eksternal tetap berlaku. |
| `JEREXD_API_KEYS`, `RAPIDAPI_KEY`, `TELEGRAM_BOT_TOKEN`, `REDDIT_PROXY_URL`, `REDDIT_PROXY_SECRET` | Hanya untuk jalur provider terkait. Simpan kredensial di luar Git. |
| `GOLD_SOCKET`, `GOLD_GROUP_JID`, `GOLD_COMMUNITY_JID` | Opsional. Biarkan socket tidak diatur bila Gold tidak dipakai. Jika aktif, kedua tujuan wajib valid dan berbeda. |
| `HEALTHCHECK_PING_URL`, `BACKUP_KEEP_COUNT`, `RCLONE_CONFIG` | Heartbeat, retensi snapshot dan lokasi konfigurasi rclone. Perhatikan perbedaan antara lingkungan aplikasi dan cron di bagian 5. |

Uji parser hasil build tanpa membuka sesi. Ini memeriksa format konfigurasi, belum memeriksa hak akses atau validitas kunci di provider.

```bash
/usr/bin/node --input-type=module -e "import {parseEnv} from './dist/config/env.js'; parseEnv(); console.log('Konfigurasi valid')"
```

**Privasi dokumen.** `.redact` memakai [worker lokal](scripts/redact-worker.py) dan [paket tambahan](requirements-redact.txt). Setelah `update wa-bot`, gunakan lingkungan Python PDF yang sama. Untuk Ubuntu, jalankan tiap baris berikut sekali di host yang menjalankan fitur. Gunakan akun pemilik lingkungan virtual untuk pip. Pada laptop pengujian, gunakan direktori proyek lokal dan paket Tesseract beserta data bahasa Inggris dari sistem setempat.

```bash
cd /opt/wa-bot && .venv/bin/python -m pip install --only-binary=:all: -r requirements-pdf.txt -r requirements-redact.txt
sudo apt-get update && sudo apt-get install -y tesseract-ocr tesseract-ocr-eng
cd /opt/wa-bot && .venv/bin/python -I -c "import cv2, pypdfium2, pikepdf, PIL" && tesseract --list-langs
```

Pastikan `eng` tersedia. Jika OCR gagal, bot memperingatkan bahwa pemeriksaan tidak lengkap. Jika modul Python belum tersedia, perintah memberi pesan ke pengguna dan tidak mengunggah berkas ke penyedia lain. Tidak perlu API key atau migrasi. Sertakan `redact` bila `ENABLED_COMMANDS` membatasi daftar perintah. Uji lewat DM dengan foto sintetis dan `.redact cek`, lalu verifikasi hasil [penutupan area](PRD.md#menyamarkan-data-pribadi). Untuk menonaktifkan, keluarkan `redact` dari daftar izin yang sudah digunakan dan mulai ulang layanan. Pertahankan paket PDF yang dipakai bersama.

**Pemindaian struk.** `.receipt api` menggunakan `GEMINI_API_KEY` dan kuota `GEMINI_DAILY_LIMIT` yang sama dengan analisis Gemini. Bila memakai daftar `ENABLED_COMMANDS`, sertakan `receipt` di Bot 1 dan Bot 2. Mode self tidak mendaftarkannya. Gunakan paket rilis laptop dan prosedur update biasa. Tidak ada OCR lokal, paket tambahan atau migrasi. Uji panduan lewat `.receipt` tanpa biaya. Untuk uji API yang disetujui, gunakan satu foto sintetis di DM dan periksa `.health quota`. [Cara membaca struk](PRD.md#membaca-struk).

### Penautan pertama dan aktivasi unit

1. Pastikan tidak ada proses lain memakai sesi yang sama. Jika unit sudah aktif dengan sesi yang valid, lewati penautan. Untuk migrasi penyimpanan lama lihat bagian 7.
2. Jalankan di terminal privat sebagai akun layanan dari direktori kerja. Profil proyek memakai QR. Jika memilih `WA_AUTH_METHOD=pairing`, isi `PAIRING_NUMBER` untuk akun bot, gunakan TTY dan perhatikan bahwa kombinasi pairing dengan profil Android memakai profil web.
3. Di HP akun bot, buka **Perangkat tertaut → Tautkan perangkat**. Selesaikan penautan, tunggu koneksi siap, lalu tekan Ctrl+C dan tunggu proses berhenti sepenuhnya. Hindari QR atau kode masuk ke jurnal layanan.

```bash
cd /opt/wa-bot && NODE_ENV=production TZ=Asia/Jakarta NODE_OPTIONS=--max-old-space-size=256 /usr/bin/node --disable-warning=ExperimentalWarning dist/index.js
```

Pada instalasi baru, pasang unit setelah memeriksa `User`, `WorkingDirectory` dan `ExecStart`. Contoh di bawah menjaga unit yang sudah ada agar tidak tertimpa. Edit salinan sistem dengan `sudoedit` sebelum mengaktifkan layanan.

```bash
test ! -e /etc/systemd/system/wa-bot.service && sudo install -m 0644 deploy/systemd/wa-bot.service /etc/systemd/system/wa-bot.service
sudoedit /etc/systemd/system/wa-bot.service
sudo systemd-analyze verify /etc/systemd/system/wa-bot.service && sudo systemctl daemon-reload
systemctl show wa-bot.service -p User -p WorkingDirectory -p ExecStart -p MemoryMax
sudo systemctl enable --now wa-bot.service
```

Adaptive Resource Guard aktif otomatis untuk Bot 1 dan Bot 2 dalam mode whitelist. Tidak ada variabel, paket atau unit baru. Semua opsi `.health` hanya berjalan di DM Owner. Sesudah update, periksa `.health resources` di DM Owner atau **Layanan → Antrean saat ini** di dashboard. Jika pembatasan bertahan, lihat alasan RAM host, RAM layanan, CPU atau event loop. Bandingkan dengan swap, OOM dan beban layanan lain. Pemulihan perlu tiga sampel lebih sehat per tingkat, sekitar 15 detik. [Ambang dan cara kerja](ARCHITECTURE.md#adaptive-resource-guard) menjelaskan perbedaannya dengan indikator `.info`. Pemantauan berkala masih dapat melewatkan lonjakan singkat.

Di `.health resources`, bandingkan RAM server dengan `.info` pada waktu yang sama. RSS Node hanya mencakup proses bot. RAM layanan aktif mengurangi cache berkas tidak aktif dari total cgroup. Guard memakai RAM aktif, sedangkan puncak cgroup mencakup cache.

Template mengatur produksi, zona waktu Asia/Jakarta, heap lama V8 256 MiB, batas unit 768 MiB dan waktu stop 15 detik. Heap hanya sebagian dari total memori. Lanjutkan ke pemeriksaan sesudah rilis di bagian berikut.

## 4. Memperbarui Bot 1

**Alur rutin di VPS Muhayara.** AI menjalankan pnpm di laptop selama pengembangan, termasuk build terakhir yang menghasilkan `release.json`. Sertakan paket bila berubah saat git add, commit dan push. Setelah pekerjaan panjang selesai, masuk dari laptop.

```bash
ssh muhayara-vm
```

Di sesi SSH baru, jalankan perintah yang sudah tersedia di Bash.

```bash
update wa-bot
```

Perintah ini menjalankan `~/update-wa`. [Updater](scripts/update-bot.mjs) memeriksa layanan aktif, akun dan branch main bersih, mengambil versi GitHub, melewati rilis yang sama dan membuat backup sebelum maju ke commit baru. Backup lokal wajib berhasil. Gangguan Drive menghasilkan peringatan. Setelah memeriksa paket dan konfigurasi, updater me-restart Bot 1 dan dashboard jika aktif. Cek `.ping` di DM Owner. Bot 3 tidak direstart. Perhatikan [checkout bersama](#1-pemeriksaan-awal).

**Saat pertama memasang pemeriksaan autentikasi.** Proses update memakai skrip yang dimuat sebelum Git diperbarui. Jalankan `update wa-bot` sekali lagi setelah pemasangan pertama untuk memeriksa dashboard aktif dengan skrip baru. Pada rilis yang sama pemeriksaan ini tidak membuat backup, memasang ulang atau me-restart layanan. Jika gagal, ikuti [pemeriksaan Access](#login-owner-melalui-cloudflare-access). Rilis berikutnya memeriksa autentikasi langsung saat aktivasi.

Tidak ada pnpm dalam update rutin. Perubahan manifest, lockfile, workspace, `.env.example`, kebutuhan Python, unit systemd atau [generasi data](deploy/rollback-generation) menghentikan updater sebelum merge. Build lama harus mempunyai `dist/build-info.json` yang memuat SHA dan berkas masuk untuk layanan aktif.

### Rollback otomatis

**Transisi pertama.** Perintah yang memasang fitur ini masih menjalankan updater lama yang dimuat sebelum Git mengambil kode baru. Periksa hasil pemasangan pertama lewat langkah di bawah. Perlindungan otomatis berlaku mulai pemanggilan berikutnya. Tidak perlu memasang unit, cron atau variabel lingkungan baru.

1. Biarkan sesi SSH terbuka sampai proses selesai. Setelah backup, updater memeriksa paket, konfigurasi dan kompatibilitas dasar SQLite pada database sintetis. Bila validasi gagal setelah merge, checkout dikembalikan tanpa restart.
2. Setelah restart, updater memberi waktu sekitar 30 detik untuk mendapat heartbeat baru dengan versi yang sesuai dan memeriksa PID layanan. Kondisi siap harus bertahan minimal lima detik. Jika dashboard semula aktif, halaman lokal `http://127.0.0.1:3847/` harus memberi HTML 200. Updater juga memeriksa penolakan anonim 401, kesiapan autentikasi dan penolakan 403 untuk permintaan bertanda tunnel tanpa JWT. Kegagalan berkelanjutan memicu rollback. Pemeriksaan lokal tidak menguji DNS, OTP atau kebijakan Cloudflare di internet. Status WhatsApp yang masih menyambung menghasilkan peringatan. Periksa `.ping` melalui DM.
3. Bila aktivasi gagal, updater mencoba mengembalikan `dist/` beserta penanda aslinya dan HEAD lokal sebelum update. Setelah kandidat terpasang, updater me-restart layanan yang sama dan memverifikasi versi lama sekali. Kode keluar tetap 1. Pada **Layanan → Riwayat rilis**, lihat tahap gagal dan label pemulihan. Setelah **Versi lama pulih**, perbaiki rilis di laptop dan push sebelum mengulangi `update wa-bot`. Target yang gagal tetap ada di GitHub.
4. Jika muncul **Periksa rollback**, hentikan percobaan update. Cek `git status --short --branch`, bandingkan HEAD dengan build dan periksa layanan sesuai [pemeriksaan sesudah rilis](#pemeriksaan-sesudah-rilis). Pertahankan perubahan lokal dan lokasi build lama yang dilaporkan. Gunakan [pemulihan manual](#mengembalikan-versi-aplikasi) bila perlu.

**Batas perlindungan.** Rollback hanya mencakup perubahan aplikasi oleh updater. Git yang berubah selama update, penghentian paksa, listrik padam, kerusakan disk atau kegagalan setelah pemeriksaan selesai dapat memerlukan pemulihan manual. Database, sesi, `.env`, cron dan konfigurasi sistem tidak dikembalikan. Bot 3 tidak di-restart, tetapi tetap berbagi checkout. Perubahan yang memutus kompatibilitas data wajib menaikkan angka di `deploy/rollback-generation` dan menyertakan prosedur migrasi khusus. Jangan melewati pengaman generasi dengan merge manual biasa.

**Khusus pemasangan awal.** Di host lain, jalankan `./scripts/update-bot.sh --setup` dari checkout yang sudah berfungsi dengan cron root sesuai bagian 5. Pintasannya `~/update-wa`. Fungsi Bash `update wa-bot` khusus VPS Muhayara. Pengaturan cron memerlukan persetujuan operator. Host Muhayara sudah memiliki pintasan. Pada transisi dari `ad3366e`, pintasan memakai salinan updater di `~/.local/share/wa-bot-updater` sampai modul rilis masuk checkout. Selanjutnya ia meneruskan panggilan ke skrip repo.

### Sebelum rilis di PC

1. Cek nomor dan path Bot 2, kemudian jalankan verifikasi dari [aturan proyek](AGENTS.md). Jalankan `pnpm install` jika `package.json` berubah. Sinkronkan juga dependensi PDF bila berkas persyaratannya berubah.
2. Gunakan perintah berikut satu per satu, dengan hasil sukses untuk setiap pemeriksaan.

```bash
pnpm typecheck
pnpm test
pnpm build
node scripts/check-secrets.mjs
git status --short
```

3. Jalankan `pnpm dev` pada Bot 2. Pilih mode biasa bila [menu lokal](scripts/dev.sh) muncul. Uji fitur yang berubah dengan [skenario penerimaan](PRD.md#5-kriteria-penerimaan-rilis). Hentikan proses uji setelah selesai.
4. Tinjau perubahan, cek indeks dengan `node scripts/check-secrets.mjs --staged` sebelum commit dan catat SHA yang disetujui setelah tersedia di remote. Jangan sertakan `.env`, data, sesi, cookie atau skrip privat.

**Simulasi RAM kecil di laptop Linux.** Tiap worker Vitest memiliki antrean komputasi sendiri, tetapi batas RAM berlaku untuk semua proses dalam satu cgroup. [Konfigurasi tes](vitest.config.ts) menjalankan OCR `.redact` bersama tes skrip deploy lokal terlebih dahulu. Tes stiker dan media lain dimulai setelah fase tersebut selesai. Pengaman 288 MiB tetap aktif. Untuk mengulang pengujian dua worker dengan systemd pengguna, jalankan dari root proyek di laptop.

```bash
systemd-run --user --scope -p MemoryMax=768M -p MemorySwapMax=0 -p CPUQuota=200% taskset -c 0,1 pnpm test --no-cache --maxWorkers=2
```

### Pemeriksaan untuk rilis manual

- Periksa bagian 1. Gunakan branch `main` bersih dan pastikan koneksi sehat. Jika sudah berada pada SHA tujuan, lewati penarikan ulang tetapi tetap periksa dependensi dan kecocokan build.
- Jalankan `.backup` dari DM Owner. Pastikan ada **snapshot lokal baru yang lolos verifikasi**, lalu cek Drive secara terpisah bila diperlukan. Simpan salinan privat konfigurasi serta unit sebelum mengubahnya. Catat SHA versi yang benar-benar bekerja dari `.health resources`. Jika HEAD sudah maju, jangan menganggapnya otomatis sebagai versi pemulihan.
- Tinjau perubahan upstream, termasuk migrasi SQLite, revisi template unit, penambahan variabel dan kebutuhan paket. Simpan SHA tujuan yang sudah diuji dari PC. Pastikan hasil `git rev-parse origin/main` cocok sebelum melanjutkan.

```bash
cd /opt/wa-bot && git fetch origin && git rev-parse HEAD origin/main
git log --oneline HEAD..origin/main
git diff --stat HEAD..origin/main
git diff HEAD..origin/main -- .env.example requirements-pdf.txt requirements-redact.txt package.json deploy/systemd/wa-bot.service
```

### Jalur manual

**Jalur terkontrol** disarankan bila ada perubahan lingkungan atau perlu memastikan SHA persis. Kerjakan dari checkout yang sama, hentikan jika ada konflik. Gabungkan perubahan konfigurasi secara manual tanpa mengganti nilai privat. Pastikan semua pekerjaan panjang selesai sebelum restart.

```bash
read -r -p 'SHA penuh yang disetujui: ' RELEASE && test "$RELEASE" = "$(git rev-parse origin/main)"
test "$(git branch --show-current)" = main && test -z "$(git status --porcelain)" && git merge --ff-only "$RELEASE" && test "$(git rev-parse HEAD)" = "$RELEASE"
```

Jika `requirements-redact.txt` berubah, perbarui paket privasi dokumen bila dipakai. Jika `requirements-pdf.txt` berubah, ulangi langkah Python di bagian 2. Jika unit berubah, tinjau unit terpasang, pertahankan akun dan override host, lalu verifikasi dan jalankan `sudo systemctl daemon-reload`. Perubahan `.env` aplikasi cukup dimuat ulang saat proses dimulai kembali.

```bash
~/update-wa
```

### Pemeriksaan sesudah rilis

```bash
systemctl is-active wa-bot.service
systemctl show wa-bot.service -p MainPID -p NRestarts -p MemoryCurrent -p MemoryMax -p Result
git rev-parse HEAD && /usr/bin/node -p "require('./dist/build-info.json').commit"
```

1. Cocokkan SHA rilis, HEAD dan build di disk. [Skrip build](scripts/build.mjs) hanya menulis penanda sukses setelah kompilasi dengan HEAD yang stabil. Perubahan lokal belum di-commit tidak teridentifikasi lewat SHA.
2. Di DM Owner, cek `.ping`, `.health resources` dan `.health backup`. Cocokkan versi proses dengan disk. Status systemd aktif saja belum membuktikan sesi WhatsApp tersambung.
3. Uji perintah ringan seperti `.calc 2+3`. Cek fitur terdampak dengan data uji yang disetujui. Amati `.health perf`, `.health provider`, `.health quota` dan jumlah restart. Periksa pengiriman, pertumbuhan antrean serta memori terhadap kondisi sebelum update.
4. Hentikan perluasan rilis bila koneksi gagal, terjadi restart berulang, izin berubah tanpa rencana atau hasil tidak sesuai. Gunakan [pemulihan](#6-pemulihan) bila perlu. Pendekatan pemeriksaan bertahap ini mengikuti [panduan rilis Azure](https://learn.microsoft.com/en-us/azure/well-architected/operational-excellence/safe-deployments).

**Downloader generasi kedua.** Tidak perlu menambah paket, tabel atau variabel lingkungan. Sebelum restart, tunggu transfer yang sedang aktif selesai bila memungkinkan. Tiket lanjutan MediaFire dan peringkat provider berada di RAM. Sesudah update, cek `.health provider` dan `.antrean` dengan unduhan uji yang diizinkan. Nilai peringkat perlu sampel baru setelah restart. Untuk pengujian ulang, gunakan data sintetis pada [uji tautan publik](tests/commands/public-links.test.ts).

## 5. Backup dan pemantauan

### Dashboard web opsional

**PC dan Bot 2.** Dari root, pilih 3 di `pnpm dev` atau jalankan `node --import tsx src/dashboard/server.ts`. Buka [Bot 2](http://127.0.0.1:3848). Dashboard membaca `data/dev/bot.db`, jurnal dan status di sebelahnya tanpa memulai sesi WhatsApp. Aset `dashboard/` harus ada di root repo bersama hasil `pnpm build`.

**Dua dashboard sekaligus.** Gunakan terminal interaktif terpisah untuk tiap pilihan. Pilihan 4 hanya membuka tunnel ke layanan Bot 1 yang sudah aktif. Port 3847 dicadangkan untuk Bot 1. Pilihan 3 menerima `DASHBOARD_PORT` dari lingkungan proses lokal, angka 1024–65535 selain 3847. Contoh `DASHBOARD_PORT=3850 pnpm dev` lalu pilih 3 dan buka [port pengganti](http://127.0.0.1:3850). Server tidak memuat `.env`.

**Antrean saat ini.** Sesudah paket laptop dan sumber masuk GitHub, gunakan `update wa-bot` seperti biasa. Tidak ada paket, pengaturan, port atau unit tambahan. Layanan → Antrean saat ini menampilkan waktu sampel dan jalur aktif. Saat bot sibuk, tunggu dua siklus lima detik untuk melihat perubahan. Satu perintah singkat dapat selesai sebelum sampel berikutnya.

Jika data belum tersedia, periksa waktu berkas dari direktori proyek dengan `stat -c '%y %n' data/wa-health.json data/wa-queues.json` untuk Bot 1. Bot 2 memakai `data/dev/`. Pastikan bot dan dashboard sudah memakai rilis yang sama dan akun bot dapat menulis di direktori data. Saat lengang berkas antrean diperbarui tiap 30 detik. Sampel aktif lewat 15 detik, sampel lengang lewat 45 detik atau heartbeat lewat tiga menit tidak dipakai. Dashboard akan mencoba lagi pada pembaruan umum. Berkas ini tidak perlu disalin, disunting atau dipulihkan dari backup.

**Riwayat rilis dan performa.** Jalankan `update wa-bot` seperti biasa sesudah paket laptop masuk GitHub. Tidak ada variabel, paket, unit atau migrasi manual tambahan. Updater yang berjalan saat pemasangan pertama masih versi sebelumnya sehingga pemasangan ini dapat tidak tercatat. Percobaan berikutnya dengan target diketahui akan mengisi `diagnostics/deployments.json` di samping database bot. Update yang sudah terpasang dilewati. Kegagalan sebelum target diketahui, penghentian paksa atau pemasangan manual bisa tidak tercatat.

1. Buka Layanan. Cocokkan 10 karakter commit pada versi aktif dengan rilis yang dimaksud sesudah heartbeat baru. Status terpasang mengikuti pemeriksaan updater yang berlaku saat rilis. Periksa koneksi WhatsApp secara terpisah. Versi aktif hilang bila heartbeat lebih tua dari 180 detik. Bot 2 dari sumber menampilkan `dev`.
2. Buka Ringkasan → Performa historis. Tunggu satu hingga dua heartbeat untuk sampel CPU. Grafik mulai dari saat fitur berjalan. Riwayat lama tidak diisi dari audit. Pilih Lihat data untuk mengecek cakupan, jeda dan penanda pemasangan sukses.
3. Bila pencatatan terlewat, periksa ruang dan izin direktori `diagnostics/` milik akun bot. Ukur dari root proyek Bot 1 dengan `du -ch data/diagnostics/performance.db*`. Anggaran 16 MiB mencakup WAL dan SHM. Jangan menghapus berkas SQLite yang sedang digunakan. Riwayat diagnostik terpisah dari backup `bot.db`. Data lokal Bot 2 berada di `data/dev/diagnostics/`.

**Provider Monitor dan Backup Monitor.** Gunakan `update wa-bot` seperti biasa. Tidak ada dependensi baru, migrasi atau variabel wajib di `.env`. Periksa tab Kuota & API setelah ada permintaan downloader dan heartbeat baru. Angka kembali kosong saat restart. Tab Layanan tetap bisa membaca laporan backup lama. Riwayat baru mulai terisi setelah skrip backup baru berjalan. Backup sebelum pergantian versi masih memakai skrip versi sebelumnya.

**Sekali untuk cron root Bot 1.** Salinan maintenance lama tetap bisa melakukan backup tetapi tidak mengirim penanda mingguan. Sesudah update, tinjau perubahan berikut. Kode keluar 1 pada diff berarti kedua file berbeda.

```bash
cd /opt/wa-bot && diff -u /usr/local/sbin/wa-bot-maintain scripts/maintain-server.sh
```

Jika perbedaannya sesuai dengan [skrip yang ditinjau](scripts/maintain-server.sh), pasang ulang salinan milik root. Tidak perlu mengedit cron yang sudah mengarah ke lokasi ini.

```bash
sudo install -o root -g root -m 0755 /opt/wa-bot/scripts/maintain-server.sh /usr/local/sbin/wa-bot-maintain
```

Lihat [pemeriksaan Drive opsional](#bukti-salinan-drive-dan-uji-pemulihan) jika ingin memverifikasi satu unggahan dari luar dashboard.

**Verifikasi Pusat insiden setelah update.** Paket laptop sudah mencakup pembaca jurnal. Tidak ada variabel baru, dependensi tambahan atau migrasi. Di Ringkasan pilih periode dan kategori lalu buka Insiden. Cocokkan ID dan jumlah kejadian dengan `.errors` atau `.errors 7d` di DM Owner pada rentang yang sama dan semua kategori. Hitungan kelompok terbuka berbeda dari jumlah kejadian. Daftar bisa mendahului Ringkasan hingga pembaruan berikutnya. Bila jurnal tidak tersedia, periksa `.health` di DM. Hindari mengubah izin database untuk memaksa akses.

**Port sibuk.** Periksa `lsof -nP -iTCP:3848 -sTCP:LISTEN` atau ganti angkanya dengan 3847 untuk tunnel. Keluaran kosong berarti tidak ada listener yang terlihat oleh lsof saat diperiksa. Cek juga `curl --noproxy '*' --max-time 3 -sS -o /dev/null -w 'HTTP %{http_code}\n' http://127.0.0.1:3848/`. Jika koneksi ditolak, jalankan menu terkait. Untuk proses dashboard lama milik sendiri, tutup dengan Ctrl+C di terminal asal. Jangan menghentikan proses lain hanya berdasarkan nomor port.

**Bot 1, langkah operator bila ingin mengaktifkan.** Periksa ruang memori host saat ramai sebelum menambah unit. Sesuaikan `User`, direktori dan jalur Node pada [template](deploy/systemd/wa-bot-dashboard.service). Mode `--production` mengasumsikan `/opt/wa-bot/data/bot.db` dan membaca jumlah restart `wa-bot.service`. Akun perlu izin baca termasuk WAL dan SHM. Unit membatasi memori ke 96 MiB dan CPU ke 30% satu inti. Jangan membuka port publik. Pembaruan bot diperlukan untuk metrik heartbeat tambahan.

1. Token API lokal wajib di produksi. Buat file khusus dengan `sudo install -m 600 -o root -g root /dev/null /etc/wa-bot-dashboard.conf` hanya jika belum ada. Gunakan `sudoedit /etc/wa-bot-dashboard.conf` dan isi `DASHBOARD_TOKEN` dengan nilai acak 32 karakter alfanumerik atau lebih, maksimal 256. Tanpa token valid, server produksi tidak dapat dimulai. Mode bawaan `DASHBOARD_ACCESS_MODE=cloudflare` memerlukan konfigurasi [Access](#login-owner-melalui-cloudflare-access). Untuk instalasi khusus SSH, tambahkan `DASHBOARD_ACCESS_MODE=ssh-only` dalam file yang sama. Pengaturan ini hanya untuk layanan dashboard. Jangan gunakan token bot atau URL sebagai tempat menyimpan token.
2. Sesudah build, pasang unit dari root proyek dengan `sudo install -m 644 deploy/systemd/wa-bot-dashboard.service /etc/systemd/system/wa-bot-dashboard.service && sudo systemctl daemon-reload`.
3. Untuk mode Cloudflare, selesaikan setup Access di bawah sebelum menjalankan layanan. Jalankan saat perlu melalui `sudo systemctl start wa-bot-dashboard.service`. Periksa `systemctl show wa-bot-dashboard.service -p ActiveState -p MemoryCurrent -p MemoryPeak -p NRestarts`. Setelah pembaruan kode atau token, gunakan `sudo systemctl restart wa-bot-dashboard.service`.
4. Di terminal laptop lain, pilih 4 di `pnpm dev` atau jalankan `ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:3847:127.0.0.1:3847 muhayara-vm`. Buka [alamat lokal](http://127.0.0.1:3847) dan masukkan token jika diminta. Cocokkan label Bot 1, heartbeat, `.errors` dan `.health quota`. Tampilan diperbarui setiap 30 detik dan dapat dijeda.
5. Tutup tunnel dengan Ctrl+C. Untuk menghentikan dashboard saja, jalankan `sudo systemctl stop wa-bot-dashboard.service`. Tidak perlu me-restart WhatsApp.

### Login Owner melalui Cloudflare Access

Untuk `https://bot.muhayara.my.id` gunakan aplikasi Access yang mencakup seluruh hostname termasuk API, satu kebijakan Allow untuk alamat email Owner yang persis sama, One-time PIN, tanpa Bypass. Pertahankan `Protect with Access`, Team name, AUD aplikasi dan HTTP Host Header `127.0.0.1:3847` pada route tunnel yang menuju `http://127.0.0.1:3847`. Jangan membuka port publik. Pertahankan `DASHBOARD_TOKEN` untuk SSH dan akses langsung. Jika token SSH dan Access sudah terpasang serta berfungsi, pertahankan keduanya tanpa menambah variabel. Untuk beralih dari mode khusus SSH, hapus baris `DASHBOARD_ACCESS_MODE=ssh-only` di `/etc/wa-bot-dashboard.conf` sebelum setup.

1. Sesudah push dan `update wa-bot`, jalankan sekali sebagai `muhayara` di VPS.

```bash
bash /opt/wa-bot/scripts/setup-dashboard-access.sh
```

2. Masukkan nama tim tanpa akhiran `.cloudflareaccess.com`, Application Audience (AUD) Tag 64 digit heksadesimal dari aplikasi dan email Owner. Konfigurasi `/etc/wa-bot-access.json` milik root, mode 0640 untuk grup akun layanan. Jangan memasukkan token tunnel, PIN atau token dashboard. Jika perlu mengoreksi, gunakan `sudoedit /etc/wa-bot-access.json` lalu ulangi setup.
3. Skrip memasang unit dari `deploy/dashboard/`, mengunduh kunci publik melalui unit terpisah, mengaktifkan timer 30 menit dan me-restart dashboard saja. Unit dashboard tetap terbatas pada loopback. Bila pengambilan gagal, periksa nama tim, DNS, waktu host dan akses HTTPS. Cache lebih dari enam jam ditolak. Sesudah pergantian kunci, bisa segarkan langsung dengan `sudo systemctl start wa-bot-access-keys.service`.
4. Periksa timer dan hasil tugas terakhir. Harapkan timer aktif dan Result=success. Service oneshot biasanya kembali inactive sesudah berhasil.

```bash
systemctl is-active wa-bot-access-keys.timer wa-bot-dashboard.service && systemctl show wa-bot-access-keys.service -p Result -p ExecMainStatus
```

5. Di jendela privat, uji login Owner dari awal. Setelah OTP, tab Layanan harus langsung terlihat ketika dipilih tanpa permintaan token. Cek bahwa permintaan anonim ke `/` dan `/api/snapshot` tetap diarahkan ke Access. Menu 4 tetap harus meminta token. Jika updater melaporkan dashboard belum siap, periksa token SSH, izin konfigurasi, hasil timer dan usia cache. Jalankan kembali penyegar bila perlu. Restart dashboard setelah mengubah konfigurasi. Selama kunci belum siap, akses domain ditolak dan SSH tetap dapat dipakai bila proses aktif.

6. Untuk menonaktifkan akses domain, nonaktifkan route di Cloudflare dan tambahkan `DASHBOARD_ACCESS_MODE=ssh-only` melalui `sudoedit /etc/wa-bot-dashboard.conf`. Pertahankan token dan konfigurasi Access untuk pemulihan. Terapkan dengan perintah berikut.

```bash
sudo systemctl restart wa-bot-dashboard.service && sudo systemctl disable --now wa-bot-access-keys.timer
```

### Memperbaiki EXPKEYSIG MySQL pada Ubuntu Noble

Berlaku khusus sumber Oracle dengan `signed-by=/usr/share/keyrings/mysql-apt-config.gpg` dan fingerprint utama `BCA43417C3B485DD128EC6D4B7B3B788A8D3785C`. Gangguan ini menghentikan tahap apt-get update pada maintenance. Periksa waktu dengan `date -u`. Jangan mengubah paket server, basis data, kanal atau menonaktifkan verifikasi APT.

Jalankan sebagai operator dalam satu sesi Bash. Setiap baris harus berhasil sebelum lanjut. Unduh [kunci resmi 2025](https://repo.mysql.com/RPM-GPG-KEY-mysql-2025) dan metadata Noble ke direktori sementara, lalu periksa checksum keyring biner yang diuji 28 Desember 2026, fingerprint dan tanda tangan repositori. Jika kunci berubah, berhenti dan verifikasi ulang sumber resmi.

```bash
work=$(mktemp -d) && curl -fsS https://repo.mysql.com/RPM-GPG-KEY-mysql-2025 -o "$work/key.asc" && gpg --batch --dearmor -o "$work/mysql.gpg" "$work/key.asc"
echo "6fb0e1f8b46961fe3046771d4b60c2fed434201c8c0fdd1dd2d235b8b47a19eb  $work/mysql.gpg" | sha256sum -c - && gpg --show-keys --fingerprint "$work/mysql.gpg"
curl -fsS https://repo.mysql.com/apt/ubuntu/dists/noble/InRelease -o "$work/InRelease" && gpgv --keyring "$work/mysql.gpg" "$work/InRelease"
```

Jika checksum OK, fingerprint sama dan gpgv menampilkan Good signature, simpan cadangan dan pasang kunci di lokasi yang sudah dirujuk APT.

```bash
key=/usr/share/keyrings/mysql-apt-config.gpg && sudo cp -an "$key" "$key.before-2025" && sudo install -o root -g root -m 0644 "$work/mysql.gpg" "$key" && sudo apt-get update
```

Pastikan tidak ada lagi EXPKEYSIG. Hapus hanya file sementara yang dibuat tadi.

```bash
test -n "$work" && rm -- "$work/key.asc" "$work/mysql.gpg" "$work/InRelease" && rmdir "$work"
```

Jika perlu mengembalikan keyring lama, gunakan `sudo cp -a /usr/share/keyrings/mysql-apt-config.gpg.before-2025 /usr/share/keyrings/mysql-apt-config.gpg`. Kunci lama dapat memunculkan kembali EXPKEYSIG. Jika paket mysql-apt-config dikonfigurasi ulang, cek lagi keyring dan hasil apt-get update.

### Jurnal insiden Bot 1 dan Bot 2

Tidak ada dependensi, kunci atau migrasi `bot.db` tambahan. Bila memakai daftar `ENABLED_COMMANDS`, sertakan `errors` untuk mengakses laporan. Di luar mode self, proses membuat `diagnostics/incidents.db` di direktori induk `DB_PATH` (umumnya `data/` atau `data/dev/`). Pastikan akun layanan dapat menulis direktori ini. Sediakan sekitar 32 MiB termasuk WAL, ditambah ruang kerja ekspor. Jurnal terpisah dari snapshot `bot.db` dan tidak dipulihkan oleh prosedur backup biasa.

Saat startup, bot membuat indeks audit `idx_audit_logs_action_ts` di `bot.db` bila belum ada. Tidak perlu menjalankan SQL manual. Pembuatan pertama bisa memakan waktu dan ruang tambahan sesuai jumlah baris audit. Dashboard tetap hanya membaca.

Setelah rilis, periksa `.health` dan `.errors` lewat DM Owner. Pembersihan jurnal dilakukan bertahap sehingga berkas dapat tetap besar meski insiden lama sudah hilang dari laporan. SQLite memakai kembali halaman kosong. Jurnal baru dapat kosong. Jika catatan terlewat bertambah, periksa izin direktori, ruang disk dan proses yang menahan SQLite. Jangan hapus berkas WAL atau SHM saat aktif. Jumlah terlewat dimulai ulang saat restart. Tidak ada notifikasi otomatis per insiden.

### Wrapped dan Analitik

Gunakan [update Bot 1](#4-memperbarui-bot-1) biasa. Tidak ada paket, layanan atau kunci baru. Di luar mode self, Wrapped aktif secara bawaan. Jika `ENABLED_COMMANDS` berisi daftar terbatas, sertakan `wrapped` untuk mengaktifkan penghitungan. Saat aktivasi, bot menambahkan tiga tabel di `bot.db`. Perbarui bot dan dashboard bersama. Versi lama bisa menghitung unduhan tambahan sebagai perintah bila membaca data baru setelah rollback. Hitungan tautan yang terlewat sebelum pembaruan tidak dapat dipulihkan dari agregat lama. Dashboard baru menampilkan status belum tersedia jika tabel belum terbentuk.

1. Jalankan `.ping` lalu `.wrapped` di DM yang diizinkan. Periksa tanggal mulai dan jumlah perintah. Rekap tidak mengimpor statistik lama.
2. Buka tab Analitik, cek 7 dan 30 hari. Angka baru dapat menunggu pembaruan halaman dan cache lima detik. Gunakan `.wrapped grup` sebagai admin atau Owner untuk menguji satu grup.
3. Snapshot database menyertakan penghitung, kunci pseudonim dan pilihan jeda. Lindungi arsip seperti database utama. Pemulihan ke tanggal sebelum permintaan hapus atau jeda dapat mengembalikan data dan preferensi lama. Periksa kembali pilihan pengguna setelah pemulihan. Konfigurasi rclone dan jadwal backup tetap sama.

### Snapshot lokal dan Google Drive

[backup-db.sh](scripts/backup-db.sh) mengambil snapshot SQLite dengan `VACUUM INTO` saat bot aktif, mengompres lalu [memverifikasi](scripts/verify-backup.mjs) hasil sebelum memublikasikan arsip, merotasi salinan lokal dan mengunggahnya. Bawaan menyimpan empat arsip lokal. Setelah upload berhasil, skrip mencoba membersihkan arsip `bot-*.db.gz` berusia lebih dari 35 hari di tujuan.

**Cakupan backup hanya database aplikasi.** Sesi WhatsApp, kunci autentikasi, konfigurasi, cookie, file sementara dan kode tidak termasuk. Gzip hanya kompresi. Batasi pembaca arsip seperti pembaca database asli.

1. Sebagai pengguna layanan, jalankan `rclone config` untuk menyiapkan remote bernama `gdrive`. Untuk Azure tanpa browser, ikuti [otorisasi rclone dari mesin lain](https://rclone.org/remote_setup/). Jaga token tetap privat. Cek lokasi dengan `rclone config file` dan batasi izin file ke pemilik.
2. Jalankan `backup-db.sh` sebagai pengguna layanan. Skrip menolak root. Gunakan `RCLONE_CONFIG` absolut untuk path khusus. Tanpa override, skrip memeriksa `$XDG_CONFIG_HOME/rclone/rclone.conf` (bawaan `$HOME/.config/rclone/rclone.conf`), lalu menyerahkan pencarian ke rclone bila file tidak ada. [Pembaruan token oleh rclone](https://rclone.org/docs/#config-config-file) membutuhkan akses tulis. Pastikan akun layanan memiliki file (600) dan direktori rclone (700) serta bisa menelusuri induknya. Hindari `sudo rclone`.
3. Bot 1 dengan `data/bot.db` tetap memakai `data/backups` dan `gdrive:Backup-wabot/<hostname-pendek>`. Untuk `data/dev/bot.db`, lokasi lokal menjadi `data/dev/backups`. Nama database lain seperti `uji.db` memakai folder `uji.db.backups` di sebelahnya. Di Drive, database selain yang utama memakai folder sejajar dengan akhiran `-db-<16 digit heksadesimal>` dari SHA-256 jalur absolut database.
4. Nilai eksplisit `BACKUP_DIR` dan `BACKUP_RCLONE_REMOTE` tetap diutamakan. Gunakan folder berbeda untuk tiap instans dan samakan pengaturan DM, shell dan cron masing-masing. Contoh di bawah memakai tujuan khusus Bot 1. Arsip lama tidak dipindahkan otomatis. Setelah lokasi berubah, buat backup baru sebelum memeriksa status dan simpan arsip lama yang masih diperlukan di luar rotasi.

```bash
rclone --config "$HOME/.config/rclone/rclone.conf" listremotes
cd /opt/wa-bot && DB_PATH="$PWD/data/bot.db" BACKUP_DIR="$PWD/data/backups" BACKUP_KEEP_COUNT=4 RCLONE_CONFIG="$HOME/.config/rclone/rclone.conf" BACKUP_RCLONE_REMOTE=gdrive:Backup-wabot/bot1 bash scripts/backup-db.sh
echo "$?"
rclone --config "$HOME/.config/rclone/rclone.conf" lsf gdrive:Backup-wabot/bot1 --files-only --include 'bot-*.db.gz'
```

Baca kode keluar tepat sesudah perintah backup. Periksa nama arsip dan waktu snapshot terbaru. `.backup` di DM menjalankan skrip dengan lingkungan aplikasi dan batas sekitar 75 detik. Panggilan skrip langsung **tidak memuat `.env`**. Jangan memakai `source .env` untuk menjalankan konfigurasi sebagai shell.

| Kode | Arti dan tindak lanjut |
|---|---|
| `0` | Lokal valid. Drive bisa `uploaded` atau `skipped`, misalnya ketika rclone atau nama remote belum tersedia. Pastikan arsip ada di tujuan. |
| `1` | Tahap lokal gagal. Cek database, izin, kapasitas dan pesan verifikator. Jangan melanjutkan rilis dengan mengandalkan arsip ini. |
| `2` | Parsial. Lokal siap, tahap Drive gagal. Cek konfigurasi, kredensial dan jaringan. Batas waktu proses upload 35 detik. |
| `75` | Lock sedang dipakai backup lain. Tunggu hingga selesai sebelum mencoba lagi. |

`.health backup` membaca [status lokal](scripts/backup-status.mjs) di `<DB_PATH>.backup-status.json`. Setelah kegagalan, status dapat tetap mencantumkan snapshot terdahulu. Pemeriksaan ini tidak menghubungi Drive secara langsung. Untuk membuktikan keterpulihan dari Drive, unduh satu arsip ke direktori privat baru dan jalankan verifikasi bagian 6 pada salinan itu.

Laporan menyimpan hingga 12 percobaan setelah kunci backup diperoleh. Sumber manual berasal dari `.backup`, mingguan dari maintenance rutin, pemeriksaan dari `--backup-only` dan pra-update dari updater. Eksekusi tanpa penanda tampil sebagai sumber tidak tercatat. Percobaan manual tidak menggeser jadwal mingguan. Indikator terlambat memperkirakan selang antarpercobaan mingguan menggunakan batas tujuh hari ditambah satu jam, tanpa membaca crontab. Dashboard menampilkan tahap kegagalan tanpa isi konfigurasi atau stderr.

### Bukti salinan Drive dan uji pemulihan

Opsional setelah snapshot terbaru berhasil diunggah dan masih tersedia lokal. Jalankan sebagai akun bot. Skrip mengunduh satu arsip melalui rclone dan memakai ruang sementara untuk salinan dan database hasil ekstraksi. Ia tidak mengubah database utama atau berkas di Drive.

```bash
cd /opt/wa-bot && node scripts/check-drive-backup.mjs
```

Gunakan lingkungan backup yang sama. Skrip mandiri tidak membaca `.env`. Default memakai `data/bot.db`, `data/backups`, konfigurasi rclone akun layanan dan folder `gdrive:Backup-wabot/<hostname-pendek>`. Jika disesuaikan, teruskan `DB_PATH`, `BACKUP_DIR`, `RCLONE_CONFIG` dan `BACKUP_RCLONE_REMOTE` sesuai kebutuhan pada baris perintah tersebut.

Jika ukuran dan SHA-256 berbeda atau unduhan gagal, pemulihan dilewati. Jika cocok, skrip menjalankan verifikasi gzip, SQLite, skema dan data aplikasi pada salinan sementara. Panel Layanan menampilkan hasil pemeriksaan untuk unggahan sukses terakhir. Ketika unggahan baru berhasil, diperlukan bukti baru. Jika verifikasi dihentikan sebelum ada laporan, perhatikan waktu pemeriksaan yang ditampilkan. Untuk arsip lama gunakan [pemeriksaan satu arsip](#memeriksa-satu-arsip-tanpa-mengubah-produksi).

### Penjadwalan opsional

Jika memakai cron, pastikan layanan cron aktif dan periksa dulu `crontab -l` serta timer systemd agar tidak terjadi eksekusi ganda. Gunakan crontab akun layanan dengan PATH yang mencakup Node, rclone dan biner lain yang benar. Berikut contoh satu heartbeat tiap lima menit dan satu backup hari Minggu pukul 03.15 mengikuti zona waktu cron host.

```cron
*/5 * * * * cd /opt/wa-bot && /bin/bash scripts/heartbeat.sh
15 3 * * 0 cd /opt/wa-bot && BACKUP_SOURCE=weekly DB_PATH=/opt/wa-bot/data/bot.db BACKUP_DIR=/opt/wa-bot/data/backups BACKUP_RCLONE_REMOTE=gdrive:Backup-wabot/bot1 RCLONE_CONFIG="$HOME/.config/rclone/rclone.conf" /bin/bash scripts/backup-db.sh
```

- [Heartbeat](scripts/heartbeat.sh) memakai `HEALTHCHECK_PING_URL` dari lingkungan atau `.env`. Bila kosong, ping dilewati. Status berasal dari unit dan `wa-health.json` di samping database. Untuk lokasi khusus, atur `WA_HEALTH_FILE`. Toleransi awal dan rekoneksi bawaan `WA_RECONNECT_GRACE_MS=180000`. Status hilang sesudah masa awal, kedaluwarsa atau logout perlu diperiksa.
- [Maintenance](scripts/maintain-server.sh) sudah memanggil backup. Jika dipilih, jadwalkan sebagai pengganti pekerjaan backup mingguan tersebut. Skrip dapat menjalankan pembaruan paket dengan sudo, mencoba memperbarui yt-dlp dan me-restart layanan bila versi Node berubah. Kode backup `2` masih memungkinkan maintenance berjalan. Tinjau hak akses dan dampak ke seluruh host sebelum mengaktifkannya.
- [Batas journald](deploy/journald/wa-bot-journal.conf) berlaku pada jurnal **seluruh host** bila dipasang. Tinjau retensi layanan lain lebih dahulu. Batasi akses ke keluaran cron dan jurnal.
- **Audit SQLite.** Timer internal aktif saat startup dan setiap 24 jam tanpa cron tambahan. Pada level log `info`, cari `Pembersihan audit selesai` untuk melihat jumlah baris audit terhapus serta ukuran database dan WAL dalam byte. SQLite dapat memakai ulang ruang kosong sehingga ukuran berkas belum tentu turun. Bot tidak menjalankan `VACUUM` otomatis. Jika pembersihan gagal, bot mencatat peringatan dan mencoba lagi satu jam kemudian.

- **Retensi pengingat dan profil.** Gunakan alur biasa `update wa-bot`. Pastikan backup terverifikasi tersedia sebelum restart. Startup menambahkan kolom opsional `reminders.finished_at` serta indeks jadwal akhir, chat aktif dan usia profil. Timer audit juga membersihkan pengingat yang berakhir lebih dari 30 hari lalu dan profil tidak aktif lebih dari 180 hari dengan [pengecualian identitas](ARCHITECTURE.md#diagnostik-perintah). Untuk pengingat lama tanpa waktu akhir, usia dihitung dari waktu terbaru antara pembuatan dan jadwal. Rollback kode tidak memulihkan data yang sudah dibersihkan. Tidak perlu cron, paket atau variabel baru.

### Migrasi cron root Bot 1

Jika sudah menyetujui perubahan cron lewat [pengaturan pertama](#4-memperbarui-bot-1), lewati pengeditan manual ini. Pemeriksaan unggahan nyata di akhir bagian tetap bisa dijalankan secara terpisah.

Untuk host yang sudah memakai maintenance mingguan dari cron root, pertahankan satu jadwal saja. Setelah memperbarui kode dan build sesuai bagian 4, cek dari akun layanan. Contoh memakai tujuan bawaan dan instalasi di `/opt/wa-bot`.

```bash
systemctl show wa-bot.service -p User -p WorkingDirectory && command -v runuser
stat -c '%U:%G %a %n' "$HOME/.config/rclone" "$HOME/.config/rclone/rclone.conf"
chmod 700 "$HOME/.config/rclone" && chmod 600 "$HOME/.config/rclone/rclone.conf"
rclone --config "$HOME/.config/rclone/rclone.conf" listremotes | grep -Fx 'gdrive:'
```

Jika pemilik salah, konfirmasi kedua path dan identitas pengguna dahulu. Hanya bila perlu, sebagai pengguna layanan jalankan `sudo chown "$(id -un):$(id -gn)" "$HOME/.config/rclone" "$HOME/.config/rclone/rclone.conf"` lalu ulangi pemeriksaan dan pengaturan izin di atas.

Tinjau skrip sebelum memasang salinan milik root. Pasang ulang setiap kali `maintain-server.sh` berubah. Skrip membaca `User` dan `WorkingDirectory` unit `wa-bot.service`, lalu menjalankan backup lewat `runuser`. Cron tidak membaca `.env`. Bila perlu, tetapkan `DB_PATH`, `BACKUP_DIR`, `BACKUP_KEEP_COUNT`, `BACKUP_RCLONE_REMOTE` dan `RCLONE_CONFIG` di lingkungan cron sesuai konfigurasi aplikasi. Gunakan path absolut.

```bash
less /opt/wa-bot/scripts/maintain-server.sh
sudo install -o root -g root -m 0755 /opt/wa-bot/scripts/maintain-server.sh /usr/local/sbin/wa-bot-maintain
sudo crontab -e
```

Ganti path skrip lama dengan `/usr/local/sbin/wa-bot-maintain` pada entri yang sama. Pertahankan jadwal (misalnya `30 3 * * 0`), variabel dan pengalihan log. Jangan tambahkan `--backup-only` pada maintenance rutin.

Uji berikut tetap membuat, merotasi dan mengunggah backup nyata, termasuk retensi Drive. Uji melewati pembaruan paket, yt-dlp dan restart. Pastikan log menunjukkan **Berhasil diunggah**. Kode 0 saja juga bisa berarti Drive dilewati.

```bash
sudo /usr/local/sbin/wa-bot-maintain --backup-only
stat -c '%U:%G %a %n' "$HOME/.config/rclone/rclone.conf" /opt/wa-bot/data/bot.db.backup-status.json
rclone --config "$HOME/.config/rclone/rclone.conf" lsf "gdrive:Backup-wabot/$(hostname -s)" --files-only --include 'bot-*.db.gz'
```

Sesudah uji selesai, kirim `.backup` lalu `.health backup` di DM WhatsApp Owner. Ulangi pemeriksaan pemilik dan daftar Drive. Kedua file status dan konfigurasi harus tetap milik pengguna layanan. Cocokkan nama arsip baru untuk kedua jalur.

## 6. Pemulihan

### Mengembalikan versi aplikasi

Pilih ini saat rilis bermasalah tetapi data masih valid. Utamakan rilis perbaikan yang diuji di Bot 2. Sebelum kembali ke revisi lama, periksa kompatibilitas skema database, variabel, skrip dan dependensi. Jangan menimpa data baru hanya untuk mengganti versi kode.

Dalam jendela pemeliharaan dengan checkout bersih, simpan SHA bermasalah dan snapshot terverifikasi. Bila kompatibel dan dampak ke checkout bersama sudah disetujui, hentikan Bot 1 lalu gunakan SHA baik yang sudah dicatat.

```bash
cd /opt/wa-bot && git status --short --branch && git rev-parse HEAD
read -r -p 'SHA rilis sehat: ' GOOD && git show --no-patch --oneline "$GOOD"
sudo systemctl stop wa-bot.service
git switch --detach "$GOOD"
```

Siapkan dependensi yang cocok. Pulihkan dist dari rilis sehat dengan SHA yang sama, atau buka paket sesuai bagian 2 di folder kosong setelah memindahkan dist lama ke cadangan. Cocokkan ulang kebutuhan Python dan konfigurasi. Setelah validasi, jalankan `sudo systemctl start wa-bot.service` dan ulangi pemeriksaan bagian 4. Saat rilis perbaikan siap, kembalikan checkout bersih ke `main` dengan `git switch main` dalam jendela pemeliharaan, kemudian ikuti jalur terkontrol. Jangan menjalankan skrip update saat HEAD terlepas.

### Memeriksa satu arsip tanpa mengubah produksi

Gunakan arsip tepercaya bernama `bot-*.db.gz`. Contoh opsional untuk mengambil satu salinan dari tujuan Drive di bagian 5. Masukkan nama file saja. Jika berkas sudah ada, langsung ke verifikasi.

```bash
cd /opt/wa-bot && umask 077 && CHECK_DIR="$(mktemp -d ./data/verify-drive.XXXXXXXX)"
read -r -p 'Nama arsip Drive: ' FILE && [[ "$FILE" =~ ^bot-[0-9]{8}-[0-9]{6}\.db\.gz$ ]] && test -d "$CHECK_DIR" && rclone --config "$HOME/.config/rclone/rclone.conf" copyto "gdrive:Backup-wabot/bot1/$FILE" "$CHECK_DIR/$FILE" && printf '%s\n' "$CHECK_DIR/$FILE"
```

Verifikasi dari root proyek. Skrip mengekstrak ke database sementara dan membersihkan direktori kerjanya sendiri. Kelola salinan unduhan di `CHECK_DIR` secara terpisah.

```bash
read -r -p 'Path arsip bot-*.db.gz: ' ARCHIVE && /usr/bin/node --disable-warning=ExperimentalWarning scripts/verify-backup.mjs "$ARCHIVE"
```

Periksa hasil gzip, integritas SQLite, foreign key, skema, query baca, jumlah whitelist, pengaturan grup dan status pengingat. Bandingkan dengan kondisi pada tanggal arsip. Bila hasil tidak cocok, pilih arsip lain. Pemeriksaan ini dapat dilakukan di PC tanpa mengaktifkan bot.

Pada rilis terpasang, pastikan muncul `Uji inisialisasi database dan Wrapped OK.` Skrip mandiri tanpa build melewati langkah tersebut dan memberi tahu operator. Gunakan salinan proyek dengan build yang sesuai untuk pengujian lengkap. Arsip lama tanpa tabel Wrapped tetap dapat dipulihkan. Jika tabel Wrapped hanya ada sebagian, verifikasi gagal sebelum rotasi dan unggahan.

Simpan backup terverifikasi sebelum memperbarui bot. Saat database dibuka, bot otomatis menyatukan statistik unduhan dan kepemilikan pengingat aktif untuk pasangan PN dan LID yang sudah diketahui. Jika alias whitelist bertentangan dengan pemetaan nomor, startup melepas alias lama dan membatalkan pengingat aktif ke alias itu. Migrasi otomatis menambahkan `retry_at`, `retry_count` dan indeks jadwal pengingat. Versi lama masih bisa membaca tabel tetapi mengabaikan jeda percobaan ulang. Tidak diperlukan migrasi manual, paket atau variabel lingkungan baru.

### Mengganti database Bot 1 hanya saat pemulihan disetujui

**Risiko kehilangan perubahan setelah tanggal snapshot.** Akses yang sudah dicabut bisa muncul kembali dan pengingat lama dapat terkirim ulang. Tinjau data di salinan terisolasi sebelum menyambungkan WhatsApp. Hentikan penjadwal eksternal terkait dan pastikan tidak ada penulis atau proses backup aktif. Contoh khusus `DB_PATH=./data/bot.db`, dijalankan sebagai pemilik data dari root proyek dalam sesi Bash yang sama setelah verifikasi di atas.

1. Siapkan kandidat pada filesystem yang sama. Periksa ulang arsip dan pastikan ruang cukup untuk database lama serta hasil ekstraksi.

```bash
test -f "$ARCHIVE" && /usr/bin/node --disable-warning=ExperimentalWarning scripts/verify-backup.mjs "$ARCHIVE"
umask 077 && RECOVERY="$(mktemp -d ./data/restore.XXXXXXXX)" && mkdir "$RECOVERY/previous" && printf '%s\n' "$RECOVERY"
test -d "$RECOVERY/previous" && gzip -dc -- "$ARCHIVE" > "$RECOVERY/new.db" && test -s "$RECOVERY/new.db"
```

2. Catat direktori pemulihan. Hentikan unit dan pastikan hasil `ActiveState=inactive` serta `MainPID=0`. Simpan database sebelumnya bersama file pendampingnya. Jangan memasangkan WAL lama dengan database hasil ekstraksi. Lihat [penjelasan SQLite tentang WAL](https://sqlite.org/wal.html).

```bash
sudo systemctl stop wa-bot.service && systemctl show wa-bot.service -p ActiveState -p MainPID
```

3. Setelah semua penulis berhenti, pindahkan `data/bot.db` beserta `data/bot.db-wal` dan `data/bot.db-shm` bila ada ke direktori `previous/` yang baru dibuat. Langkah ini mengasumsikan file reguler di direktori standar. Jika ada symlink, path berbeda atau perintah gagal, **jangan start** sampai satu set file utuh sudah berada di lokasi yang tepat.

```bash
test -n "$RECOVERY" && test -s "$RECOVERY/new.db" && test -d "$RECOVERY/previous" && test -z "$(ls -A "$RECOVERY/previous")" && test -f data/bot.db
test -n "$RECOVERY" && test -s "$RECOVERY/new.db" && test "$(systemctl show -p ActiveState --value wa-bot.service)" = inactive && find data -maxdepth 1 -type f \( -name bot.db -o -name bot.db-wal -o -name bot.db-shm \) -exec mv -n -t "$RECOVERY/previous" -- {} +
test -f "$RECOVERY/previous/bot.db" && test ! -e data/bot.db && test ! -e data/bot.db-wal && test ! -e data/bot.db-shm && mv -n -- "$RECOVERY/new.db" data/bot.db && test -s data/bot.db
```

4. Bila database hilang sejak awal, lewati seluruh blok langkah 3. Arsipkan dahulu file pendamping yang tersisa secara terpisah, pastikan tidak ada file lama pada ketiga path dan tempatkan kandidat terverifikasi sebagai `data/bot.db`. Pastikan pemilik serta izin file benar. **Jangan mengganti `auth.db`, folder auth atau `.env`.**
5. Setelah pemeriksaan akses dan pengingat selesai, mulai unit dengan `sudo systemctl start wa-bot.service`. Ulangi pemeriksaan rilis dan cek `.wl list` dari DM Owner. Aktifkan kembali jadwal setelah hasil sesuai. Buat backup baru. Jika gagal, hentikan unit, pisahkan seluruh set hasil percobaan lalu kembalikan set lama yang utuh dari `previous/`.

## 7. Penanganan gangguan

| Gejala | Pemeriksaan dan tindakan |
|---|---|
| Unit aktif tetapi bot diam | Periksa `wa-health.json`, akun yang tertaut, akses DM/grup, prefiks, mute dan `ENABLED_COMMANDS`. Bandingkan versi proses, build dan HEAD. |
| Berhenti dengan kode 42 | Periksa logout sesi tertaut (401) atau koneksi digantikan (440). Cari proses ganda dan cek perangkat tertaut. Unit sengaja tidak restart otomatis untuk kode ini. Jangan menghapus autentikasi sebagai langkah awal. |
| Butuh migrasi sesi file ke SQLite | Hentikan pemakai sesi, buat salinan privat sumber, periksa `AUTH_DIR` dan `AUTH_DB_PATH` tujuan. Jalankan `pnpm auth:migrate` tanpa `--delete-old`. Periksa hasil verifikasi sebelum mengubah `AUTH_STORAGE=sqlite` dan memulai ulang. |
| QR muncul lagi | Cek direktori kerja, pengguna Linux, izin, driver sesi dan path. Bila sesi memang dicabut, lakukan penautan privat sesuai bagian 3. |
| Bot lambat atau mati saat memproses video | Cek memori unit, swap, riwayat OOM, `.health resources` dan `.health perf`. Pertahankan konkurensi 1 sementara. Hindari menaikkan batas kedua unit tanpa menghitung RAM host. |
| PDF lokal gagal | Cek `.venv/bin/python`, import pikepdf/Pillow dan keberadaan worker di direktori kerja. Skrip update tidak memasang paket Python. |
| API atau unduhan gagal | Periksa `.health provider`, `.health quota`, kunci, ketersediaan biner dan izin berkas. Cek kegagalan satu sumber terpisah dari gangguan umum. Jangan mengirim URL privat atau kredensial ke log. |
| Drive dilewati atau izin ditolak | Periksa pengguna unit, path `RCLONE_CONFIG` efektif, hak direktori induk dan `listremotes` sebagai pengguna yang sama. Jangan membuka izin konfigurasi untuk semua pengguna. |
| Versi proses tertinggal | Jika build berbeda dari HEAD, ulangi build. Jika build di disk benar tetapi proses lama, restart unit target sesudah verifikasi. |

Untuk pemeriksaan lokal operator, baca jurnal terbatas dan samarkan identitas, token, URL privat serta data sesi sebelum membagikan potongan yang relevan.

```bash
sudo journalctl -u wa-bot.service --since '15 minutes ago' --no-pager -n 80
systemctl show wa-bot.service -p Result -p ExecMainStatus -p NRestarts -p MemoryCurrent -p MemoryMax
```

[Alur runtime dan penyimpanan](ARCHITECTURE.md) · [Fitur dan kriteria rilis](PRD.md) · [Tes skrip operasi](tests/deploy/operations.test.ts) · [Tes verifikasi backup](tests/deploy/verify-backup.test.ts)
