# Arsitektur Muhayara.Kai

**Untuk pengembang dan peninjau kode.** Dokumen ini menjelaskan alur satu pesan, letak data, batas sumber daya, dan dampak perubahan pada tiga instans. Acuan awal adalah kode di `3c27fee`. Periksa kembali berkas yang ditautkan ketika implementasi berubah.

[Perilaku produk](PRD.md) · [Operasi Azure](DEPLOY.md) · [Panduan kontribusi](AGENTS.md) · [Rencana aktif](tasks/PLAN.md)

## 1. Bentuk sistem

Setiap instans menjalankan satu proses Node.js dari [src/index.ts](src/index.ts). Proses itu menyusun layanan, mendaftarkan command, membuka sesi WhatsApp dan mengelola pekerjaan latar belakang. Antrean dan cache berada di memori proses. SQLite menyimpan data yang harus bertahan setelah restart. FFmpeg, FFprobe, yt-dlp dan Python dijalankan sebagai proses anak sesuai kebutuhan.

```mermaid
flowchart LR
    WA[WhatsApp] <--> CM[ConnectionManager dan Baileys]
    CM --> I[IntakeFilter]
    I --> N[Normalizer dan BotContext]
    N --> H[Hook grup]
    H --> R[Router dan Registry]
    R --> C[Command]
    C --> S[Layanan domain dan antrean]
    S --> X[API dan CDN]
    S --> W[FFmpeg, yt-dlp, Python]
    S --> T[(Berkas sementara)]
    R --> DB[(bot.db)]
    S --> DB
    CM --> A[(Auth terpisah)]
    C --> O[Sender]
    O --> CM
    G[Gold opsional] --> O
    P[Scheduler] --> O
    P --> DB
```

Diagram menampilkan jalur utama. Ada juga peristiwa status kiriman, perubahan peserta grup dan koneksi yang ditangani langsung oleh `ConnectionManager`. Semua command memakai [BotContext](src/core/types.ts). Hanya lapisan koneksi dan transport yang perlu mengetahui socket Baileys.

### Batas antarinstans

| Instans | Lokasi dan tujuan | Identitas dan data |
|---|---|---|
| Bot 1 | Azure, layanan utama `wa-bot.service` | `.env`, whitelist, `data/bot.db` dan `data/auth.db` |
| Bot 2 | PC, pengujian sebelum rilis | `.env` milik PC, nomor uji, seluruh data operasional di `data/dev/` |
| Bot 3 | Azure, akun pribadi `wa-bot-self.service` | `.env.self`, mode `self`, `data-self/bot.db` dan `data-self/auth.db` |

