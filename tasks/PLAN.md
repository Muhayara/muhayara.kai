# Rencana pengembangan aktif Muhayara.Kai

**Acuan perencanaan untuk semua agen AI.** Dokumen ini menggabungkan dua rancangan pada 27 Desember 2026. Lihat [progres](progress.md) untuk pekerjaan berjalan, [PRD](../PRD.md) untuk fitur aktif dan [backlog](backlog.md) untuk ide yang ditunda.

Jejak eksekusi, kotak masuk insiden, Downloader generasi kedua dan dashboard web dasar sudah diterapkan lokal untuk uji Bot 2. Fitur baru lainnya menunggu persetujuan pengguna. Nomor bab hanya untuk navigasi. Lihat [ketergantungan](#9-ketergantungan) dan [keputusan yang masih terbuka](#10-yang-belum-diputuskan) sebelum memilih pekerjaan.

## 0. Keputusan dan batasan

| Hal | Ketetapan |
|---|---|
| Tempat fitur baru | Bot #1 saja. Bot 2 di PC tetap untuk pengujian, Bot #3 di luar rencana ini |
| Ukuran file | Ringan sampai sedang, umumnya di bawah 1 GB (PDF, ZIP, dan sejenisnya) |
| Cara mengecek bot | DM WhatsApp dan SSH dari laptop ke VPS |
| VPS (dari rencana Antigravity) | 2 vCPU, RAM 887 MiB, swap 4 GiB, disk 29 GB |

Ikuti [aturan proyek](../AGENTS.md), termasuk izin untuk dependensi atau perubahan skema yang tidak kompatibel, isolasi Bot 2 dan pengujian dengan data sintetis. Cocokkan kondisi kode dengan [arsitektur](../ARCHITECTURE.md) dan implementasi saat mulai bekerja.

### Peta fitur

| Kelompok | Fitur |
|---|---|
| Pemantauan | `.errors`, dashboard web |
| Penyimpanan | `.drive`, `.vault`, stiker |
| Unduhan dan kabar | Downloader generasi kedua, Radar |
| Dokumen dan pribadi | `.receipt`, `.redact`, `.wrapped` |
| Infrastruktur | VPS kedua |

## 1. Prasyarat sebelum menyentuh Google Drive

Berlaku juga untuk backup yang sudah berjalan.

1. **Izin konfigurasi.** Backup manual dan mingguan memakai akun layanan yang sama dalam uji lokal. [Migrasi cron dan uji Drive di VPS](../DEPLOY.md#migrasi-cron-root-bot-1) masih menunggu operator.
2. **Client ID rclone.** Untuk OAuth pengguna, periksa apakah remote masih memakai ID bersama. rclone [menyarankan Client ID sendiri](https://rclone.org/drive/#making-your-own-client-id). Jangan menyalin isi konfigurasi ke chat atau riwayat.
3. **Uji oleh operator.** Ikuti [panduan backup](../DEPLOY.md#5-backup-dan-pemantauan). Pastikan arsip baru terlihat di Drive, lalu [verifikasi salinan yang diunduh](../DEPLOY.md#memeriksa-satu-arsip-tanpa-mengubah-produksi). Status lokal saja belum membuktikan bahwa salinan di Drive dapat dipulihkan.

## 2. Fondasi bersama

Empat hal ini dipakai lebih dari satu fitur, jadi cukup dibuat sekali.

| Fondasi | Dipakai oleh | Sudah ada | Yang kurang |
|---|---|---|---|
| 53 · ID eksekusi dan status hasil | `.errors`, dashboard, downloader, `.wrapped` | ID eksekusi, hasil akhir, audit, tahapan, jurnal SQLite dan `.health perf` | Setiap handler baru perlu menandai kegagalan yang ditangani sendiri |
| Antrean dan batas sumber daya | `.drive`, `.vault`, downloader, `.redact` | `MediaCapacity`, `DownloadBudget` (256 MiB), giliran per chat | Aturan untuk transfer besar dan proses `rclone` |
| Konfirmasi dua langkah | Hapus dan bagikan Drive, hapus Vault, kirim Radar | Belum ada yang umum | Kode 60 detik, terikat pengirim dan chat, sekali pakai |
| Indeks pencarian | Drive, Vault, stiker | SQLite bawaan Node | Tabel FTS5 beserta pengisiannya |

Dua hal dari kode yang perlu diperhatikan:

- Antrean penuh masuk audit dan jurnal. Pembatalan dihitung terpisah dari kegagalan.
- `permission: "owner"` tidak membatasi ke DM. Semua command sensitif (`.errors`, `.drive`, `.vault`) harus menolak grup sendiri, seperti `.backup`.

## 3. Pemantauan

### 3.1 `.errors`, kotak masuk insiden

**Prioritas 54, diterapkan lokal.** Dalam dua menit Owner perlu bisa melihat apa yang paling sering gagal, penyebab yang sudah terbukti, dan perbaikan berikutnya.

| Perintah di DM Owner | Hasil |
|---|---|
| `.errors` | Ringkasan 24 jam WIB, masalah baru dan berulang |
| `.errors 7d` | Tren tujuh hari dibanding tujuh hari sebelumnya |
| `.errors mediafire` | Frekuensi per penyebab, provider, dan tahap |
| `.errors E7K2` | Urutan kejadian, bukti, ketidakpastian, dan langkah pemeriksaan |
| `.errors export 7d` | Laporan tersaring untuk dibaca di laptop, tanpa database mentah |
| `.errors selesai E7K2` | Tandai ditangani tanpa menghapus bukti. Terbuka lagi bila muncul lagi |

Tidak ada DM otomatis per error atau ringkasan terjadwal secara default. Peringatan keamanan yang sudah ada tetap jalan. Laporan hanya ke DM Owner (PN maupun LID).

**Penyimpanan.** Jurnal SQLite terpisah di `diagnostics/incidents.db` di samping database aplikasi. Satu baris per eksekusi bermasalah, penghitung per menit dan retensi hingga 30 hari dengan anggaran 32 MiB termasuk WAL. Lihat [arsitektur](../ARCHITECTURE.md) dan [uji penerimaan](../tests/services/incidents.test.ts).

**Aturan hitung**

- Bedakan: berhasil, berhasil lewat cadangan, gagal, parsial, belum terkonfirmasi, antrean penuh, dibatalkan, input keliru, akses ditolak.
- Satu perintah yang mencoba empat provider lalu gagal dihitung satu kegagalan pengguna. Empat percobaan tetap tampil di detail.
- Kelompokkan per command, tahap, provider, dan kode sebab. Tampilkan jumlah, persentase, waktu pertama dan terakhir, versi build, serta perubahan sejak versi sebelumnya.
- Pisahkan fakta, dugaan, tingkat keyakinan, dan tindakan. Data yang tidak ada ditandai tidak diketahui.
- Simpan durasi antre, metadata, transfer, proses, dan konfirmasi, jumlah bagian berhasil, serta kondisi server saat kejadian. Konfirmasi server WhatsApp bukan berarti penerima sudah membaca.
- Petakan command yang membalas teks gagal tetapi belum memanggil `markCommandFailure`.

**Contoh penulisan diagnosis (MediaFire).** Fakta: metadata HTTP 200, halaman HTTP 403 dengan challenge, satu uji BTCH HTTP 200 tanpa URL. Arah: masalah ada di pencarian URL, sebelum transfer. Belum diketahui: status file di browser dan sebab penolakan. Jangan menyimpulkan RAM kurang, IP diblokir permanen, atau file terhapus.

**Privasi.** Pakai daftar kolom yang diizinkan. Tanpa isi chat, URL lengkap, nama file pengguna, token, nomor, stack trace mentah, atau respons provider. Pengenal pengguna bila perlu bersifat sementara dan berganti berkala.

**Uji penerimaan**

- 100 kegagalan serupa di beberapa grup menjadi satu kelompok berisi 100 kejadian, nol DM otomatis.
- Cadangan sukses, putus saat menunggu konfirmasi, database penuh, restart, akses dicabut, ekspor aman, non-Owner ditolak.
- Jurnal gagal ditulis: `.health` menampilkan jumlah catatan terlewat tanpa loop error. Kalau proses mati total, pemantauan eksternal tetap diperlukan.

### 3.2 Dashboard web (opsional)

**Versi dasar tersedia di Bot 1 dan lokal.** [Cara menjalankan](../DEPLOY.md#dashboard-web-opsional). Melengkapi `.errors` saat laptop terbuka. Indeks Drive/Vault dan cermin Telegram menunggu penghasil metadata. Dua tab terpisah untuk Bot 1 (3847 melalui SSH) dan Bot 2 (3848 lokal) tersedia lewat menu `pnpm dev`.

Jika akses melalui domain diaktifkan kelak, gunakan satu alamat privat untuk dashboard Bot 1, `bot.muhayara.my.id`. Pilihan nama ini belum mengubah DNS, autentikasi atau akses lewat SSH.

- Service terpisah `wa-bot-dashboard.service`, `node:http`, HTML dan CSS minimal tanpa framework. Target RAM 25–40 MiB, `MemoryMax=96M`.
- Akses lewat SSH port-forward: `ssh -L 3847:127.0.0.1:3847 <host-vps>`. Tailscale dan Cloudflare Tunnel tidak diperlukan untuk kebutuhan sekarang.
- Bind hanya `127.0.0.1`, hanya baca, tanpa tombol restart atau hapus. Database dibuka dengan `new DatabaseSync(path, { readOnly: true })`.
- Pasang header `Content-Security-Policy`, `nosniff`, `X-Frame-Options: DENY`, `no-referrer`, `no-store`, batasi koneksi, dan `DASHBOARD_TOKEN` opsional.
- Tidak pernah membaca `.env`, `auth.db`, token, nomor, atau JID penuh.

| Panel | Isi |
|---|---|
| Service | Status Bot #1, uptime, restart, profil browser, RAM, swap, disk |
| Kesehatan | Backup lokal, Drive, dan cermin Telegram, waktu verifikasi, heartbeat, file temp |
| Telemetri | Sukses, gagal, ditolak, alert, top 10 command, rata-rata dan P95, filter kategori, 24 jam dan 7 hari |
| Kuota | CloudConvert, Groq, iLoveAPI, Gemini, HTTP 429, cooldown, kesehatan provider |
| Indeks | Cari metadata Drive dan Vault (nama, ukuran, tag, waktu) |
| Insiden | Data yang sama dengan `.errors` |

Rencana awal memuat panel log mentah yang disensor otomatis. Di sini diganti panel insiden, karena sensor pola bisa meloloskan data dan log asli sudah bisa dibaca lewat `journalctl` di SSH.

## 4. Penyimpanan

### 4.1 Pembagian peran

| Kebutuhan | `.drive` | `.vault` |
|---|---|---|
| File di bawah 1 GB (PDF, ZIP, arsip) | Utama | Hanya yang kecil |
| Batas bot | Mengikuti WhatsApp, disk, dan konfigurasi | [Kirim 50 MB, unduh 20 MB](https://core.telegram.org/bots/faq) |
| Folder dan tautan berbagi | Ya | Tidak |
| Cocok untuk | Kerja, kuliah, arsip | Catatan, dokumen kecil, stiker, cermin backup |

File di atas 20 MB tidak bisa ditarik kembali lewat bot dari Telegram. Untuk kebutuhan file sekarang, `.drive` yang utama dan `.vault` pelengkap.

### 4.2 `.drive`

| Perintah | Fungsi |
|---|---|
| `.drive up [folder] [nama]` (balas file) | Unggah dari WA, verifikasi ukuran, bersihkan temp |
| `.drive ls [folder]` | Daftar isi, 15–20 item per pesan |
| `.drive find <kata>` | Cari di indeks lokal, `--live` untuk cari langsung |
| `.drive info <path>` | Ukuran, tipe, waktu ubah, ID |
| `.drive get <path>` | Kirim file ke WA |
| `.drive share <path>` | Tautan publik (siapa pun yang punya link), pakai konfirmasi |
| `.drive mkdir <folder>` | Buat folder |
| `.drive mv <lama> <baru>` | Pindah atau ganti nama |
| `.drive rm <path>` lalu `.drive confirm <kode>` | Pindah ke Trash Drive (bisa dipulihkan 30 hari) |
| `.drive sync-index` | Segarkan indeks, dengan batas jumlah entri |
| `.drive quota` | Sisa ruang |

**Keamanan**

- Root terkunci di `gdrive:Bot-Storage`. Folder `gdrive:Backup-wabot/` tidak boleh tersentuh.
- Kunci root hanya berlaku di kode. Untuk lapisan tambahan, pertimbangkan remote terpisah dengan `root_folder_id` folder tersebut. Token dengan scope penuh tetap punya akses luas, jadi ini belum isolasi total.
- `execFile("rclone", [...])` tanpa shell. Tolak `..`, `/` di awal, karakter kontrol, dan prefix remote lain. Nama file sementara dibuat oleh bot.
- Tanpa hapus folder rekursif dari command cepat. Catat audit untuk tulis, hapus, dan berbagi.

**File sampai 1 GB: yang perlu diubah**

| Batas di kode sekarang | Dampak |
|---|---|
| Unduhan media masuk default 35 MB | `.drive up` perlu batas sendiri |
| Unduhan media masuk maksimum 180 detik | 1 GB butuh rata-rata sekitar 6 MB/s |
| Pengiriman media maksimum 120 detik | 1 GB butuh rata-rata sekitar 9 MB/s |
| `MAX_MEDIA_MB` default 200 | `.drive get` di atas batas perlu dibagi per bagian atau diberi tautan |
| `DownloadBudget` 256 MiB | File besar harus berjalan sendirian |

- Usulan batas awal Antigravity (unggah 200 MB, unduh 128 MB) di bawah kebutuhan. Naikkan bertahap setelah diukur: 200 MB, 500 MB, lalu 1 GB.
- Disk: hitung sekitar dua kali ukuran file saat kirim ke WA karena ada salinan terenkripsi.
- Pembagian per bagian bisa meniru pola MediaFire yang sudah ada.
- `rclone` yang dipanggil bot ikut dihitung dalam `MemoryMax=768M` milik `wa-bot.service`. Mulai dengan `--transfers=1 --checkers=2 --buffer-size=16M`, satu pekerjaan sekaligus, lalu ukur.
- Akun OAuth berstatus *Testing* membuat refresh token habis tiap 7 hari.

**Konfigurasi usulan**

```env
DRIVE_ENABLED=false
DRIVE_RCLONE_REMOTE=gdrive
DRIVE_RCLONE_ROOT=Bot-Storage
DRIVE_MAX_UPLOAD_MB=200
DRIVE_MAX_DOWNLOAD_MB=200
DRIVE_USE_TRASH=true
```

**Komponen:** `src/services/storage/drive-service.ts`, `drive-index.ts`, `src/commands/owner/drive.ts`.

**Uji:** path traversal, injeksi argumen, kode kedaluwarsa atau salah, isolasi dari folder backup, pemakaian di grup, lalu uji nyata di `Bot-Storage-Test`.

### 4.3 `.vault`

| Perintah | Fungsi |
|---|---|
| `.vault save [tag1,tag2] [catatan]` (balas pesan) | Kirim ke channel privat dan catat di indeks |
| `.vault find <kata atau tag>` | Cari nama, catatan, tag |
| `.vault get <id>` | Kirim balik ke WA, atau tautan pesan bila lebih dari 20 MB |
| `.vault list [tag atau tipe]` | 10–15 item terbaru |
| `.vault tag <id> <tag>` | Ubah tag tanpa unggah ulang |
| `.vault rm <id>` lalu konfirmasi | Hapus pesan dan indeks |
| `.vault stats` | Jumlah, ukuran, distribusi |

Isi yang cocok: dokumen kecil, referensi, audio penting, catatan cepat, stiker favorit, dan (opsional) hasil `.ig`, `.tt`, `.yt`, atau `.transcribe` yang masih dalam batas.

**Aturan**

- Channel khusus tanpa username publik, anggotanya hanya Owner dan bot.
- Tanpa password, `.env`, atau kredensial mentah. URL `getFile` memuat token bot, jadi jangan masuk log.
- Hasil `.rvo` dari media sekali lihat tidak diarsipkan, karena pengirimnya tidak berniat media itu disimpan.
- Penghapusan pesan lama perlu diuji. [Dokumentasi `deleteMessage`](https://core.telegram.org/bots/api/methods/deletemessage.md) mencantumkan batas 48 jam dan juga hak hapus admin channel, jadi klaim "tanpa batas" belum pasti. Jika gagal, pertahankan entri dan minta Owner menghapus manual.

**Indeks**

```sql
CREATE TABLE IF NOT EXISTS vault_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_chat_id TEXT NOT NULL,
  tg_message_id INTEGER NOT NULL,
  tg_file_id TEXT,
  kind TEXT NOT NULL,      -- document | photo | video | audio | sticker | note
  file_name TEXT,
  mime_type TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  tags TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,    -- manual | backup | sticker | downloader
  created_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS vault_items_fts USING fts5(
  file_name, tags, note, content='vault_items', content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS vault_ai AFTER INSERT ON vault_items BEGIN
  INSERT INTO vault_items_fts(rowid, file_name, tags, note)
  VALUES (new.id, new.file_name, new.tags, new.note);
END;
CREATE TRIGGER IF NOT EXISTS vault_ad AFTER DELETE ON vault_items BEGIN
  INSERT INTO vault_items_fts(vault_items_fts, rowid, file_name, tags, note)
  VALUES ('delete', old.id, old.file_name, old.tags, old.note);
END;
CREATE TRIGGER IF NOT EXISTS vault_au AFTER UPDATE ON vault_items BEGIN
  INSERT INTO vault_items_fts(vault_items_fts, rowid, file_name, tags, note)
  VALUES ('delete', old.id, old.file_name, old.tags, old.note);
  INSERT INTO vault_items_fts(rowid, file_name, tags, note)
  VALUES (new.id, new.file_name, new.tags, new.note);
END;
```

Tanpa trigger, indeks jenis ini tidak terisi sendiri (sudah diuji). FTS5 tersedia di Node 22.24.0 pada lingkungan uji, versi di VPS tetap perlu dicek.

**Konfigurasi:** `TELEGRAM_VAULT_ENABLED=false`, `TELEGRAM_VAULT_CHAT_ID`, memakai `TELEGRAM_BOT_TOKEN` yang ada. **Komponen:** `src/services/storage/telegram-vault.ts`.

### 4.4 Cermin backup ke Telegram

- Kirim `bot.db.gz` mingguan sebagai salinan kedua selain Drive.
- **Enkripsi dulu** (misalnya `age` atau `gpg`) karena database berisi data pengguna. Kunci pemulihan disimpan di luar VPS.
- Uji pemulihan dari salinan Telegram, bukan hanya keberhasilan unggah.
- Kegagalan cermin tidak mengubah status backup lokal dan Drive.

### 4.5 Stiker

Gabungan Sticker Universe dan arsip stiker Vault: satu fitur stiker, Telegram hanya cadangan opsional.

- **Pribadi:** balas stiker dengan `.favorit tambah panik`, cari dengan `.caristiker panik`, pilih nomor. Hasil hanya berlaku untuk peminta di chat itu. Mulai dari tag manual dan sinonim Indonesia.
- **Paket grup:** anggota mengusulkan, admin menyetujui. Ada hapus, batas ruang, dan daftar terpopuler. Tidak mengarsipkan semua stiker yang lewat. Koleksi pribadi dan grup terpisah.
- **Penyimpanan:** cegah duplikat byte identik. Bedakan statis, animasi, dan bersuara. Visual sama dengan suara beda tetap dua entri. Hapus salinan saat izin dan referensi terakhir hilang.
- **Ekspor ke paket Telegram (opsional):** stiker animasi WebP perlu konversi format, suara tidak ikut.
- **Eksperimen:** cari dengan kalimat situasi, rekomendasi tag, liga mingguan atas permintaan admin, voting anonim. Analisis gambar oleh layanan luar hanya dengan izin.

## 5. Downloader generasi kedua

**Prioritas 55, diterapkan lokal.** Lihat [hasil uji tiga grup](../docs/history/2026-12.md#prioritas-55-downloader-generasi-kedua). Peringkat memakai minimal lima hasil per jalur setara. Penggabungan mencakup metadata YouTube publik dan transfer MediaFire tunggal terverifikasi. `.antrean` menampilkan tahap serta progres yang tersedia. `.health provider` merangkum tahapan hasil.

- **Peringkat dari hasil akhir:** bedakan sukses metadata, URL terbaca, format sesuai, dan terkirim. Provider cepat yang sering memberi URL kosong turun peringkat, dengan jendela sampel minimum. Pilihan kualitas dan kebijakan biaya tetap dihormati. Jangan kirim tautan ke semua provider sekaligus.
- **Satu pekerjaan untuk permintaan identik:** mulai dari metadata publik. Berbagi transfer hanya bila sumber, kualitas, format, dan izin cocok. Pengiriman, pembatalan, dan statistik tetap per peminta. Sumber pribadi dan URL bertanda tangan tidak dibagi.
- **Kemajuan:** `.antrean` menampilkan tahap, bagian terkonfirmasi, dan estimasi bila datanya cukup. Alasan gagal dibuat spesifik, tanpa spam.
- **Lanjut setelah putus.** Gunakan `.mediafire lanjut <kode>` bila ditawarkan. Tiket sekali pakai terikat pada pengirim dan chat selama 15 menit, hilang saat restart atau akses dicabut. Bot memeriksa ulang ukuran, identitas, hash dan Range. Setelah 22 bagian terkonfirmasi, transfer berlanjut dari bagian 23 dengan keadaan SHA-256 sebelumnya. Saat konfirmasi meragukan, bot meminta pengguna mengecek.
- **Tolok ukur:** tingkat berhasil, P95, kuota per file sukses, kiriman ganda, byte terbuang. Uji dua grup, sumber lambat, file berganti, HTTP 429, CDN kedaluwarsa, koneksi putus.

## 6. Muhayara Radar

Mengubah sumber publik pilihan menjadi daftar kabar yang bisa ditelusuri. Sasaran awal grup Info AI. Gold tetap terpisah agar tidak tertahan proses ringkasan.

- **Sumber:** RSS resmi, catatan rilis, GitHub Releases. Sumber komunitas ditandai sebagai petunjuk sampai ada bukti primer. Hanya akses yang diizinkan.
- **Seleksi:** topik seperti API gratis, penutupan model, perubahan kuota, alat open source. Skor dari sumber, kebaruan, relevansi, urgensi. Perubahan Baileys dan layanan yang dipakai bot diprioritaskan.
- **Deduplikasi:** cocokkan URL, proyek, versi, dan jenis perubahan. Satu kartu per rilis dengan tautan primer. Perubahan syarat ditampilkan sebagai koreksi. Tanggal atau kuota tidak ditebak.
- **Alur:** `.radar masuk`, `.radar lihat R12`, `.radar kirim R12` (sekali, ke tujuan yang disetujui), `.radar bisu topik`. Cek izin grup, cegah duplikasi saat restart, mulai dari pratinjau.
- **Efisiensi:** cek perubahan HTTP, interval per sumber, jeda saat dibatasi, aturan dulu baru AI. Isi situs diperlakukan sebagai data, bukan perintah. Ukur jeda penemuan terpisah dari jeda persetujuan.
- **Eksperimen (Radar Dampak):** cocokkan pengumuman dengan dependensi dan command yang memakainya, tampilkan tes yang perlu diulang. Tanpa membaca kunci atau memperbarui kode otomatis.

## 7. Struk, privasi, dan rekap

### `.receipt`

Ekstrak toko, tanggal, item, jumlah, diskon, pajak, biaya layanan, total. Cek selisih sebelum menyimpan, izinkan koreksi dan bagi tagihan. Angka buram tidak ditebak. Proses di DM. **Foto dihapus setelah selesai** dan ringkasan disimpan hanya bila diminta. Arsip ke Drive atau Vault hanya atas perintah eksplisit. Nomor kartu, rekening, dan ID transaksi tidak dicatat.

### `.redact`

Gambar JPEG/PNG dan PDF di DM. Bot hanya memeriksa salinan yang diterima.

1. `.redact cek`: kategori dan jumlah temuan (GPS, email, identitas, QR, wajah) tanpa mengulang nilainya.
2. `.redact metadata`: salinan tanpa metadata terpilih. Isi piksel dan teks tetap terlihat.
3. `.redact pilih`: pilih area, konfirmasi bila ragu. Gambar diganti pikselnya permanen. PDF harus membuang isi di bawah area dan memeriksa komentar, lampiran, metadata, lapisan teks.
4. Buka ulang hasil, uji ekstraksi teks dan QR, jelaskan yang belum diperiksa, minta tinjauan visual.

Beri peringatan untuk dokumen bertanda tangan digital. OCR eksternal hanya dengan persetujuan. Referensi: [metadata lokasi foto](https://support.apple.com/guide/personal-safety/manage-location-metadata-in-photos-ips0d7a5df82/web), [konten tersembunyi PDF](https://helpx.adobe.com/uk/acrobat/desktop/protect-documents/redact-pdfs/sanitize.html).

### `.wrapped`

Rekap pribadi lewat DM: lima command favorit, hari teraktif, unduhan per platform, stiker favorit, pencapaian. Statistik command sekarang agregat global dan statistik unduhan per pengguna kumulatif, jadi rekap per periode butuh penghitung baru. Tampilkan cakupan tanggal sebenarnya, sediakan opsi keluar dan hapus. Rekap grup cukup agregat.

## 8. VPS kedua

Hanya bila pengukuran menunjukkan perlu kapasitas tambahan.

| VPS A | VPS B |
|---|---|
| Sesi WhatsApp, whitelist, router, SQLite utama, antrean, konfirmasi kirim | Radar, baca metadata, OCR pilihan, tugas berat |
| Otorisasi sebelum mulai dan sebelum kirim | Jenis tugas, waktu, RAM, dan ukuran dibatasi |
| Pemilik status akhir dan statistik | Mengembalikan hasil dengan ID tugas, tanpa sesi WhatsApp |

- Kanal privat terautentikasi, ID tugas unik, masa berlaku, pembatalan, pembersihan file.
- B mati: A tetap melayani perintah ringan. A mati: B tidak otomatis mengambil alih.
- Jika tujuannya ketersediaan: A aktif, B cadangan dengan pemulihan teruji, satu penulis database, proses lama dipastikan berhenti. Jangan berbagi SQLite aktif atau menjalankan sesi yang sama dua kali.
- Hitung lalu lintas antarserver. ZIP 3,88 GiB yang diunduh di B menambah sekitar 3,88 GiB transfer ke A sebelum unggah ke WhatsApp.

## 9. Ketergantungan

Ini bukan jadwal. Gunakan untuk melihat apa yang ikut dikerjakan saat memilih satu fitur.

| Fitur | Butuh lebih dulu | Bisa berdiri sendiri |
|---|---|---|
| `.errors` | 53 · ID eksekusi dan status hasil | Ya |
| Dashboard | Sumber datanya (`.errors`, indeks) | Versi dasar bisa dari audit yang ada |
| `.drive` | Prasyarat bab 1, konfirmasi dua langkah | Ya |
| `.vault` | Channel privat, konfirmasi dua langkah | Ya |
| Cermin backup | Channel privat, enkripsi | Ya, tanpa command `.vault` |
| Stiker | Indeks pencarian | Ya |
| Downloader generasi kedua | Lebih mudah dinilai setelah ada ID eksekusi | Sebagian |
| Radar | Konfirmasi dua langkah | Ya |
| `.wrapped` | Penghitung per periode | Ya |
| VPS kedua | Data beban nyata | Tidak |

**Sebelum fitur mana pun jalan di VPS:** ukur RAM, puncak swap, dan disk kosong saat beban ramai. Batas `MemoryMax` (768M bot utama, 512M Bot #3 di berkas unit repo, ditambah 96M dashboard) melebihi RAM fisik. Itu batas atas, bukan pemakaian, tetapi tetap perlu diawasi.

## 10. Yang belum diputuskan

1. Fitur berikutnya setelah dashboard web dasar.
2. Berapa `MAX_MEDIA_MB` di VPS, dan untuk file di atasnya: dibagi per bagian atau diberi tautan.
3. `.vault` masih diperlukan, atau cukup cermin backup dan stiker. Channel privatnya sudah ada atau belum.
4. Sumber Radar dan siapa yang boleh menyetujui publikasi.
5. VPS kedua untuk kapasitas, pemulihan, atau nomor lain.
