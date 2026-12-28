# Rencana pengembangan aktif Muhayara.Kai

**Acuan perencanaan untuk semua agen AI.** Dokumen ini menggabungkan dua rancangan pada 27 Desember 2026. Lihat [progres](progress.md) untuk pekerjaan berjalan, [PRD](../PRD.md) untuk fitur aktif dan [backlog](backlog.md) untuk ide yang ditunda.

Jejak eksekusi, kotak masuk insiden dan Downloader generasi kedua sudah diterapkan. Dashboard dasar Bot 1 sudah bisa diakses Owner lewat Cloudflare Access. [Pengembangan dashboard bagian C](#33-bagian-c-pengembangan-dashboard) sudah mencakup Pusat insiden, pemantauan provider dan backup, riwayat rilis, grafik performa serta monitor antrean di Bot 2. Keempat tahap selesai lokal. Nomor bab hanya untuk navigasi. Lihat [ketergantungan](#9-ketergantungan) dan [keputusan yang masih terbuka](#10-yang-belum-diputuskan) sebelum memilih pekerjaan.

## 0. Keputusan dan batasan

| Hal | Ketetapan |
|---|---|
| Tempat fitur baru | Bot #1 saja. Bot 2 di PC tetap untuk pengujian, Bot #3 di luar rencana ini |
| Ukuran file | Ringan sampai sedang, umumnya di bawah 1 GB (PDF, ZIP, dan sejenisnya) |
| Cara mengecek bot | Dashboard Owner lewat Cloudflare Access, DM WhatsApp dan SSH dari laptop ke VPS |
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

Owner sudah mengonfirmasi [login tunggal](../DEPLOY.md#login-owner-melalui-cloudflare-access) di [dashboard Bot 1](https://bot.muhayara.my.id/) tanpa memasukkan token kedua. Pertahankan SSH dengan token sebagai cadangan.

- Service terpisah `wa-bot-dashboard.service`, `node:http`, HTML dan CSS minimal tanpa framework. Target RAM 25–40 MiB, `MemoryMax=96M`.
- Akses lewat SSH port-forward: `ssh -L 3847:127.0.0.1:3847 <host-vps>`. Jalur domain menggunakan Cloudflare Tunnel.
- Bind hanya `127.0.0.1`, hanya baca, tanpa tombol restart atau hapus. Database dibuka dengan `new DatabaseSync(path, { readOnly: true })`.
- Pertahankan header keamanan, batas koneksi dan validasi akses untuk halaman maupun seluruh API.
- Server tidak memuat `.env` atau `auth.db`. Token dan JWT hanya untuk autentikasi. Jangan tampilkan kredensial, nomor atau JID pada panel, data statistik maupun log.

| Panel | Isi |
|---|---|
| Ringkasan | Aktivitas, sukses, insiden, penolakan, alert, perintah teratas, rata-rata dan P95. Filter kategori dan periode 24 jam atau 7 hari. Grafik performa juga mendukung 30 hari |
| Insiden | Pusat insiden di Bot 2 dengan filter, 20 kelompok per halaman, detail sesuai permintaan serta perbandingan periode dan versi |
| Layanan | WhatsApp, tunnel, heartbeat, restart, RAM, swap, disk, file sementara, backup, versi aktif, riwayat rilis, koneksi dan aktivitas antrean |
| Kuota & API | Pemakaian API harian, HTTP 429, percobaan provider downloader, kegagalan, cadangan, P95 dan cooldown |
| Indeks | Antarmuka pencarian tersedia. Isi Drive dan Vault masih menunggu sumber metadata |

Rencana awal memuat panel log mentah yang disensor otomatis. Di sini diganti panel insiden, karena sensor pola bisa meloloskan data dan log asli sudah bisa dibaca lewat `journalctl` di SSH.

### 3.3 Bagian C. Pengembangan dashboard

**Keempat tahap diterapkan lokal di Bot 2.** Targetnya Owner bisa membuka dashboard di HP dan dalam dua menit mengetahui perintah mana yang paling sering bermasalah, tahap yang gagal, serta apakah hasilnya membaik setelah pembaruan. Manfaatkan lima tab yang ada. Dashboard tetap hanya baca dan tidak mengirim DM otomatis.

#### Ketepatan angka dan Pusat insiden

**Diperbaiki di Bot 2.** [Pembaca jurnal](../src/dashboard/issues.ts) menghitung kelompok terbuka sebelum pembatasan halaman. [Uji regresi](../tests/dashboard.test.ts) dengan 100 kelompok terbaru selesai dan satu kelompok lama terbuka kini menghasilkan 1 kelompok terbuka. [Antarmuka](../dashboard/dashboard.js) menandai sampel di bawah 20 permintaan dan membatasi daftar menjadi 20 kelompok per halaman.

- Hitung total kelompok terbuka di server untuk seluruh periode dan kategori terpilih. Terapkan filter status, perintah, ID insiden, provider dan kode sebelum membatasi halaman. Sediakan urutan terbanyak atau terbaru dengan urutan ID yang konsisten bila nilainya sama. Ambil detail hanya ketika dibuka.
- Di Ringkasan, tampilkan tiga masalah terbuka dengan kejadian terbanyak. Ketuk satu baris untuk membuka Insiden dengan filter tetap aktif. Tampilkan jumlah kejadian, jumlah permintaan perintah itu, waktu terakhir, tahapan, kode, dan saran pemeriksaan. Bedakan fakta yang tercatat dari dugaan penyebab. Sediakan salin `.errors <ID>` untuk tindak lanjut di DM Owner.
- Gunakan [jurnal yang ada](../src/services/health/incidents.ts) tanpa migrasi untuk membandingkan periode sebelumnya dan dua versi terakhir yang punya sampel untuk perintah tersebut. Hitung satu hasil akhir per permintaan meski beberapa provider dicoba. Sesuai `.errors`, insiden meliputi gagal, parsial, belum terkonfirmasi dan antrean penuh. Cadangan yang berhasil masuk sukses. Pisahkan pembatalan dan penolakan.
- Contoh sintetis untuk `.dl` dengan penyebab yang sama. Versi A mengalami 8 kejadian dari 40 permintaan (20%), versi B mengalami 4 dari 10 (40%). Tampilkan kedua pecahan beserta peringatan sampel kecil. Jangan simpulkan pembaruan sebagai penyebab. Tandai versi tak dikenal, data terpotong dan pembanding kosong.

**Lulus bila** contoh 101 kelompok menghasilkan 1 terbuka yang bisa ditemukan, status selesai yang kambuh muncul kembali, dan angka cocok dengan jurnal pada rentang serta perintah yang sama. Bila jurnal tidak tersedia, tampilkan keterbatasan data dan pertahankan ringkasan dari audit bila tersedia.

#### Provider Monitor dan Backup Monitor

**Diterapkan lokal di Bot 2.** Kuota & API memisahkan jendela permintaan per platform dan percobaan per jalur. Layanan menampilkan hingga 12 percobaan serta mendeteksi keterlambatan setelah tujuh hari ditambah satu jam dari percobaan mingguan terakhir. [Pemeriksaan Drive opsional](../DEPLOY.md#bukti-salinan-drive-dan-uji-pemulihan) menyediakan bukti kecocokan dan uji pemulihan untuk unggahan yang sama.

| Panel | Pengembangan | Bukti yang diperlukan |
|---|---|---|
| Kuota & API | Tampilkan per platform berapa kali provider dicoba, memberi hasil, beralih ke cadangan dan menghasilkan kiriman. Tampilkan latensi, jumlah sampel, alasan gagal dan sisa cooldown | Perluas ringkasan [metrik provider](../src/services/downloader/provider-metrics.ts) dengan angka yang benar-benar tersedia. Pisahkan jumlah file dari jumlah permintaan. Sampel bergulir hingga 100 per rute dapat hilang saat restart. Jangan menjumlahkan ulang sampel yang tumpang tindih |
| Layanan | Tampilkan umur backup lokal terverifikasi dan unggahan Drive terakhir yang berhasil, percobaan terakhir, keterlambatan jadwal dan riwayat manual atau mingguan | [Laporan backup](../scripts/backup-status.mjs) menyimpan riwayat terbatas. Bedakan verifikasi lokal, unggahan, pemeriksaan salinan jarak jauh dan uji pemulihan. Hanya beri tanda berhasil jika ada bukti untuk langkah itu. Dashboard tidak menjalankan rclone |

**Lulus bila** provider pertama gagal lalu cadangan mengirim satu file tercatat sebagai dua percobaan dan satu permintaan sukses. Backup lokal sukses dengan Drive gagal tetap menampilkan kegagalan terbaru dan tanggal unggahan sukses sebelumnya.

#### Riwayat rilis dan grafik performa

**Diterapkan lokal di Bot 2.** [Pengujian](../docs/history/2026-12.md#riwayat-rilis-dan-grafik-performa) mencakup tiga grup, retensi 31 hari sintetis dan pembacaan serentak. [Panduan operator](../DEPLOY.md#dashboard-web-opsional) menjelaskan batas pemasangan pertama.

- **Riwayat rilis di Layanan.** Catat waktu, versi lama dan baru, hasil update serta versi yang benar-benar aktif menurut heartbeat. Bedakan update gagal, restart biasa dan koneksi WhatsApp pulih. Penanda versi terakhir dan waktu perintah pertama belum cukup untuk menyimpulkan waktu deploy. Gunakan catatan ringkas dari proses update, tanpa akses shell dari web.
- **Grafik di Ringkasan.** Tambahkan tren CPU, RSS bot, RAM host, swap, volume, rasio insiden dan P95 untuk 24 jam, 7 dan 30 hari. Tandai rilis di grafik. Latensi mengukur pemrosesan bot hingga tahap yang dicatat audit. Waktu tampil di HP tidak terukur. Saat ini audit dibatasi 20.000 baris sebelum filter kategori, sehingga cakupan sampel perlu terlihat.
- **Biaya penyimpanan.** Gunakan sampel per menit dari proses yang sudah berjalan, ringkasan per jam untuk periode panjang dan penyimpanan terpisah dengan batas awal 16 MiB termasuk WAL. Ukur dulu di Bot 2. Simpan puncak dan jumlah sampel. Gunakan histogram gabungan untuk perkiraan P95 jangka panjang, hindari merata-ratakan P95. Tampilkan jeda data bila bot mati atau retensi lebih pendek dari 30 hari.

**Lulus bila** restart tidak menambah rilis palsu, lonjakan RAM tetap terlihat setelah agregasi, dan interval tanpa data terlihat kosong. Kegagalan pencatatan metrik tidak boleh menghentikan bot.

#### Aktivitas antrean saat ini

**Diterapkan lokal di Bot 2.** Layanan memisahkan permintaan bertiket dan pemakaian sepuluh jalur. [Pengujian](../docs/history/2026-12.md#monitor-antrean-dashboard) mencakup pembatalan, metadata bersama, sampel terlambat, restart dan penghentian pengambilan data. [Panduan operator](../DEPLOY.md#dashboard-web-opsional).

Tampilkan jumlah pekerjaan berjalan, menunggu, umur tunggu terlama dan tahap per jenis pekerjaan yang sudah terpantau. Sertakan waktu sampel dan status kedaluwarsa. Jangan tampilkan isi pesan, URL media, nama grup atau identitas pengirim. Pertahankan pembaruan umum 30 detik. Untuk pembaruan lima detik, gunakan ringkasan kecil terpisah ketika panel terlihat dan sumber cukup segar. Hindari membaca ulang seluruh audit tiap kali.

**Lulus bila** pekerjaan selesai atau batal hilang dari hitungan, heartbeat lama tidak dianggap antrean kosong, dan pembaruan berhenti ketika tab tersembunyi atau dijeda.

#### Verifikasi untuk setiap tahap setelah disetujui

- Uji Bot 2 dengan beberapa grup sintetis dan skenario tanpa data, restart, sumber terlambat, kegagalan parsial dan pemulihan. Bandingkan RAM, CPU, waktu respons dashboard dan P95 perintah dengan beban yang sama sebelum dan sesudah perubahan.
- Simulasikan 2 CPU dan 768 MiB untuk bot. Uji dashboard terpisah dengan batas [unit layanan](../deploy/systemd/wa-bot-dashboard.service) 96 MiB dan kuota CPU 30%. Ukur juga beban gabungan terhadap RAM host 887 MiB.
- Periksa layar HP 320 dan 390 piksel serta desktop. Uji login tunggal Owner, penolakan akses tanpa autentikasi, token jalur SSH dan penyamaran data pada setiap respons API. Pertahankan isolasi Bot 1 dan Bot 2.
- Kerjakan tiap tahap terpisah. Belum ada persetujuan untuk menambah layanan, mengubah konfigurasi VPS atau mengaktifkan indeks Drive/Vault.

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

1. Pilihan pengembangan sesudah empat tahap [dashboard bagian C](#33-bagian-c-pengembangan-dashboard).
2. Berapa `MAX_MEDIA_MB` di VPS, dan untuk file di atasnya: dibagi per bagian atau diberi tautan.
3. `.vault` masih diperlukan, atau cukup cermin backup dan stiker. Channel privatnya sudah ada atau belum.
4. Sumber Radar dan siapa yang boleh menyetujui publikasi.
5. VPS kedua untuk kapasitas, pemulihan, atau nomor lain.