Ini profil proyek yang dituju. Nilai bawaan parser dan contoh konfigurasi dapat berbeda. Dua unit di [deploy/systemd](deploy/systemd) menunjuk ke direktori kerja dan `dist/index.js` yang sama. Mereka memisahkan proses dan data, tetapi pembaruan build di lokasi itu berdampak pada kode yang dapat dimuat keduanya. Lihat [aturan rilis](DEPLOY.md#4-memperbarui-bot-1).

## 2. Perjalanan sebuah pesan

1. **Terima dan kelompokkan.** [connection.ts](src/core/connection.ts) memeriksa generasi socket dan status penghentian. Pada `messages.upsert`, beberapa metadata diproses sebelum filter. Hanya `notify` diteruskan sebagai kandidat command. Dalam satu batch, pesan satu chat diproses berurutan, sedangkan chat lain dapat berjalan bersamaan. Ini tidak menjamin urutan global antarbatch.
2. **Tolak pesan yang tidak layak.** [intake.ts](src/core/intake.ts) menyaring status/siaran, pesan usang, gema dari bot, ID duplikat dan pesan anak unggahan HD. Cache deduplikasi memakai pasangan chat dan ID pesan serta alias identitas DM. Cache hilang setelah restart.
3. **Bentuk konteks.** [normalizer.ts](src/core/normalizer.ts) membaca teks, kutipan dan media lalu menyusun konteks dengan identitas, izin dan fungsi balasan. Pemetaan nomor WhatsApp (PN) dan identitas alternatif (LID) memakai [jid.ts](src/utils/jid.ts) serta tabel `jid_mappings`. Properti protobuf yang bernilai bawaan bisa berada di prototipe. Periksa nilai aktual.
4. **Terapkan aturan grup.** [Hook pasif](src/core/hooks/passive-group-hooks.ts) dapat menghentikan pemrosesan sebelum command. Mode `self` melewati hook ini. Peristiwa peserta seperti sambutan diproses melalui jalur peristiwa grup.
5. **Pilih perintah dan periksa izin.** [Registry](src/core/registry.ts) memetakan nama dan alias unik serta memfilter `ENABLED_COMMANDS` saat registrasi. [Router](src/core/router.ts) memeriksa prefiks, akses, mute, pembatasan spam, izin command, cooldown, kuota dan kesiapan sumber daya. Command yang lolos dijalankan dalam konteks pekerjaan dan pelacakan file sementara.
6. **Proses dan kirim.** Handler menggunakan layanan domain, lalu membalas lewat fungsi konteks yang diteruskan ke [Sender](src/core/sender.ts). Pekerjaan yang memerlukan kepastian kirim menunggu konfirmasi server. Setelah selesai, pemilik sumber daya membersihkan file dan melepaskan kapasitas.
7. **Catat hasil.** Bila handler mengirim petunjuk setelah menolak masukan, tandai hasil sebelum membalas melalui [command-perf.ts](src/services/health/command-perf.ts). Router memakai hasil eksekusi untuk statistik, audit, Wrapped dan jurnal. Audit membedakan penolakan izin (`denied`) dan pembatasan (`limited`). Untuk masukan keliru, audit menyimpan status `failed` dengan rincian `outcome=invalid`.

### Aturan yang mudah salah ditafsirkan

- Di mode whitelist, grup yang diizinkan memberi akses dasar kepada anggotanya. Izin admin dan Owner tetap diperiksa. `DM_ONLY=true` masih membolehkan grup whitelist. Mengubahnya menjadi `false` saja juga tidak membuka semua grup. Owner dapat memulai pendaftaran grup melalui `.add` tanpa argumen dan tanpa mengutip pesan.
- Mode `owner` mengabaikan pengirim lain. Mode `everyone` melonggarkan izin dasar, tetapi tetap melalui pemeriksaan grup dan izin khusus. Mode `self` mensyaratkan `fromMe` dan memperhatikan blacklist grup serta pengecualian perintah kontrolnya. `.bl` hanya didaftarkan dalam mode ini.
- `ENABLED_COMMANDS` kosong tidak memfilter command. Mencantumkan nama utama atau satu alias mengaktifkan seluruh pemicu command itu. Misalnya, memilih `sac` juga mengaktifkan `ssoundc`.
- Untuk `permission: "owner"`, router memeriksa aktor dan mencocokkan tujuan DM dengan PN atau LID pengirim sebelum menjalankan pemeriksaan alat atau handler. Di luar mode self, DM administrasi harus masuk dari Owner. Kontrol `.bl` mode self tetap mengikuti aturan sendiri. Handler khusus DM harus memeriksa `ctx.isGroup` secara eksplisit, seperti [backup.ts](src/commands/owner/backup.ts).
- [group-access.ts](src/services/group-access.ts) memakai versi izin dan sinyal pembatalan. Akses baru tidak menghidupkan kembali pekerjaan lama. Periksa izin sebelum efek eksternal, termasuk setelah menunggu antrean. Pencabutan tidak dapat menarik kembali data yang sudah terkirim ke penyedia.

- [ConnectionManager](src/core/connection.ts) memeriksa satu hasil `groupParticipantsUpdate` untuk peserta yang diminta, termasuk kecocokan PN dan LID yang sudah dipetakan. Hanya status `200` yang mengonfirmasi tindakan. [Handler peserta](src/commands/group/participant.ts) membedakan penolakan dan hasil tanpa konfirmasi untuk balasan, audit dan pelacakan kegagalan. Cache grup dibuang setelah percobaan.
- [BotDatabase](src/services/db/store.ts) memakai savepoint SQLite saat menautkan LID ke PN, termasuk saat menambahkan pengguna ke whitelist. Jika penautan gagal, penambahan itu ikut dibatalkan. Pasangan yang sudah sinkron melewati penulisan ulang, kecuali ketika beberapa LID memakai PN yang sama dan urutan terakhir perlu dicatat. Statistik per platform dijumlahkan dengan waktu penggunaan terbaru. Pada penautan pertama, hanya pemilik pengingat `pending` dan `unconfirmed` yang diselaraskan, tanpa mengubah chat atau status. Bila LID berpindah nomor, transaksi melepas alias whitelist lama, menghapus sesi AI dan nama profil LID serta membatalkan pengingat aktif ke LID itu. Setelah transaksi berhasil, sinyal izin lama untuk LID dan PN sebelumnya dibatalkan. Izin Owner mengikuti PN terkini tanpa cache LID terpisah. Startup menyelaraskan baris lama yang sudah punya pemetaan. Operasi baru juga memeriksa pemetaan agar pekerjaan yang masih berjalan tidak membuat statistik terpisah lagi.

- **Nama profil.** Satu pembaruan nama menggabungkan PN dan LID unik sebelum mengakses SQLite. Store memakai ulang pernyataan SQL untuk pencarian dan penyimpanan. Perubahan nama dengan prioritas setara atau lebih tinggi langsung berlaku. Nama yang sama pada prioritas yang sama menyegarkan waktu paling sering sekali per 24 jam. Urutan sumber tetap profil WhatsApp, username lalu nama kontak.

## 3. Antrean dan batas sumber daya

Tujuannya menjaga balasan ringan tetap berjalan ketika pekerjaan media panjang sedang aktif. [ChatRotation](src/services/chat-queue.ts) membagi giliran chat di dalam antrean bersama. Kapasitas tidak dikalikan jumlah grup.

| Lapisan | Batas atau perilaku pada acuan ini |
|---|---|
| [MediaJobQueue](src/services/media-job-queue.ts) | Bawaan lima pekerjaan menunggu. Saat sibuk, satu chat tidak boleh mengambil semua posisi tunggu bila batas lebih dari satu. |
| [CommandJobs](src/services/command-jobs.ts) | Tiket milik pengirim di chat asal lewat [draftKey](src/core/draft-key.ts). `.batal` membatalkan tiket yang masih menunggu. |
| [Downloader](src/services/downloader/downloader-service.ts) | `DOWNLOAD_CONCURRENCY` bawaan 1, rentang 1–4. [Metadata YouTube](src/services/downloader/youtube-metadata-queue.ts) terpisah, maksimal dua proses aktif. |
| [StickerService](src/services/media/sticker-service.ts) | Jalur ringan, transkripsi, kompresi cloud dan analisis masing-masing satu pekerjaan aktif. [Komputasi berat bersama](src/services/media/resources.ts) satu aktif dan lima menunggu. |
| [AI](src/services/ai/ai-service.ts) | Dua slot global Gemini, maksimal delapan permintaan termasuk yang aktif. Percakapan AI diserialkan per chat, maksimal tiga permintaan per chat. |
| [MediaCapacity](src/services/media-capacity.ts) | Enam slot produksi dan batas unggah enam pekerjaan serta 256 MiB. Satu berkas dapat memakai batas konfigurasi saat memperoleh akses eksklusif. |
| [DownloadBudget](src/services/downloader/temp-budget.ts) | Anggaran berkas unduhan 256 MiB, termasuk yang menunggu pengiriman. Satu file besar dapat memperoleh pengecualian saat sendirian. |
| Sender | Antrean teks dan media masing-masing satu aktif. Batas mulai tiga per detik untuk teks dan dua per 1,5 detik untuk media. |

**Anggaran berkas tidak mengukur RAM.** Salinan terenkripsi, cache sistem operasi, proses anak dan memori di luar heap V8 tetap memakai sumber daya. [ResourceMonitor](src/services/health/resources.ts) dan `.health resources` membantu membaca kondisi sebenarnya. Batas systemd berlaku per layanan, sementara kedua bot Azure berbagi satu host.

### Adaptive Resource Guard

[Guard](src/services/health/resource-guard.ts) aktif di luar mode self sejak sebelum koneksi dimulai. Ia mengambil sampel awal dan setiap lima detik, lalu memilih tingkat tertinggi dari sinyal berikut.

| Sinyal | Sedang | Tinggi | Kritis |
|---|---:|---:|---:|
| RAM host atau unit | ≥60% | ≥75% | ≥90% |
| CPU host atau proses Node | ≥75% | ≥95% | — |
| Rata-rata jeda event loop | ≥30 ms | ≥100 ms | — |

RAM host memakai `MemTotal - MemAvailable` di Linux, dengan nilai total dan bebas dari OS sebagai cadangan. [Pembaca memori](src/utils/memory.ts) berbagi sampel hingga satu detik per proses untuk Guard, pemeriksaan media, riwayat, dashboard, `.info` dan `.health resources`. RSS hanya mengukur proses Node. RAM unit memakai `memory.current` dikurangi `inactive_file` terhadap `memory.max` jika dibatasi. Untuk host atau unit di atas 1536 MiB, tekanan RAM memakai sisa memori terhadap acuan 1536 MiB. Misalnya, tingkat Tinggi karena RAM baru berlaku bila tersisa paling banyak 384 MiB. Ini mencegah laptop yang masih punya beberapa GiB tersedia tertahan karena persentase penggunaan saja. CPU host memakai selisih waktu CPU antar-sampel termasuk kerja proses lain. CPU Node dan jeda memakai jendela hingga 60 detik milik `.info`. Pembatasan langsung meningkat. Tiga sampel berturut-turut di bawah tingkat aktif memulihkan satu tingkat. Setiap perubahan tingkat masuk log agregat.

[MediaCapacity](src/services/media-capacity.ts) memakai satu antrean dengan enam tempat tunggu bersama. Guard membatasi pekerjaan berat yang boleh mulai menjadi 6, 3, 0, 0 menurut urutan Normal hingga Kritis. Saat Kritis, permintaan berat baru ditolak. Tiket berat yang menunggu slot awal kedaluwarsa setelah 60 detik. Giliran chat melewati entri tertahan agar pekerjaan ringan bisa mendahului. Unduhan `.yt` mengambil slot sesudah menu divalidasi. Pembatalan dan pencabutan akses melepas tiket. Penurunan batas tidak mencabut slot aktif, termasuk saat menunggu provider atau konfirmasi. Batas komputasi, upload dan pemeriksaan RAM sebelum transkode tetap berlaku.

**Pemeriksaan media.** [Mediainfo](src/commands/media/mediainfo.ts) memakai slot Guard, lalu satu tiket antrean ringan untuk unduhan, FFprobe dan pembersihan. Pengiriman teks berlangsung setelah slot ringan dilepas. Pembatalan selama menunggu tidak membuat berkas. [Klasifikasi input](src/services/media/input-kind.ts) juga dipakai sebelum menjalankan worker QR dan menyiapkan foto untuk analisis struk atau prompt. Ukuran gambar terkompresi tidak menjamin dekode kecil. Operasi ini mengikuti Guard tanpa memesan kapasitas unggah hasil.

**Versi draf.** Router mengambil versi draf sebelum menunggu pemeriksaan admin dan prasyarat, lalu memeriksa kembali sebelum handler berjalan. Penambahan berkas PDF memakai slot berat. Draf kosong, status dan pembatalan tidak memerlukan slot. [Klasifikasi input](src/services/media/input-kind.ts) menyamakan keputusan penjaga kapasitas dan pemeriksaan alat. Memulai PDF dengan lampiran tetap memeriksa dependensi. Membatalkan stiker suara tidak memerlukan encoder. Setiap perubahan isi, penghapusan atau kedaluwarsa membatalkan sinyal penyelesaian yang menunggu. Saat pemrosesan berjalan, draf dikunci dan pekerja menerima daftar berkas tetap. Pemeriksaan identitas draf juga berlaku saat menyimpan struk, memasangkan stiker suara dan memilih kualitas YouTube.

### Contoh lintas layanan

**Dua grup meminta video YouTube yang sama.** Pencarian metadata yang bersamaan dapat berbagi satu proses untuk ID video yang dikenali, dengan parameter terbatas dan tanpa file cookie. Tautan lain mendapat kunci permintaan unik. Pelanggan dan menu kualitas tetap terikat pada pengirim dan chat. `.yt 0` tanpa kutipan melepas permintaan pemanggil. Jika pelanggan terakhir pergi, pencarian bisa dihentikan. Unduhan langsung dan pilihan kualitas memiliki sinyal tersendiri. Pembatalan melepaskan tiket yang menunggu slot berat, provider atau normalisasi, memberi sinyal ke yt-dlp dan HTTP, serta mencegah penyerahan hasil terlambat ke socket. Kiriman yang sudah diserahkan tetap menunggu konfirmasi.

**Pemilihan provider.** [ProviderMetrics](src/services/downloader/provider-metrics.ts) mencatat hingga 100 percobaan per platform dan jalur di RAM. Jalur setara dengan minimal lima hasil bersaing berdasarkan hasil akhir dan waktu respons. Hasil kosong dan format tidak cocok lebih merugikan peringkat daripada hilangnya konfirmasi. Jalur yang kurang sampel tetap di posisi awal. Asosiasi berkas dengan hasil kirim memakai referensi lemah. Tidak ada kueri tambahan untuk mengukur peringkat.

**Dokumen publik identik.** [PublicFlights](src/services/downloader/public-flights.ts) menggabungkan hingga lima pengikut dengan peminta pertama untuk URL MediaFire satu file tanpa parameter. Sebelum memakai ulang berkas, bot memeriksa metadata resmi publik tanpa kata sandi, ID, ukuran, format dan SHA-256. Peminta tetap memiliki konteks izin dan pengiriman masing-masing. Bila peminta awal batal atau verifikasi untuk berbagi tidak tersedia, pengikut yang masih berhak kembali ke jalur biasa. Ruang kerja terlindungi hingga semua pengiriman selesai. Tidak ada cache permanen.

**File MediaFire besar.** [shared-files.ts](src/services/downloader/shared-files.ts) memvalidasi sumber dan metadata, lalu meminta rentang byte secara berurutan. Ukuran bagian paling besar 128 MiB atau `MAX_MEDIA_MB` bila lebih kecil, maksimal 32 bagian. [public-links.ts](src/commands/downloader/public-links.ts) memakai satu slot transfer besar, memberikan giliran antrean baru per bagian, menunggu konfirmasi dan membersihkan direktori kerja. SHA-256 keseluruhan diperiksa sebelum bagian terakhir. Jika verifikasi gagal, bagian terdahulu sudah mungkin terkirim. [Tiket lanjut](src/services/downloader/mediafire-tickets.ts) mengikat pengirim, chat dan versi akses ke posisi terkonfirmasi. Maksimal 64 tiket di RAM selama 15 menit. Simpan salinan keadaan SHA-256 inkremental setiap kali satu bagian dikonfirmasi. Untuk melanjutkan, ambil ulang metadata dan CDN, cocokkan identitas, ukuran, nama, hash serta batas bagian, lalu periksa respons 206 dan rentang persis. Tidak ada tiket saat konfirmasi meragukan. Restart menghapus tiket. Estimasi `.antrean` memakai rata-rata lama siklus unduh hingga konfirmasi dari minimal dua bagian dalam percobaan saat ini.

**Transfer gambar.** [JereXD](src/services/downloader/jerexd-client.ts) membaca unggahan dari berkas dan menulis hasil per potongan ke berkas sementara. Bot memeriksa ukuran yang dilaporkan serta jumlah byte aktual, membatasi gambar hingga 35 MiB dan JSON hingga 256 KiB, lalu menghapus hasil parsial bila gagal. URL hasil dan avatar stiker kutipan melewati [pemeriksaan URL](src/services/downloader/url-guard.ts) pada setiap pengalihan. Avatar dibatasi 5 MiB dan 12 megapiksel sebelum dibuat menjadi gambar kecil.

**Pengingat saat koneksi putus.** [Scheduler](src/services/scheduler/scheduler-service.ts) membaca pekerjaan persisten, memeriksa koneksi dan akses, lalu mengklaim pengingat sebelum diserahkan ke WhatsApp. Hanya konfirmasi yang menjadikannya selesai. Satu timer mengikuti jadwal terdekat dari indeks SQLite atau notifikasi saat pengingat baru dibuat, dengan pemeriksaan cadangan setiap 15 detik. Pengingat tertunda yang sudah jatuh tempo menunggu pemeriksaan berikutnya agar bot tidak terus mencoba saat luring.

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> cancelled: dibatalkan atau akses dicabut
    pending --> missed: melewati toleransi
    pending --> unconfirmed: klaim sebelum kirim
    unconfirmed --> done: server menerima
    unconfirmed --> pending: ditolak dan akses masih ada
    unconfirmed --> cancelled: ditolak dan akses dicabut
```

Scheduler mengambil maksimal 20 pengingat menurut nilai terbesar antara `trigger_at` dan `retry_at`, lalu ID. Penolakan eksplisit menaikkan `retry_count` dan menjadwalkan jeda 15, 30, lalu 60 detik untuk setiap percobaan berikutnya. Pengingat lain yang sudah jatuh tempo mendapat giliran lebih dulu. Kedua kolom tersimpan saat restart. Bot memeriksa batas 15 menit dari waktu asli saat membaca baris dan tepat sebelum klaim, termasuk setelah menunggu antrean pengiriman.

Jika hasil kirim tidak pasti, pengingat tetap `unconfirmed` untuk mencegah kiriman ganda. Toleransi keterlambatan 15 menit. [delivery.ts](src/core/delivery.ts) membedakan penerimaan server, penolakan dan hasil tanpa konfirmasi. Penerimaan server tidak mengukur tampilan di HP.

## 4. Data dan siklus hidup

| Lokasi | Isi dan pemilik | Setelah restart |
|---|---|---|
| `DB_PATH` | [BotDatabase](src/services/db/store.ts), SQLite WAL. Identitas, whitelist/blacklist, pengaturan grup, statistik, kuota, audit, referensi sesi AI dan pengingat. | Bertahan. Snapshot terverifikasi mencakup database aplikasi ini. |
| `AUTH_DB_PATH` atau `AUTH_DIR` | [Penyedia autentikasi](src/core/auth) menyimpan kredensial dan kunci sesi. Driver dipilih oleh `AUTH_STORAGE`. | Bertahan terpisah dari backup aplikasi. Jangan bagikan ke instans lain. |
| `diagnostics/incidents.db` di direktori induk `DB_PATH` | Penghitung dan insiden tersaring per instans di luar mode self. | Bertahan hingga 30 hari sesuai ruang jurnal. Di luar snapshot aplikasi. |
| Folder induk `DB_PATH` | `tmp/`, `wa-health.json` serta status `<DB_PATH>.backup-status.json`. Direktori arsip dikendalikan oleh `BACKUP_DIR`. | Status ditulis ulang. Startup menyapu entri temp berumur lebih dari sepuluh menit. |
| Memori proses | Antrean, tiket, draf, cache media, riwayat performa dan kesehatan provider. | Mulai kosong. Pengguna mungkin perlu mengulang pilihan atau mengirim ulang sumber. |

[active-temp.ts](src/services/active-temp.ts) melindungi file yang masih dipakai dari pembersihan. Gunakan nama acak di direktori instans dan bersihkan di `finally`. Saat draf dipindahkan ke pemrosesan, tandai sudah dikonsumsi sebelum menghapus entri LRU agar callback pembuangan tidak menghapus file aktif.

### Privasi dokumen

[Handler redact](src/commands/tools/redact.ts) menerima DM masuk yang cocok dengan PN atau LID di luar mode self. Pemeriksaan dan pemrosesan masuk antrean media berat sebelum unduh. Hanya metadata dan konfirmasi memakai kapasitas pengiriman dokumen. LRU di RAM memuat maksimal 64 draf selama lima menit sejak pemeriksaan, terikat pengguna dan chat. Draf berisi jenis, SHA-256 berkas, jumlah, indikator, koordinat dan kode acak sekali pakai. Pembatalan, penggantian, pencabutan akses dan restart menghapus draf. Saat konfirmasi, bot mengunduh ulang berkas, memeriksa kecocokan digest dan mengonsumsi draf sebelum memprosesnya. Berkas sementara dibersihkan juga bila pengiriman gagal.

[Layanan](src/services/media/redact.ts) menjalankan [worker Python](scripts/redact-worker.py) dengan lingkungan terbatas, batas 50 detik, CPU 40 detik dan ruang alamat 560 MiB. Pada host kecil diperlukan ruang memori cgroup minimal 288 MiB termasuk cache berkas yang dapat diklaim. Worker memproses halaman satu per satu. Pillow menormalkan orientasi foto, pikepdf memeriksa struktur PDF, PDFium membaca teks dan merender halaman, OpenCV mencari QR tanpa mendekode serta memperkirakan wajah frontal. Tesseract lokal menerima piksel lewat pipa dengan batas enam detik per halaman. Kegagalan OCR ditandai. Tidak ada API eksternal. Zod membatasi masukan dan respons worker, tanpa nilai OCR atau isi QR.

Mode metadata membangun ulang PNG atau menghapus Info dan referensi Metadata PDF. Mode penutupan menimpa piksel dan membangun PDF baru dari satu gambar RGB lossless per halaman hingga 2.100 piksel di sisi terpanjang. Worker membuka kembali hasil, memeriksa piksel hitam, memindai ulang temuan dan menolak PDF hasil penutupan bila masih ada teks, anotasi, lampiran atau metadata terdeteksi. Pemeriksaan struktur tidak menjamin kelengkapan deteksi visual. [Batas dan contoh](PRD.md#menyamarkan-data-pribadi).

### Struk di DM

[Handler receipt](src/commands/tools/receipt.ts) tersedia di luar mode self. Hanya `.receipt api` dari DM pengirim yang diizinkan memakai jalur analisis. Periksa kuota Gemini sebelum unduh dan reservasi saat meminta API. Antrean analisis memakai satu slot. Slot komputasi hanya dipakai saat Sharp memvalidasi dan mengubah gambar menjadi JPEG tanpa metadata hingga 1600 × 2400 dan 3 MiB. Bersihkan berkas sumber sebelum menunggu Gemini. Teks caption dan pesan kutipan tidak masuk prompt.

[Gemini](src/services/ai/ai-service.ts) memakai Interactions API, `gemini-3.5-flash-lite`, `store: false`, tanpa sesi, maksimal 3.500 token keluaran, batas waktu terkecil antara 35 detik dan konfigurasi Gemini, tanpa percobaan ulang otomatis. [Skema dan perhitungan](src/services/ai/receipt.ts) memvalidasi JSON ketat dengan Zod. Nilai buram diminta sebagai null. Respons mentah, identitas pembayaran dan argumen koreksi tidak disalin ke audit. Pemeriksaan label tidak menyamarkan piksel dalam foto yang dikirim.

Draf terstruktur hanya di RAM, maksimal 64 entri dengan TTL tetap 10 menit, satu per identitas DM dan versi izin. Selama pemindaian atau ekspor berlangsung, pengguna diminta menunggu sebelum mengubah draf yang sama. Periksa akses setelah API kembali. Pencabutan menghapus draf. Penghitungan rupiah, koreksi dan pembagian berjalan tanpa API. Ekspor teks hanya atas permintaan, memakai antrean ringan dan konfirmasi kirim. Hapus berkas sementara juga saat pengiriman gagal. Tidak ada tabel atau salinan struk dalam backup aplikasi.

### Wrapped dan Analitik

[Router](src/core/router.ts) mencatat satu hasil akhir per eksekusi melalui [Wrapped](src/services/wrapped.ts) di luar mode self jika perintah aktif. Nama alias disatukan ke nama utama. Hasil sukses termasuk cadangan berhasil. Kegagalan, antrean penuh, hasil parsial dan kiriman belum terkonfirmasi tetap masuk penyebut. Abaikan Wrapped sendiri, penolakan akses, input yang ditandai keliru, pembatasan dan pembatalan. Platform berasal dari konfirmasi pengiriman lengkap di jalur yang sama dengan `.mystats`. Kegagalan pencatatan dilaporkan tanpa isi perintah dan tidak mengubah hasil kirim.

- Tiga tabel tambahan di `bot.db`. `wrapped_meta` menyimpan waktu mulai dan kunci HMAC acak per database. `wrapped_counts` menjumlahkan total dan sukses per hari dan jam WIB, pengguna, grup, perintah dan platform. Kategori mengikuti perintah. Tautan pertama yang terkonfirmasi mengikuti baris perintah. Tautan terkonfirmasi tambahan memakai baris dengan `cmd` dan kategori kosong serta `ok=0` dalam transaksi yang sama. Jika perintah dibatalkan setelah ada pengiriman, hanya unduhannya dicatat. Rekap perintah, kategori dan jam mengabaikan baris tanpa perintah. `wrapped_off` menyimpan pilihan jeda. Pengguna dan grup diwakili HMAC-SHA256 yang dipotong menjadi 128 bit. Ini pseudonim, jadi database dan salinan backup tetap privat. Tidak ada teks pesan, argumen, nama atau URL dalam penghitung.
- Identitas LID mengikuti pemetaan PN. Saat tautan ditemukan, hitungan digabung secara atomik dan pilihan jeda dipertahankan. Pencabutan grup melepas kaitan grup dalam transaksi whitelist, mempertahankan total pribadi dan mencegah rekap lama muncul ketika akses kembali. Hasil yang selesai setelah akses dicabut diabaikan.
- Pembersihan saat inisialisasi dan pencatatan pertama pada hari WIB baru mempertahankan 366 hari kalender terakhir. Penghapusan pribadi membuang kontribusi dari rekap aktif termasuk agregat, kemudian menjeda pencatatan. Audit, statistik lama dan arsip terdahulu memiliki siklus terpisah.
- [Command](src/commands/general/wrapped.ts) memeriksa identitas DM dan izin grup. [Analitik dashboard](src/dashboard/analytics.ts) hanya membaca angka agregat untuk seluruh kategori, tanpa daftar identitas. Tidak ada proses pemindaian latar belakang.

### Diagnostik perintah

**Kondisi terkini.** [Pemantau runtime](src/utils/system-info.ts) mengumpulkan histogram jeda setiap detik memakai jam monoton. Rata-rata 60 detik dibobot menurut jumlah sampel, termasuk detik yang sedang berjalan. Pembacaan oleh `.info` dan `.health` tidak menghapus sampel. Sebelum histogram terisi, bot mengukur satu putaran `setImmediate`. CPU proses dihitung setelah minimal lima detik, dibagi jumlah inti yang tersedia untuk proses. RAM memakai `memory.current` dikurangi `inactive_file` terhadap `memory.max` jika tersedia, atau RSS terhadap RAM host. Bar RAM tetap memakai penyebut host.

[Info](src/commands/general/info.ts) memeriksa antrean secara langsung dan menghitung P95 dari [riwayat di RAM](src/services/health/command-perf.ts), maksimal 100 eksekusi terakhir per perintah. Hanya balasan pertama yang berhasil dalam lima menit terakhir untuk perintah ringan yang diperhitungkan. Lihat [ambang indikator](PRD.md#informasi-bot). Statistik historis dashboard tetap terpisah.

**Penyaringan audit.** Pesan kegagalan unduhan dan detail audit melewati penyamaran URL, kredensial, identitas WhatsApp dan jalur lokal yang dikenali. Audit membatasi kedalaman objek dan elemen larik, lalu menyaring ulang catatan lama saat dibaca atau diekspor. Identitas pelaku internal tetap digunakan untuk pencarian dan deteksi percobaan berulang. CSV menyamarkan JID pelaku. Diagnostik `.health` dan pembersihan hanya tersedia di DM Owner.

**Retensi audit.** [AuditService](src/services/audit/audit-service.ts) memakai satu timer per instans, terpisah dari pengingat. Saat startup dan setiap 24 jam, ambang 90 hari ditetapkan sekali untuk seluruh putaran. SQLite memilih paling banyak 250 baris tertua melalui indeks waktu dan ID, kemudian bot memberi jeda 25 ms sebelum kelompok berikutnya. Kegagalan dijadwalkan ulang satu jam kemudian. Shutdown menghentikan timer sebelum database ditutup. Setelah audit, timer yang sama memproses pengingat dan profil tanpa menahan transaksi saat jeda.

**Retensi pengingat dan profil.** Pengingat berstatus `done`, `cancelled` atau `missed` memakai ambang 30 hari dari `finished_at`. Jika waktu akhir belum tercatat, gunakan waktu terbaru antara pembuatan dan jadwal awal. Indeks parsial `idx_reminders_finished` membatasi penghapusan hingga 250 baris per langkah. Pembersihan profil menelusuri indeks `idx_profile_age` per 100 nama berusia lebih dari 180 hari. Sebelum penghapusan, bot memeriksa Owner, whitelist, sesi AI dan pengingat `pending` atau `unconfirmed` lewat identitas terkait. Tabel pemetaan tidak dibersihkan.

**Ekspor audit.** `.logexport` memilih maksimal 5.000 ID menurut waktu dan ID terbaru. Bot membaca dan menyamarkan data per 64 ID, memakai ulang formatter WIB dan menunggu penulisan asinkron sebelum melanjutkan. ID baru tidak menggeser halaman. Bila retensi menghapus baris terpilih, jumlah aktual CSV dapat lebih sedikit dari jumlah cocok awal. Berkas sementara memakai izin 0600 dan dibersihkan juga saat gagal.

**Jejak perintah.** Di luar mode self, router membuat [ID eksekusi](src/services/health/command-trace.ts) setelah filter awal. Konteks asinkron menghubungkan tahap kerja, percobaan provider, pengiriman dan konfirmasi dengan audit `COMMAND`. Antrean penuh serta pembatalan saat eksekusi juga diaudit. Blok `finally` menulis satu hasil ke [jurnal](src/services/health/incidents.ts). Handler yang menangani sendiri kegagalan harus menandainya secara eksplisit. Bot tidak membaca teks balasan untuk menyimpulkan hasil.

**Jurnal lokal.** SQLite WAL di `diagnostics/incidents.db` di sebelah `bot.db` menghitung hasil per menit, command dan build. Sukses, sukses lewat cadangan, input keliru, penolakan, pembatasan dan pembatalan hanya menambah penghitung. Gagal, parsial, belum terkonfirmasi dan antrean penuh menyimpan jejak individual. Kunci kelompok terdiri dari command, tahap, provider dan kode. Hanya label yang diizinkan, tanpa muatan pesan atau identitas pengguna. [Laporan DM Owner](src/commands/owner/errors.ts) membandingkan periode bergulir dalam WIB, menampilkan tiga kejadian terakhir dan hingga 20 percobaan pada kejadian terbaru. Durasi tahap bisa tumpang tindih. Bukti terbatas pada jalur yang diukur.

**Retensi dan kegagalan.** Kueri menyaring jejak berumur lebih dari 30 hari sejak awal. Penghitung memakai batas menit. Timer memproses maksimal 128 kejadian, 512 penghitung dan 128 kelompok per putaran dengan jeda 25 ms saat masih ada pekerjaan dan 60 detik saat kosong. Timer berhenti saat jurnal ditutup. Saat ukuran terpakai mencapai 22 MiB, jurnal melepaskan halaman tertua secara bertahap hingga di bawah 20 MiB. Setiap 64 penulisan ada pemeriksaan ukuran dengan maksimal satu langkah pembersihan tambahan. Anggaran 32 MiB mencakup WAL, dengan batas basis data 24 MiB dan upaya checkpoint saat WAL mencapai 5 MiB. Ini target operasional, bukan kuota sistem berkas. Gagal tulis membatalkan transaksi jurnal dan menaikkan penghitung terlewat di `.health`. Jika gagal dibuka, percobaan berikutnya paling cepat 60 detik kemudian. Riwayat dimulai saat fitur aktif, tanpa impor audit lama.

### Pembaruan Bot 1

[Build laptop](scripts/build.mjs) mengemas JavaScript dari sumber TypeScript aktif ke `release.json`. [Modul rilis](scripts/release.mjs) mencocokkan sidik jari sumber, konfigurasi TypeScript, manifest paket dan lockfile. Kepercayaan terhadap isi paket bergantung pada peninjauan commit Git. Pencocokan input mencegah rilis kedaluwarsa dan tidak mengautentikasi pembuat paket.

[Pintasan update](scripts/update-bot.sh) menahan kunci checkout selama [updater](scripts/update-bot.mjs) bekerja, termasuk saat pemulihan. Updater mencatat HEAD awal dan identitas build terpasang secara terpisah. Perubahan [generasi data](deploy/rollback-generation) memerlukan migrasi manual. Sesudah backup terverifikasi dan Git fast-forward, updater membuka paket di direktori sementara, memvalidasi konfigurasi dan menjalankan [uji SQLite](scripts/verify-rollback.mjs). Uji ini membuka satu database sintetis bergantian menggunakan build lama, kandidat, lalu build lama lagi. Ia memeriksa kolom lama dan operasi dasar. Kompatibilitas semantik data, sesi dan dependensi tetap perlu ditinjau saat merancang rilis.

Updater memindahkan `dist/` lama ke ruang kerja khusus percobaan tersebut. Sesudah restart Bot 1 dan dashboard yang semula aktif, pemeriksaan menunggu PID stabil, heartbeat baru yang cocok dengan SHA serta waktu mulai proses, dan HTTP 200 HTML dari dashboard lokal bila aktif. Pada `/api/queues`, permintaan loopback tanpa token dengan `X-WA-Probe: auth` harus mendapat 401 serta `X-WA-Auth-Ready: 1`. Permintaan bertanda tunnel tanpa JWT harus mendapat 403. Ketiganya berbagi batas 1,5 detik per putaran tanpa redirect atau kredensial. Pemeriksaan ini juga berjalan sekali bila rilis sudah terpasang dan dashboard aktif. Bot menulis heartbeat setelah inisialisasi database. Status WhatsApp `reconnecting` dilaporkan terpisah. Hanya sesudah pemeriksaan lulus, updater menulis `dist/.wa-bot-deployed` dan mengarsipkan build lama ke `wa-bot-previous-dist` di direktori Git.

Saat gagal, updater mengembalikan direktori build asli dan memundurkan `main` lokal dengan `git reset --keep` hanya jika checkout tetap bersih dan HEAD sesuai. Jika sudah memasang kandidat, updater mencoba restart dan memeriksa ulang versi lama sekali. Riwayat tetap mencatat `result=failed`, tahap awal dan hasil pemulihan opsional `rollback=restored` atau `failed`. Database, sesi, konfigurasi dan GitHub tidak dipulihkan. Lihat [alur rilis](DEPLOY.md#4-memperbarui-bot-1).

### Identitas proses backup

[Verifier](scripts/verify-backup.mjs) memeriksa salinan sementara. Bila salah satu tabel Wrapped ada, ketiga tabel wajib lengkap. Pemeriksaan mencakup kunci pseudonim, nilai penghitung dan kunci unik untuk pembaruan agregat. Dengan build terpasang, verifier juga membuka salinan melalui `BotDatabase`, menjalankan migrasi dan menguji pembacaan Wrapped, statistik unduhan serta pengingat. Salinan dihapus setelah pemeriksaan, termasuk saat gagal.

[DM Owner](src/commands/owner/backup.ts) dan [maintenance](scripts/maintain-server.sh) memanggil [skrip yang sama](scripts/backup-db.sh) dengan kunci eksklusif per database hingga tahap Drive selesai. Dari cron root, maintenance mengambil pengguna dan direktori kerja unit systemd, membersihkan lingkungan dan memakai `runuser` sebelum membuka SQLite. Jika identitas tidak valid, backup dihentikan. Skrip backup menolak UID 0 dan memakai `umask 077`. Dengan demikian pembaruan token OAuth, arsip dan status tetap milik akun layanan.

[Penentu lokasi backup](scripts/backup-paths.mjs) dipakai bersama saat pencadangan dan uji pemulihan Drive. Lokasi bawaan arsip lokal mengikuti database dan dicocokkan oleh `.health backup`. Folder Drive bawaan database selain `data/bot.db` mendapat akhiran dari hash jalur absolut database. Rotasi Drive hanya mencakup file tepat di folder tujuan.

Setelah verifikasi lokal, skrip memeriksa akses baca/tulis konfigurasi rclone dan akses tulis serta penelusuran direktori saat path diketahui. Kegagalan izin menghasilkan kode 2 (parsial). Maintenance rutin tetap bisa melanjutkan pembaruan paket. Mode `--backup-only` mengembalikan kode backup tanpa menjalankan tahap berikutnya. Lihat [migrasi cron](DEPLOY.md#migrasi-cron-root-bot-1).

[Status backup](scripts/backup-status.mjs) ditulis atomik dengan izin 0600 di bawah kunci backup. Selain snapshot terakhir, berkas memuat maksimal 12 percobaan, waktu unggahan sukses terakhir dan hasil mingguan terakhir. Entri sementara dan hasil akhir snapshot yang sama digabung. Sumber ditetapkan oleh pemanggil melalui `BACKUP_SOURCE`. Gagal sebelum mendapat kunci tidak mengganti status proses aktif. Diagnosis dibatasi ke kode tahap tetap. Status lama tetap bisa dibaca.

[Pemeriksaan Drive opsional](scripts/check-drive-backup.mjs) hanya berjalan atas perintah operator sebagai akun bot. Skrip membaca metadata snapshot terunggah terakhir dan menghitung SHA-256 arsip lokal. Ia mengambil salinan ke direktori sementara privat memakai rclone dengan batas ukuran lokal ditambah satu byte. Setelah ukuran dan SHA-256 cocok, verifier yang sama memulihkan salinan ke database sementara. Skrip menulis hasil terpisah di `<DB_PATH>.backup-check.json` dengan izin 0600, tanpa path atau nama arsip. Dashboard hanya memakai bukti yang terkait waktu unggahan sukses yang sama. Tidak ada proses tambahan yang menetap.

### Dashboard pemantauan

[Proses HTTP](src/dashboard/server.ts) terpisah dari klien WhatsApp. Ia menyajikan [aset statis](dashboard/) dan empat rute API GET di loopback. `/api/snapshot` menyajikan ringkasan, `/api/issues` menyaring daftar, `/api/issue` mengambil satu detail sesuai ID dan `/api/queues` hanya membaca sampel antrean beserta heartbeat tanpa parameter. Zod memvalidasi parameter setiap rute dan menolak parameter ganda. Batasnya 16 koneksi, 60 permintaan per 10 detik secara global dan tiga ringkasan beserta rentang dan cakupan kategori tersimpan selama lima detik di RAM. Daftar dan detail menggunakan cakupan tersebut dengan pembacaan jurnal baru sehingga perubahan terkini bisa terlihat lebih dulu di daftar. Akses browser dibatasi dengan pemeriksaan Host dan origin, CSP, larangan iframe, no-store dan token Bearer wajib untuk API lokal Bot 1, opsional pada Bot 2. Halaman menyimpan token hanya di memori. [Mode Access](DEPLOY.md#login-owner-melalui-cloudflare-access) menjadi bawaan produksi. Konfigurasi hilang atau tidak valid menggagalkan startup. Mode `ssh-only` menolak seluruh permintaan bertanda tunnel. Untuk tunnel, [verifikator](src/dashboard/access.ts) memeriksa tanda tangan RS256, kid, penerbit, AUD, tipe aplikasi, waktu dan email Owner pada setiap permintaan sebelum cache. Hanya navigasi dokumen GET / terautentikasi yang menerima redirect lintas situs. Batas header 16 KiB. Status cloudflared lokal mengukur proses, bukan konektivitas penuh.

Dashboard tidak membutuhkan akses internet. [Penyegar terpisah](src/dashboard/refresh-access.ts) menggunakan URL guard tanpa redirect dan memperbarui kunci publik di /var/cache/wa-bot-access/keys.json secara atomik setiap 30 menit. Verifikator menggunakan ulang kunci RSA selama identitas, waktu perubahan dan ukuran berkas tetap sama. Penggantian kunci memicu pembacaan ulang. Cache hilang, rusak, bertanggal masa depan atau lebih tua dari enam jam menutup akses domain dan menahan tanda kesiapan, sementara token SSH tetap dapat dipakai. Perubahan konfigurasi identitas Access memerlukan restart dashboard.

[Menu pengembang](scripts/dev.sh) menjalankan satu proses per terminal. Pilihan 3 membuka server Bot 2 pada port 3848 atau `DASHBOARD_PORT` lokal dengan data `data/dev/`. Pilihan 4 meneruskan port 3847 melalui SSH ke port yang sama di VPS. Server `--production` memakai `data/` dan port tetap 3847. Host dan origin harus sesuai dengan port listener masing-masing. Jika port sibuk, proses baru gagal tanpa mengambil alih port atau menghentikan proses lain.

- [Pembaca data](src/dashboard/data.ts) membuka SQLite dengan `readOnly` dan `query_only`, lalu menutupnya setelah kueri. Analitik, kuota, audit dan jumlah peringatan berbagi satu transaksi baca di `bot.db` per snapshot. Indeks `idx_audit_logs_action_ts` mendukung filter tindakan dan urutan waktu. Daftar dan detail insiden dapat dibuka tanpa memuat seluruh snapshot. Filter kategori dan periode dipakai ulang hingga lima detik. Jurnal menyediakan jumlah per menit. [Pusat insiden](src/dashboard/issues.ts) menghitung semua kelompok terbuka dalam periode dan kategori serta mengambil tiga teratas. Daftar menyaring proyeksi aman di server sebelum membatasi halaman menjadi 20 kelompok. Detail memuat tiga kejadian dengan maksimal delapan percobaan terakhir per kejadian. Perbandingan menggunakan `events` untuk kejadian kelompok dan `counts` untuk permintaan per perintah. Ketidaksesuaian jumlah insiden kedua sumber menandai data tidak lengkap. Tidak ada migrasi jurnal. Pengiriman otomatis memakai audit `REMINDER`. Pembaca dashboard menyaring target lama `scheduler.reminder.deliver` sebelum pembatasan sampel dan ringkasan audit mengelompokkannya sebagai pengiriman pengingat tanpa menulis ulang arsip. Audit menyumbang latensi dari maksimal 20.000 perintah terbaru dalam periode sebelum filter kategori. Tanpa jurnal, angka audit diberi label tersendiri. Kegagalan satu sumber tidak menyembunyikan panel lain.
- Di luar mode self, heartbeat `wa-health.json` membawa profil, uptime, RSS, jumlah catatan terlewat, kategori perintah, batas API dan ringkasan provider. Saat umur melewati 180 detik, dashboard menandai kedaluwarsa. [Status host](src/dashboard/status.ts) meliputi RAM, swap, volume data, hingga 1.000 entri temp tingkat pertama serta restart otomatis unit Bot 1. Hasil pemeriksaan systemd dipakai ulang selama lima detik saat filter berubah. Backup mengikuti catatan verifikasi terakhir.
- [Monitor antrean](src/services/health/queue-monitor.ts) di luar mode self dengan penyimpanan berbasis file memakai sumber sepuluh jalur `.health`. `ChatRotation` mengambil umur tertua dari kepala tiap antrean chat dan prioritas dengan jam monoton. AI juga memeriksa antrean per chat. [CommandJobs](src/services/command-jobs.ts) menggabungkan tiket menurut eksekusi, mengutamakan tiket yang menunggu dan hanya memproyeksikan kategori, tahap tetap, hitungan serta umur tunggu. Tahap tanpa rincian ditandai `proses`.
- Setiap lima detik bot memeriksa aktivitas. Ia menerbitkan `wa-queues.json` secara atomik dengan izin 0600 di direktori data instans. Sampel juga memuat status Guard agregat tanpa identitas. Saat kosong, sampel diperbarui tiap 30 detik atau saat status Guard berubah. Shutdown normal menghapus berkas. Kegagalan pemantauan tidak menghalangi antrean atau heartbeat. Tidak ada riwayat tiket persisten.
- [Pembaca antrean](src/dashboard/status.ts) memvalidasi ulang sampel, sepuluh jalur dan kesamaan waktu mulai proses dengan `monitoring.queueEpoch` di heartbeat. Sumber tidak valid, hilang, bertanggal masa depan atau berbeda proses menghasilkan `missing`. Masa berlaku sampel aktif 15 detik, kosong 45 detik, dibatasi umur heartbeat 180 detik. `stale` tidak membawa hitungan. API ini melewati pemeriksaan akses yang sama, tanpa SQLite, systemd atau cache ringkasan. Browser memakai selisih waktu server untuk kedaluwarsa dan membatalkan pengambilan saat panel keluar layar, dijeda atau tab tersembunyi. Jika sumber tidak segar, pemeriksaan berikutnya mengikuti siklus umum 30 detik.
- [Pencatat performa](src/services/health/history.ts) aktif di luar mode self pada database berbasis file. Router menghitung satu hasil akhir per perintah dalam memori, termasuk durasi bila tahap audit tercapai. Heartbeat 60 detik dan transisi koneksi menyimpan penghitung serta paling banyak satu sampel sumber daya per menit. Shutdown normal menguras penghitung tersisa. Proses mati mendadak dapat kehilangan bagian menit terakhir. CPU proses dihitung dari selisih waktu CPU dibagi waktu nyata, dengan 100% per inti. Pembacaan pertama tanpa interval memadai dan swap yang tak tersedia tetap kosong.
- `diagnostics/performance.db` menyimpan agregat menit untuk 24 jam serta jam untuk 30 hari. Keduanya diperbarui dalam transaksi yang sama. Setiap baris menyimpan jumlah, puncak, banyak sampel dan histogram durasi per kategori tanpa identitas. Urutan kategori dan batas histogram tetap untuk `metrics_v1`. Batas 1.900 halaman 4 KiB, checkpoint tiap 64 halaman, pemeriksaan WAL pada 4 MiB serta pembersihan bertahap menjaga anggaran 16 MiB. Jika pembaca menahan WAL terlalu lama atau penyimpanan gagal, pencatatan dilewati, penghitung kegagalan naik dan heartbeat berikutnya mencoba lagi.
- [Agregasi grafik](src/dashboard/trends.ts) memakai parameter opsional `history=1|7|30` pada `/api/snapshot` dengan kunci cache terpisah. Jendela 24 jam memakai interval 15 menit, 7 hari memakai satu jam dan 30 hari memakai enam jam. Rentang panjang memasukkan jam berjalan. Nilai P95 memakai batas atas kelas yang mencapai 95% dari gabungan sampel durasi. Di atas 600.000 ms tampil sebagai batas bawah. Ketiadaan sampel berbeda dari volume nol.
- [Updater](scripts/update-bot.mjs) menulis `diagnostics/deployments.json` secara atomik dengan izin 0600 untuk 64 hasil terakhir setelah target Git diketahui. Perintah tanpa perubahan dilewati. Versi lama mengikuti build di disk, versi target mengikuti Git dan versi proses menurut heartbeat memakai 10 karakter awal commit atau `dev` / `unknown`. Pembaca memvalidasi bidang yang ditampilkan. Tabel `lifecycle` menyimpan 48 transisi proses dan koneksi, terpisah dari hasil update.
- [Metrik provider](src/services/downloader/provider-metrics.ts) menghitung dua jendela terpisah di RAM. Maksimal 100 permintaan per platform dialokasikan pada percobaan pertama dalam satu pemanggilan terukur. Maksimal 100 percobaan per jalur memberi P50, P95, respons, hasil, format, pengiriman serta hingga lima alasan gagal tersaring. Jejak pengiriman tetap terkait ke hasil melalui WeakMap, termasuk saat penawaran kualitas YouTube dipindahkan. Pengiriman lengkap dihitung sekali dan jumlah file dikonfirmasi terpisah. Jeda semua kunci JereXD baru membatasi seluruh jalur saat tak ada kunci siap. Dashboard membaca pengukuran terbaru dari heartbeat tanpa menjumlahkan riwayat atau memanggil provider.
- Tidak ada pemindaian isi arsip, sesi, log, pesan, atau konfigurasi bot. Untuk tab Analitik, `/api/snapshot` menerima `analytics=7` atau `analytics=30`. Kueri SQLite hanya berjalan saat diminta, dengan cache lima detik per kombinasi filter. Database tanpa tabel Wrapped menghasilkan status belum tersedia.

## 5. Integrasi dan batas kepercayaan

| Batas | Kontrak |
|---|---|
| URL pengguna dan respons provider | Gunakan [url-guard.ts](src/services/downloader/url-guard.ts), daftar domain, pemeriksaan alamat publik setiap redirect, batas waktu dan byte serta validasi Zod. [Normalizer media](src/services/downloader/media-normalizer.ts) memeriksa media audiovisual. Dokumen publik punya pemeriksaan tersendiri. |
| Layanan AI dan media | Gemini melalui Interactions API v1, Groq untuk transkripsi, CloudConvert untuk kompresi media, iLoveAPI untuk opsi PDF dan JereXD untuk jalur terkait. Lihat [PRD](PRD.md) untuk data pengguna yang keluar. |
| Proses lokal | Batasi argumen, durasi, jenis dan ukuran masukan. [Pekerja PDF](scripts/pdf-worker.py) tetap dibutuhkan saat menjalankan build produksi. Jangan jalankan teks dari chat melalui shell. |
| Gold | [Pemantau Python](gold/README.md) dimulai manual. [Jembatan lokal](src/services/gold.ts) memakai Unix socket dan memeriksa tujuan grup serta komunitas. Mode self tidak membuka jembatan ini. |
| Audit dan kesehatan | [AuditService](src/services/audit/audit-service.ts) menyimpan peristiwa SQLite. [CommandPerf](src/services/health/command-perf.ts) menyimpan sampel proses. [ProviderMetrics](src/services/downloader/provider-metrics.ts) mencakup jalur yang diinstrumentasi. Jangan menafsirkan statistik sebagai rekaman lengkap semua percobaan. |

## 6. Startup, penghentian dan perubahan kode

- Saat startup, [parser konfigurasi](src/config/env.ts) memuat dotenv dan memvalidasi nilai. Aplikasi menyiapkan direktori, store, audit, registry, layanan, Gold bila aktif, scheduler dan koneksi. Sesi yang sudah tertaut dikenali lewat `hasEstablishedWaSession`. Nilai `registered` saja tidak cukup.
- Pada SIGINT atau SIGTERM, aplikasi berhenti menerima pesan, menghentikan scheduler, menutup Gold dan memberi waktu hingga 12 detik untuk menuntaskan pekerjaan dan pengiriman. Selanjutnya koneksi dan jurnal insiden ditutup, lalu WAL aplikasi di-checkpoint. Kedua unit memberi 15 detik sebelum penghentian paksa.
- Koneksi sementara dapat disambungkan ulang. Logout sesi tertaut (401) dan penggantian koneksi (440) dapat mengakhiri proses dengan kode 42. Unit mencegah restart otomatis untuk kode ini. Lihat [penanganan gangguan](DEPLOY.md#7-penanganan-gangguan).

### Saat menambah command

1. Tentukan aktor, cakupan chat, input, hasil, penggunaan provider dan kondisi gagal di PRD bila perilaku produk berubah.
2. Buat handler di [src/commands](src/commands), gunakan layanan bersama, impor relatif berakhiran `.js` dan registrasikan di [src/index.ts](src/index.ts). Periksa nama dan alias terhadap filter registry.
3. Tentukan kebutuhan antrean, kuota, kapasitas, pembatalan dan konfirmasi. Catat kegagalan yang ditangani sendiri dan hindari menghitung kiriman yang belum terkonfirmasi.
4. Tambahkan uji di [tests](tests) memakai SQLite sementara dan media sintetis. Cakup dua chat, penolakan akses, timeout, pembatalan dan pembersihan. Ikuti [AGENTS.md](AGENTS.md) untuk verifikasi dan izin perubahan.

Struktur dokumentasi ini mengadaptasi pemisahan [alur runtime](https://docs.arc42.org/section-6/) dan [penempatan komponen](https://docs.arc42.org/section-7/) dari arc42.
