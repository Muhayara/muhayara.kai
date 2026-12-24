# Catatan Rencana Perubahan (`wa-bot`)

> **Aturan:** File ini menyimpan seluruh histori eksekusi fitur serta rencana ide berikutnya sebelum dieksekusi ke kode.

---

## Cadangan tambahan MediaFire setelah Prexzy

- Tujuan — cari tautan CDN resmi untuk ZIP 4.161.479.760 byte dan batasi uji jaringan ke 64 KiB awal. Urutan saat Cloudflare meminta verifikasi adalah metadata resmi, Prexzy, DavidCyrilTech, BTCH dan terakhir JereXD melalui pool yang sudah ada. Tiap resolver gratis dibatasi 5 detik. Hanya tautan berbasis ID publik diberikan ke provider. Bot menolak CDN atau ID yang salah, memeriksa ukuran dan hash resmi, serta tidak memakai PaxSenix.
- Hasil ZIP asli di PC — metadata HTTP 200, halaman HTTP 403 challenge. Prexzy HTTP 500, DavidCyrilTech HTTP 404, NexusBot HTTP 500, BTCH HTTP 200 tanpa URL atau timeout. Dua endpoint JereXD mengembalikan HTTP 500 dengan keterangan HTTP 403 dari sumber. Uji akhir command hasil build Bot 2 berhenti setelah 17,1 detik. Tidak ada tautan CDN, byte ZIP, kenaikan statistik atau berkas tersisa. Belum ada bukti ZIP ini bisa diunduh. Uji berikutnya memerlukan URL CDN resmi yang masih berlaku, tetap dibatasi 64 KiB.
- Pembanding — URL dari DavidCyrilTech dan BTCH untuk contoh publik MediaFire Getting Started memberi HTTP 206 dan 65.536 byte dengan header PDF valid. BTCH beberapa kali timeout sehingga ditempatkan setelah DavidCyrilTech. Pada command hasil build Bot 2 dengan challenge dan kegagalan Prexzy disimulasikan, metadata, DavidCyrilTech dan CDN asli mencapai batas sampel dalam 3,57 detik lalu skrip sengaja menghentikan transfer. SQLite sementara, tanpa pesan WhatsApp atau akses VPS.
- Typecheck, build dan 480 tes pada 41 berkas lulus. Termasuk penolakan respons kosong, ID atau domain salah, checksum rusak, redirect resolver, penghematan kuota JereXD dan pengiriman multipart.

## Pembagian otomatis file MediaFire besar

- Tujuan dan implementasi — batasi penyimpanan tanpa memuat seluruh file ke RAM. Gunakan HTTP Range berurutan, satu transfer besar per proses, maksimum 32 bagian sebesar nilai terkecil antara 128 MiB dan `MAX_MEDIA_MB`. Periksa ruang unduhan dan enkripsi, ID, ukuran, rentang serta SHA-256 sebelum bagian terakhir. Tunggu konfirmasi tiap bagian lalu bersihkan direktori. Statistik bertambah sekali setelah semua bagian terkonfirmasi. Transfer terhenti harus diulang dari awal.
- Uji jaringan profil Bot 2, SQLite sementara, dua bentuk tautan yang sama — metadata resmi mengonfirmasi 4.161.479.760 byte, halaman memberi HTTP 403 Cloudflare dan Prexzy memberi HTTP 500. Batas sampel 64 KiB, tidak ada byte ZIP yang didapat. Akses CDN dan dukungan Range untuk tautan ini belum terbukti. Uji lanjutan ketika provider kembali memberikan tautan CDN, tetap batasi sampel jaringan.
- Simulasi Bot 2 lokal dengan 2 CPU, 768 MiB, enkripsi Baileys asli, CDN dan konfirmasi WhatsApp tiruan — 32 bagian sintetis dengan ukuran total yang sama, SHA-256 setelah digabung cocok, statistik sekali, tidak ada sisa file. Puncak memori cgroup sekitar 397 MiB, berkas sementara sekitar 256 MiB termasuk salinan terenkripsi. ZIP sintetis lain lolos `7z t` dengan 3 bagian. Tidak ada pesan WhatsApp nyata atau akses VPS.
- Typecheck, build dan 464 tes di 41 berkas lulus. Uji terarah mencakup penolakan rentang yang salah, hash berbeda, konfirmasi gagal dan persaingan lintas grup.

## Cadangan MediaFire saat verifikasi Cloudflare

- Jalur biasa tetap memakai halaman publik. Saat menerima `cf-mitigated: challenge`, periksa ID, status publik, sandi, kesiapan, ukuran dan SHA-256 melalui API MediaFire. Untuk berkas yang memenuhi syarat, kirim URL berbasis ID ke Prexzy tanpa nama file, parameter sesi atau kredensial. Unduhan tetap dari CDN MediaFire dengan pemeriksaan ID, batas transfer, ukuran akhir, hash dan format. Tidak memakai JereXD. Tautan perbaikan hanya memakai qkey.
- Dua pengujian jaringan dengan profil Bot 2 dan SQLite sementara menghasilkan HTTP 403 challenge lalu HTTP 200 untuk metadata. Ukuran ZIP 4.161.479.760 byte melampaui batas 1024 MiB. Bot berhenti setelah 923 ms dan 2147 ms tanpa transfer ZIP, kenaikan statistik atau sisa berkas. Dalam probe terpisah Prexzy gagal pada ZIP tersebut, tetapi memberi tautan CDN pada ID contoh publik lain. Ketersediaan provider tidak terjamin.
- Uji berkas kecil memakai respons sintetis dan simulasi konfirmasi WhatsApp. Satu pengiriman terhitung dan tidak ada berkas tersisa. Tidak ada pengiriman nyata atau akses VPS. Typecheck, build dan 452 tes di 41 berkas lulus.

## Tanda hubung otomatis pada .bratvid dan .brat

- Pango menambahkan tanda hubung ketika kata panjang berganti baris. Nonaktifkan penyisipan otomatis di renderer bersama untuk pengukuran ukuran huruf dan seluruh frame. Pertahankan rata kiri, latar putih, pemenggalan baris, dan tanda yang diketik pengguna.
- Tes piksel sebelum perbaikan menemukan sembilan bentuk pada delapan huruf BULLSHIT. Setelah perbaikan, tes stiker statis dan setiap frame animasi lulus untuk BULLSHIT dan BULL-SHIT. Kedua frame contoh tambahan memerdekakan dan hkchoxtusutdyclfocyo juga diperiksa secara visual dari hasil build lokal.

## Perbaikan statistik dan audit .rvo · dasar ece518b

- Hanya pengiriman yang dikonfirmasi menambah statistik. Input tanpa kutipan ditandai `missing_input` dan dihitung sebagai permintaan gagal meskipun balasan petunjuk terkirim. Media tidak tersedia, modul belum siap, tujuan DM invalid, berkas kosong, kegagalan unduh, penolakan dan hasil belum terkonfirmasi dibedakan.
- Handler mencatat satu audit VIEW_ONCE per eksekusi dengan tahap, hasil dan status pembersihan. Ringkasan COMMAND yang selesai normal merujuk ID baris audit itu. Pembatalan, antrean penuh dan pencabutan akses mengikuti penanganan khusus router. Pesan kesalahan dan detail audit memakai kategori tetap tanpa teks pengecualian penyedia.
- Pengujian profil lokal Bot 2 memakai hasil build, sesi diperiksa hanya baca, SQLite di memori, serta respons WhatsApp tiruan. Enam permintaan di tiga grup menghasilkan enam pasangan audit cocok, lima gagal, satu terkonfirmasi dan tanpa file tersisa. Tes tambahan memeriksa pencabutan akses saat transfer dan kegagalan pembersihan. Typecheck, 433 tes di 41 berkas dan build lulus.
- Tidak ada pengujian akses media sekali lihat nyata atau perubahan pada mekanisme akses. VPS dan Bot 3 tidak disentuh. Tidak ada perubahan dependensi atau konfigurasi.

## Pemeriksaan suara putaran kedua .sac

- Laporan dari video bersuara langsung pada HP dan Desktop. Tangkapan layar tidak memuat berkas sumber atau trek audio. Uji sintetis 9:16 dua detik menunjukkan WebP mengulang tanpa batas (ANIM 0) dengan satu putaran sekitar dua detik. Audio Opus dikirim terpisah melalui field 26. Pemutaran ulang oleh aplikasi belum terverifikasi.
- Dua regresi terukur diperbaiki. Jalur pasangan visual + audio menambahkan keheningan hingga batas 30 detik (hasil awal 30,0025 detik untuk sumber 2 detik). Metadata durasi 15 detik dipotong ke 10 detik saat unggah. Tes kini memeriksa durasi, flag animasi, dan kecocokan SHA-256 audio sesudah serialisasi Baileys memakai unggahan tiruan.
- Verifikasi perangkat yang tersisa. Buat stiker baru dari video yang sama di Bot 2 dan lewat pembuat bawaan WhatsApp jika tersedia. Bandingkan putaran kedua setelah satu ketukan ikon suara di HP dan Desktop. Stiker lama di favorit tidak ikut berubah.

## Implementasi 50–52 · Bot 2 · dasar 589da22

- **50.** Pembatalan memakai satu UPDATE bersyarat pada status pending, pengirim dan grup aktif. Kebijakan awal yang dipilih membatasi Owner di grup ke pengingat sendiri, dengan pembatalan global hanya dari DM Owner. Pengguna lain lewat DM tetap dapat membatalkan pengingat sendiri dari semua chat. Nomor di luar cakupan mendapat balasan yang sama dengan nomor tidak ditemukan. Alias serta status yang sudah diklaim ikut diuji.
- **51.** Kunci duplikat pesan, relasi induk HD dan gema pesan bot mencakup chat. Identitas DM memakai JID yang dinormalkan, pasangan PN/LID jika tersedia dari pesan atau database. Batas dan TTL cache dipertahankan. Dua alias dapat memakai dua entri. Tanpa informasi pemetaan bot belum dapat menghubungkan kedua identitas. Simulasi tiga grup menerima ID sama satu kali di tiap grup, menolak semua pengiriman ulang dan memblokir pembatalan lintas grup. Puncak cgroup 106,7 MiB.
- **52.** Transport Gemini tetap menggunakan IPv4 dan keep-alive. Batasi respons pada 8 MiB saat transfer dan 8 MiB setelah dekompresi. Dekompresi gzip, deflate dan Brotli berjalan asinkron. Respons selesai diperiksa sebelum diserahkan ke SDK. Uji ukuran deklarasi dan aliran, kompresi berlebih, deflate mentah, pembatalan dan koneksi terputus. Tidak ada retry HTTP baru. Batas ini pilihan implementasi untuk respons teks dan JSON.

### Pengukuran akhir setelah seluruh tes selesai

Profil dan sesi Bot 2 lokal diperiksa. Tiga pasang proses terpisah membandingkan transport pada commit dasar dan kode baru secara bergantian. Tiap proses memakai batas cgroup 768 MiB, dua CPU, heap Node 256 MiB dan swap nonaktif. Server HTTP loopback menyajikan data sintetis. Untuk tiap skenario ada pemanasan, lalu 12 putaran dua permintaan bersamaan dan 24 perintah `.ping` lewat router di tiga grup. P95 lokal mencakup keterlambatan penjadwalan sampai balasan tiruan. Angka tabel adalah median dari tiga percobaan per versi.

| Ukuran | Sebelum | Sesudah |
|---|---:|---:|
| P95 ping, respons kecil | 3,80 ms | 4,70 ms |
| P95 ping, 4 MiB tanpa kompresi | 5,34 ms | 7,83 ms |
| P95 ping, gzip menjadi 4 MiB | 27,49 ms | 4,36 ms |
| P95 ping, koneksi terputus | 1,96 ms | 1,19 ms |
| Jeda maksimum event loop saat gzip | 36,60 ms | 8,75 ms |
| Durasi 12 putaran gzip | 277 ms | 282 ms |
| Puncak RAM seluruh proses uji termasuk server lokal | 302,1 MiB | 233,7 MiB |

Manfaat paling jelas terjadi saat dekompresi besar. P95 pada respons kecil dan tanpa kompresi naik pada seri ini. Waktu untuk menyelesaikan seluruh putaran gzip juga sedikit bertambah. Pengukuran tidak mencakup waktu respons Gemini asli atau tampilan di HP. Tidak ada OOM, panggilan API berbayar, pesan WhatsApp nyata, eksekusi Bot 3 atau akses VPS. SQLite pengujian terisolasi. Typecheck, 419/419 tes Vitest dalam 40 berkas (77,99 detik pada 768 MiB dan dua CPU), build, pemeriksaan diff dan pemindaian rahasia lulus.

## Implementasi 47–49 · Bot 2

- **47.** `queuePublic` memakai anggaran ruang sementara downloader hingga pengiriman selesai. Tiga grup menyimulasikan dua file publik 128 dan 96 MiB serta dua item album 16 MiB per item, dengan dan tanpa Content-Length. Saat ACK ditahan, slot jaringan bebas, puncak berkas 256 MiB, tambahan 1 MiB ditolak dan pembersihan melewati semua berkas aktif. Dokumen 300 MiB berhasil sendirian dengan batas uji 320 MiB. Reservasi akhir nol. RAM puncak cgroup 413,1 MiB termasuk penyimpanan sementara di tmpfs. Keluaran alat eksternal diperiksa setelah konversi dan dapat memakai ruang tambahan sesaat.
- **48.** Pencabutan akses melepaskan slot PDF, draf suara, menu YouTube dan daftar paket stiker. Pekerjaan aktif tetap memegang berkas sampai selesai. Dari batas input video 30 MiB, anggaran awal draf suara dipilih 60 MiB per chat dan 120 MiB bersama, maksimal 50 dan 200 entri. Uji tiga grup dengan delapan input sintetis 15 MiB mencapai batas, menolak tambahan, melepas empat draf setelah pencabutan dan menerima grup ketiga. Tidak ada berkas tersisa. Puncak RAM 366,1 MiB termasuk tmpfs dan buffer pembuat data uji.
- **49.** `.ulang` melacak hasil tiap indeks. Yang belum diajukan karena antrean penuh, pembatalan, atau penghentian setelah item sebelumnya gagal, tetap tersedia hingga tenggat asli. Setiap percobaan mengunduh kembali indeks yang dipilih tanpa permintaan API pencarian baru. Simulasi tiga grup dengan CDN lambat, pembatalan dan antrean kirim penuh menghasilkan dua panggilan provider, sepuluh transfer CDN, enam konfirmasi media dan dua statistik album. P95 internal 20 `.ping` 1,74 ms. Tidak ada berkas atau reservasi tersisa. Puncak RAM 149,7 MiB.
- **Lingkungan.** Profil dan sesi Bot 2 lokal diperiksa. Setiap simulasi terpisah memakai 768 MiB, dua CPU, swap nonaktif, nol OOM, SQLite sementara serta provider dan konfirmasi WhatsApp tiruan. Waktu internal tidak mengukur waktu tampil di HP. Tidak ada akses VPS, pesan WhatsApp asli, penggunaan kuota provider atau eksekusi Bot 3.

- **Verifikasi 47–49.** Typecheck, 416/416 tes dalam 40 berkas (76,19 detik pada 768 MiB dan dua CPU), build, pemeriksaan diff dan pemindai rahasia lulus. Tidak ada perubahan dependensi, skema atau konfigurasi lingkungan.

## Implementasi 44–46 · Bot 2

- **44 selesai.** Pengelolaan whitelist, alias dan pencarian target lain hanya di DM Owner. Di grup yang diizinkan cukup petunjuk DM. Grup luar daftar tetap senyap kecuali Owner mengirim `.add` langsung tanpa argumen atau kutipan. Kebijakan `.health` tetap seperti sebelumnya karena perubahan akses diagnostik terpisah dari whitelist.
- **45 selesai.** Penghapusan whitelist, pembatalan pengingat DM pending dan penghapusan referensi AI PN/LID berlangsung dalam transaksi. Sinyal akses lama dibatalkan setelah commit. Uji mencakup antrean, jawaban AI terlambat, penolakan setelah penambahan ulang, restart, Owner, mode terbuka dan tiga grup. Kiriman yang sudah diajukan dengan hasil tidak pasti tidak diulang otomatis.
- **46 selesai.** Kunci `flock` pada database melindungi seluruh siklus backup, termasuk status akhir. Percobaan kedua keluar 75 tanpa mengubah status. Maintenance yang bertabrakan berhenti sampai dijalankan kembali. Uji dua proses, penghentian ketika unggah, retensi satu arsip dan akses konfigurasi gagal lulus. Uji terpisah dengan rclone tiruan yang menggantung berhenti setelah 35,14 detik dengan status parsial (2). Backup berikutnya berhasil (0). Memerlukan `flock` dan GNU `timeout` di host. Tidak ada konfigurasi baru di .env.
- **Verifikasi.** Profil serta sesi Bot 2 diperiksa secara lokal. Simulasi tiga grup dan DM memakai normalizer, router, antrean dan scheduler asli dengan SQLite memori dan pengiriman tiruan. Puncak cgroup 115,9 MiB dari 768 MiB, dua CPU, swap nol, OOM nol. Tiga pekerjaan grup dan tiga pengingat grup selesai, antrean DM lama dibatalkan. Typecheck, 406 tes di 40 berkas pada batas yang sama, build dan pemindai rahasia lulus. Tidak ada akses VPS, pengiriman WhatsApp, unggahan Drive nyata atau perubahan database produksi.

## Audit 5bc02c7 · Rencana prioritas 44–52

**Status terkini** — 44–52 telah diimplementasikan secara lokal. Prioritas 1–43 tetap tercatat di bawah. Urutan mempertimbangkan privasi, keandalan backup, sumber daya dan dampak ke pengguna. Konfirmasi perubahan perilaku publik dengan Owner sebelum implementasi, terutama cakupan perintah grup dan pembatalan.

### Dasar pemeriksaan

- Audit lokal jalur akses, Router dan Sender, SQLite, pengingat, AI, draf, media, downloader, diagnostik, backup, deployment dan Gold pada commit `5bc02c7`. Fokus pada interaksi antarfitur. Hasil uji layanan eksternal dan kondisi VPS aktual belum dinilai dalam audit ini.
- `pnpm typecheck`, `pnpm test --maxWorkers 1 --testTimeout 90000` (399/399 dalam 40 berkas, 74,85 detik), `pnpm build` dan 12 tes Python Gold offline lulus. Vitest dijalankan dengan batas 768 MiB, 2 CPU dan swap nonaktif. Pemindai rahasia proyek melaporkan 0 temuan pada 244 berkas kerja sebelum catatan ini ditambahkan. Pemindaian tersebut tidak mencakup seluruh riwayat Git.
- Reproduksi di bawah memakai SQLite sementara atau memori, pesan, berkas dan respons sintetis. Pengujian tambahan ini belum menjadi tes regresi permanen. Tidak ada pesan WhatsApp nyata, unggahan Drive, perubahan database produksi, eksekusi Bot 3 atau akses VPS. Tidak ada perbaikan kode dalam audit ini.

### Gelombang 1 · Privasi dan backup

**44 · Batasi tujuan balasan Owner yang berisi data pribadi — tinggi, teruji.**

- Router menerima `.wl list` dari Owner di grup. Balasan di grup yang sama memuat nomor pengguna, catatan dan JID grup lain. Hak menjalankan perintah sudah diperiksa, tetapi seluruh anggota bisa membaca balasannya. Jalur pengecualian grup di `src/core/connection.ts` dan `src/core/router.ts` juga mengizinkan `wl` secara umum. Lihat `src/commands/owner/whitelist.ts` dan `add.ts`.
- Usulan awal hanya izinkan pengelolaan daftar dan pencarian target lain lewat DM Owner. Pertahankan `.add` tanpa argumen untuk grup tempat perintah dikirim. Di grup yang sudah diizinkan cukup arahkan Owner ke DM. Di grup luar daftar tetap senyap. Terapkan juga pada alias dan hasil pencarian ambigu. Tinjau apakah detail `.health` perlu kebijakan serupa.
- Uji DM Owner, Owner PN dan LID di dua grup, grup di luar daftar serta pengguna biasa. Pastikan tidak ada nama, nomor, catatan atau JID lintas grup dalam balasan. Pastikan `.add` di grup tujuan tetap berjalan.

**45 · Akhiri akses DM ketika pengguna dihapus dari whitelist — tinggi, teruji.**

- Setelah `removeWhitelistedUser`, hasil pemeriksaan izin sudah negatif, tetapi satu pengingat DM jatuh tempo tetap diterima pengirim simulasi dan referensi sesi AI masih ada. `src/services/db/store.ts` hanya menghapus baris pengguna. `src/services/scheduler/scheduler-service.ts` memeriksa izin grup saja.
- Untuk mode whitelist, tentukan kapan akses DM benar-benar berakhir. Saat itu, batalkan pengingat DM yang masih menunggu, hapus referensi AI lokal PN/LID, batalkan pekerjaan DM yang belum berjalan dan cek izin lagi sebelum pengiriman. Jaga riwayat kiriman yang sudah diajukan dengan hasil tidak pasti agar tidak dicoba otomatis. Jangan ikut menghapus pengingat grup yang masih sah. Lindungi Owner dan mode akses yang tidak bergantung pada whitelist.
- Uji penghapusan saat menunggu antrean, respons AI terlambat, tambah ulang, restart dan identitas PN/LID. Pengingat lama tidak boleh hidup kembali. Pastikan DM lain serta grup tetap independen.

**46 · Hindari status backup mundur saat pekerjaan bersamaan — tinggi, teruji.**

- Dua proses `scripts/backup-db.sh` memakai database sementara yang sama dengan rclone tiruan. Proses pertama lambat dan gagal di Drive (keluar 2), proses kedua sukses lebih dahulu (keluar 0). Dua arsip tersedia, tetapi berkas status berubah dari `uploaded` ke `failed` untuk arsip lebih lama. Penggantian berkas atomik di `scripts/backup-status.mjs` belum menjamin urutan antarproses. Ini kasus terpisah dari izin baca rclone di VPS pada audit sebelumnya.
- Koordinasikan backup manual dan terjadwal per database hingga rotasi dan unggahan selesai. Jika sibuk, kembalikan status khusus tanpa menimpa status yang sedang berjalan. Cegah hasil lama mengganti hasil baru. Selaraskan timeout `src/commands/owner/backup.ts` dengan penghentian proses anak dan penanganan di `scripts/maintain-server.sh`.
- Uji dua proses pada detik sama dan berbeda, timeout upload, izin rclone ditolak, retensi satu arsip dan proses terputus. Status harus menunjuk snapshot terbaru yang benar. Kegagalan lokal menghentikan maintenance, sedangkan snapshot lokal valid dengan Drive gagal tetap mengizinkannya.

### Gelombang 2 · Ruang sementara dan pengiriman

**47 · Masukkan unduhan publik ke batas gabungan — teruji.**

- `queuePublic` di `src/services/downloader/downloader-service.ts` memakai antrean tanpa membuka `DownloadWorkspace`. Dalam uji `sharedFile`, 1.024 byte ditulis ke berkas dan penghitung downloader masih 0. Jalur `.mediafire`, `.terabox` dan pengambilan paket stiker di `src/commands/downloader/public-links.ts` perlu ditinjau bersama. Batas per berkas dan pemeriksaan kapasitas Sender tetap ada.
- Gunakan reservasi bersama untuk berkas publik sejak transfer hingga pembersihan setelah ACK. Jangan menahan slot jaringan saat menunggu ACK atau menghitung berkas fisik yang sama dua kali dalam satu anggaran.
- Uji dua file publik dan satu album bersamaan, dengan dan tanpa Content-Length, pengiriman lambat, pembatalan dan kegagalan transfer. Pastikan 256 MiB gabungan, pengecualian satu dokumen besar saat sendirian, puncak terlihat di `.health resources` dan reservasi akhir nol.

**48 · Kembalikan slot draf setelah akses grup dicabut dan batasi ukuran draf suara — teruji.**

- Dua belas draf kosong `.pdf mulai` di satu grup masih memenuhi semua slot setelah pencabutan. Grup kedua ditolak sampai draf kedaluwarsa. Kunci berversi mencegah akses ke draf lama, tetapi tidak langsung membebaskan slot. Di penyimpanan draf suara, 10 berkas sintetis masing-masing 30 MiB diterima sekaligus. Total 300 MiB adalah ukuran logis berkas uji sparse, bukan pengukuran RAM atau blok disk.
- Hubungkan siklus hidup draf di `src/commands/tools/pdf-batch.ts` dan `src/commands/media/soundsticker.ts` ke pencabutan izin. Tinjau juga tawaran video YouTube dan paket stiker. Tambahkan anggaran byte bersama untuk draf suara serta batas adil per chat setelah pengukuran. Jangan hapus berkas yang sedang dipakai proses aktif.
- Uji pencabutan selama tambah/selesai, kedaluwarsa, pembatalan dan `.health clean all`. Grup lain langsung memperoleh slot, penanda berkas aktif dilepas tepat sekali, draf lama tidak kembali setelah tambah ulang.

**49 · Pertahankan tiket untuk item yang belum dikirim saat `.ulang` berhenti — teruji.**

- Tiga item berhasil disiapkan. Penolakan pertama menghentikan loop setelah satu panggilan Sender. `claim.finish` menghapus seluruh pilihan, sehingga nomor 3 tidak dapat diminta lagi. Laporan menyatukan yang belum dikirim dan yang hasilnya tidak pasti. Lihat `src/commands/downloader/ulang.ts` dan `src/services/downloader/album-retries.ts`.
- Lacak hasil per indeks. Pertahankan sisa yang belum sempat diajukan ke Sender dengan masa berlaku asli. Bedakan gagal unduh, ditolak, belum dikirim dan ACK tidak pasti. Jangan mengulang otomatis atau memperpanjang tiket. Jangan mengirim ulang item sukses dan tidak pasti.
- Uji penolakan awal/tengah, antrean penuh, timeout ACK, tiket serentak, pembatalan dan kedaluwarsa. Cek setiap nomor yang tersedia, jumlah panggilan CDN, serta statistik maksimal satu kali untuk album lengkap.

### Gelombang 3 · Konsistensi dan efisiensi

**50 · Samakan cakupan daftar dan pembatalan pengingat — perilaku teruji, kebijakan perlu dikonfirmasi.**

- `.remind list` di grup hanya menampilkan isi grup tersebut. Dalam uji, pengguna yang sama dapat membatalkan pengingat miliknya di grup B lewat `.remind del` di grup A. `cancelReminderById` tidak menerima chat asal. Owner juga memiliki hak pembatalan global.
- Usulan batasi pembatalan di grup ke grup aktif dengan syarat chat pada kueri SQLite. Pertahankan pengelolaan lintas chat milik pengguna dari DM. Sepakati apakah hak global Owner cukup dari DM. Uji nomor pengingat dari DM, dua grup, pengguna lain, alias dan pengingat yang sudah diklaim. Jangan membocorkan keberadaan pengingat di luar cakupan.

**51 · Pisahkan deteksi pesan duplikat antar-chat — teruji sintetis, frekuensi nyata belum diketahui.**

- Dua pesan sintetis dengan ID sama di grup berbeda menghasilkan satu diterima dan satu ditolak sebagai duplikat oleh `src/core/intake.ts`. Kunci pesan masuk dan induk HD hanya memakai ID. Belum ada bukti tabrakan ID pada trafik produksi.
- Gunakan identitas chat yang konsisten bersama ID pesan, termasuk hubungan induk-anak HD. Tinjau penanda pesan bot sendiri secara terpisah. Uji dua grup, DM PN/LID, pengiriman ulang di chat sama, album sah dan unggahan HD ganda. Pertahankan batas cache dan pencegahan balasan ke pesan sendiri.

**52 · Ukur penggunaan RAM dan jeda event loop pada respons AI — risiko dari telaah kode.**

- `src/services/ai/ipv4-fetch.ts` menampung potongan respons, menggabungkannya, lalu mendekompresi secara sinkron sebelum membuat Response. Belum ada bukti gangguan VPS atau kehabisan memori dari jalur ini.
- Ukur dua interaksi bersamaan dengan respons sintetis normal, besar, terkompresi dan terputus. Bandingkan puncak RAM, jeda event loop dan P95 `.ping`. Jika berdampak, batasi ukuran sebelum dan sesudah dekompresi serta evaluasi aliran asinkron. Pertahankan keep-alive, timeout, pembatalan dan perhitungan kuota tanpa retry tambahan.

### Verifikasi saat implementasi berikutnya

Mulai dari 44–46. Tambahkan tes regresi yang gagal pada versi awal untuk setiap temuan sebelum memperbaiki kode. Ulangi simulasi Bot 2 dengan tiga grup, DM, SQLite sementara, provider serta ACK tiruan, 768 MiB, dua CPU dan swap nonaktif. Catat puncak RAM, P95 teks, jumlah panggilan, berkas sisa dan hasil verifikasi. Pisahkan waktu proses internal dari waktu pesan muncul di HP. Tidak perlu mengakses produksi untuk tes ini.

## Prioritas 41–43 · Rencana Bot 2

- **41.** Batasi gabungan berkas unduhan sejak respons CDN sampai pembersihan. Ukur puncak per tahap dan uji tiga grup bersamaan, CDN lambat, pembatalan, dokumen besar, P95 teks dan pembersihan.
- **42.** Simpan identitas commit hasil build. Bedakan HEAD saat diperiksa, build di disk dan kode yang dimuat proses. Uji pull tanpa build dan build tanpa restart.
- **43.** Sediakan tiket sementara untuk mengulang item album yang pasti gagal. Ikat ke chat, pengirim dan izin grup. Cegah pengiriman ganda, pengulangan ACK tidak pasti dan penghitungan ganda.
- **Backup Drive.** Periksa hak baca konfigurasi layanan di VPS secara baca saja. Perbaiki diagnosis lokal tanpa mencetak lokasi file atau keluaran mentah rclone ke chat.

### Hasil implementasi dan pengujian 41–43

- **41.** Downloader memesan byte dari Content-Length dan mengecek setiap potongan HTTP sebelum ditulis. Pemakaian tetap dihitung selama normalisasi dan pengiriman sampai pembersihan. Batas gabungan 256 MiB berlaku untuk album. Dalam uji terpisah tiga aliran sintetis tanpa Content-Length menulis 128 + 96 + 32 MiB dan permintaan tambahan ditolak. Dokumen 300 MiB berhasil saat sendirian dengan batas uji 320 MiB. Pemakaian akhir nol. Hasil alat eksternal dicocokkan dengan isi direktori saat berganti tahap, sehingga penulisan sesaat di luar aliran HTTP dapat melampaui anggaran.
- **42.** `pnpm build` menyimpan commit, waktu dan ID build di `dist/build-info.json` setelah TypeScript berhasil. Uji modul produksi dalam direktori sementara memicu peringatan build setelah HEAD berubah, peringatan restart setelah build diganti, dan tidak ada peringatan setelah modul dimuat ulang. Perubahan lokal tanpa commit tidak dibedakan dari HEAD berdasarkan SHA.
- **43.** `.ulang <kode> [nomor]` mengakses kembali item yang pasti gagal dari tautan CDN album TikTok atau Instagram. Tiket RAM bertahan hingga lima menit untuk chat dan pengirim asal, sekali per item, maksimum 100 tiket dan 20 item per tiket. Penolakan eksplisit bisa diulang. Konfirmasi tidak pasti, item sukses, pengguna lain, grup lain, tiket kedaluwarsa serta akses yang dicabut lalu diberikan kembali ditolak. Tautan yang sudah kedaluwarsa tidak memicu permintaan API baru.
- **Simulasi Bot 2.** Profil dan sesi diperiksa di PC. Dua pengujian tiga grup menggunakan SQLite sementara, router dan Sender asli, soket WhatsApp dan provider tiruan, batas cgroup 768 MiB, dua CPU, tanpa swap. Puncak RAM 133,6 dan 147,0 MiB, nol OOM. P95 lokal dari 20 perintah teks saat CDN tertahan masing-masing 2,77 dan 2,41 ms. Satu pekerjaan dibatalkan sebelum provider. Dua panggilan provider dan tujuh transfer CDN termasuk satu gagal dan satu pengulangan menghasilkan enam konfirmasi media dan dua statistik album. Puncak gabungan berkas 5 MiB. Tidak ada sisa berkas atau reservasi. Angka waktu tidak mengukur latensi jaringan ke HP.
- **Backup.** Pemeriksaan baca saja di VPS menemukan layanan berjalan sebagai `muhayara`, sedangkan `rclone.conf` milik root dengan izin 600. Akun layanan tidak dapat membaca file. Perbaikan kepemilikan dan pengujian unggahan nyata oleh pengelola VPS masih diperlukan. Skrip lokal mengecek keterbacaan konfigurasi. DM Owner tidak memuat keluaran mentah proses. Tes memakai rclone tiruan dan database sementara.
- **Verifikasi lokal.** Instalasi dependensi dengan lockfile, typecheck, 399 tes dalam 40 berkas pada batas 768 MiB dan 2 CPU, build, pengecekan diff dan pemindaian rahasia lulus. Tidak ada perubahan yang di-stage.

## Prioritas 38–40 · Rencana dan verifikasi Bot 2

- **38 · Memori AI.** Hapus sesi lokal dalam transaksi pencabutan whitelist. Uji pencabutan lewat nama dan JID, respons terlambat, penambahan ulang, restart, isolasi grup dan DM.
- **39 · Pemulihan backup.** Validasi struktur dan kueri aplikasi di salinan sementara. Pastikan versi lama yang bisa dimigrasikan tetap lolos. Jika gagal, pertahankan arsip baik terakhir dan hentikan unggahan.
- **40 · Metadata YouTube.** Lepas pemesan yang membatalkan atau mengganti pencarian. Bebaskan slot tunggu segera dan hentikan proses metadata jika tidak ada pemesan tersisa. Pertahankan permintaan yang masih dibutuhkan chat lain.

### Hasil implementasi 38–40

- **38 selesai.** Pencabutan melalui nama atau JID menghapus referensi `ai_sessions` bersama entri whitelist dalam satu transaksi. Jika penghapusan sesi gagal, akses tetap seperti semula. Uji setelah grup ditambahkan kembali dan database dibuka ulang memastikan jawaban lama tidak memulihkan sesi. Dua grup lain dan DM tetap memiliki konteks. Penghapusan hanya berlaku untuk referensi lokal saat pencabutan.
- **39 selesai.** `scripts/verify-backup.mjs` memeriksa tabel dan kolom serta menjalankan kueri baca dari salinan sementara, termasuk ketika pengingat kosong. Skema lama yang mendukung penambahan `settings_json` dan `priority` tetap lolos. Pemulihan melalui BotDatabase membaca whitelist, pengaturan grup dan pengingat. Perubahan nama kolom `reminders.message` menghentikan publikasi, rotasi dan unggahan. Arsip baik terakhir tetap identik.
- **40 selesai.** `.yt 0` dan penggantian pencarian melepas tiket sesuai chat dan pengirim. Uji pembatalan sebelum giliran menghasilkan nol proses untuk video tersebut. Dua grup berbagi satu pencarian ketika satu pemesan mundur. Proses metadata sintetis menerima SIGTERM saat pemesan terakhir batal. Unduhan media yang telah berjalan tetap lanjut. Uji 64 pemesan dengan 363 pembatalan kumulatif hanya membutuhkan satu pencarian untuk dua pemesan tersisa. Antrean akhir kosong.
- **Verifikasi lokal.** Profil dan sesi Bot 2 diperiksa tanpa menautkan ulang. Dua simulasi tiga grup memakai SQLite sementara, soket WA dan Gemini tiruan, serta proses anak sintetis untuk yt-dlp dan rclone. Batas 768 MiB, dua CPU, swap nonaktif, puncak masing-masing 142,6 dan 132,9 MiB tanpa OOM. Tidak ada pesan WA sungguhan, akses VPS, panggilan provider berbayar atau perubahan database produksi. Typecheck, 389 tes Vitest dalam 39 berkas di batas yang sama, build, pemeriksaan perbedaan Git dan pemindaian rahasia lulus.

## Implementasi prioritas 35–37 · Bot 2

- **35 · Privasi audit.** `.logs`, `.logexport` dan alias hanya menampilkan laporan di DM Owner. Grup mendapat petunjuk DM tanpa isi laporan atau pembuatan CSV. Anti-Link mencatat jenis tautan dan status penghapusan. Laporan, ringkasan dan CSV menyamarkan undangan lama. Data historis SQLite tetap utuh.
- **36 · Konfirmasi kiriman.** Media, termasuk stiker suara, serta penghapusan pesan membedakan ACK server WhatsApp positif, penolakan dan hasil yang belum pasti. Bot menunggu konfirmasi di luar antrean kirim. Pesan error tidak menjadi sampel hasil sukses di `.health perf`. Pengiriman ulang sebagai dokumen untuk video/audio besar hanya dilakukan setelah penolakan eksplisit. ACK server tidak mengukur kapan HP menampilkan hasil.
- **37 · Album parsial.** TikWM, JereXD TikTok dan Instagram menjaga jumlah serta posisi item sejak daftar media diterima hingga normalisasi dan pengiriman. Laporan membedakan gagal transfer/proses, ditolak, belum terkonfirmasi, belum dikirim serta terpotong batas slideshow. Alternatif video dihitung satu. Jika yt-dlp menghasilkan file tetapi proses gagal, hasil tidak dihitung lengkap. Jumlah asli terbatas pada daftar yang diberikan provider.
- **Simulasi lokal.** Profil dan sesi Bot 2 diperiksa. Tiga grup whitelist sintetis, Owner PN dan LID serta anggota biasa memakai router, renderer `.ttp`, Sender, SQLite di memori dan berkas sementara. Soket WhatsApp serta hasil provider disimulasikan. Dari tiga percobaan per command, hanya satu `.ttp`, satu `.del` dan satu album `.dl` dihitung sukses. `.ping` dijawab dalam 461 ms saat tiga ACK stiker masih tertunda. Puncak cgroup 167,2 MiB dari 768 MiB dengan dua CPU, swap nol, tanpa OOM. Setelah selesai tidak ada ACK, pekerjaan media, byte atau file sementara yang tertinggal. Tanpa akses VPS, pesan WA sungguhan atau panggilan API berbayar.

## Audit 3359fe9 · Rencana prioritas 35–43

Semua butir berikut masih usulan. Audit meliputi jalur pesan, izin grup, SQLite, AI, antrean, media, downloader, Gold, pengingat, backup, diagnostik dan deployment. Tidak ada perubahan kode, konfigurasi atau data bot. Typecheck, build, 344 tes Vitest di 39 berkas, 12 tes offline Gold dan pemindaian rahasia 237 berkas lulus. Uji tambahan memakai data sintetis, SQLite di memori atau direktori sementara, soket dan provider tiruan. Tidak ada pesan WA, permintaan API berbayar atau pemulihan ke database produksi.

VPS diperiksa hanya baca. Layanan aktif, NRestarts 0, 2 CPU terlihat oleh host, kuota CPU unit tidak dibatasi, RAM layanan sekitar 85 MiB dengan puncak 398 MiB dari batas 768 MiB. Ini pengamatan sesaat. HEAD direktori layanan masih `8b87a10`, tiga commit di belakang PC. Berkas build untuk kapasitas media dan status backup serta skrip status backup belum ada di sana. Perbandingan tiga commit tidak menunjukkan perubahan dependensi. `BACKUP_DIR` opsional. Belum ada deploy dari audit ini.

### Gelombang 1 · Privasi dan keandalan hasil

| Prioritas | Bukti dari simulasi | Usulan dan kriteria lulus |
|---|---|---|
| 35 · Privasi audit | Owner menjalankan `.logs` dan `.logexport` di grup B. Keduanya membalas ke B dengan data grup A. Kode undangan sintetis yang ditangkap Anti-Link masih utuh di SQLite dan CSV. Lihat `commands/owner/logs.ts`, `logexport.ts` dan `core/hooks/passive-group-hooks.ts` di `src/`. | Batasi laporan sensitif ke DM Owner, termasuk alias. Di grup cukup arahkan Owner ke DM. Simpan jenis tautan tanpa kode undangan. Samarkan data lama saat dibaca atau diekspor, tanpa menghapus riwayat. Uji dua grup, DM, PN/LID dan pengguna biasa. Sambil menunggu, gunakan DM untuk laporan audit. |
| 36 · Status media dan moderasi | `.ttp` meminta reaksi sukses saat pengiriman tanpa hasil dan saat ACK ditolak. Saat render gagal, ACK balasan error dianggap hasil sukses. Tiga kegagalan menghasilkan dua kenaikan statistik command dan hanya satu kegagalan di `.health perf`. Pada soket kosong, `.del` mencatat sukses walau tidak mengirim operasi penghapusan. | Gunakan hasil kirim eksplisit dari Sender, bedakan diterima server, ditolak dan belum pasti. Pisahkan pesan kesalahan dari hasil yang dihitung di perf. Uji `.ttp`, `.toimg`, `.tomp3`, `.wm`, `.del`, Anti-Link dan jalur serupa dengan soket putus, ACK negatif dan duplikat. Jangan mengulang kiriman yang belum pasti atau menahan jalur teks. |
| 37 · Album parsial | Simulasi TikTok jalur JereXD dengan tiga foto. Transfer kedua gagal. Provider mengembalikan dua berkas tanpa error. `deliverFiles` menyatakan lengkap dan `.mystats` naik satu. Jalur TikWM dan IG juga perlu diuji karena menyaring berkas yang gagal. | Bawa jumlah item yang diminta dan indeks gagal dari provider sampai pengiriman. Bedakan alternatif video, batas slideshow dan kegagalan transfer. Uji 2/3, 3/3, timeout dan ACK parsial. Hanya hasil lengkap menambah statistik. |
| 38 · Memori AI setelah cabut akses | Setelah grup dikeluarkan dari whitelist lalu ditambahkan lagi, panggilan Gemini tiruan masih membawa `previous_interaction_id` dari sebelum pencabutan. Ini bukti penggunaan ulang ID, belum membuktikan konten lama pernah tampil ke anggota. | Usulkan sesi baru setelah pencabutan akses grup. Hapus referensi sesi lokal grup terkait dalam transaksi pencabutan. Uji jawaban lama yang terlambat, restart dan grup B tetap memiliki sesi sendiri. |

### Gelombang 2 · Pemulihan dan efisiensi

| Prioritas | Bukti atau risiko | Usulan dan kriteria lulus |
|---|---|---|
| 39 · Backup siap dipulihkan | Dua arsip sintetis lolos `scripts/verify-backup.mjs`. Arsip normal berhasil dibaca. Pada salinan dengan kolom `reminders.message` diganti nama, `BotDatabase.listDuePendingReminders` gagal sesudah pemulihan sementara. | Tambahkan verifikasi kolom wajib dan kueri baca sesuai aplikasi sebelum rotasi dan upload. Uji skema lama yang masih didukung, skema tak kompatibel, dan database valid tanpa pengingat. Kegagalan menjaga snapshot baik terakhir serta menggagalkan unggahan. |
| 40 · Pembatalan metadata YouTube | Satu slot ditahan. Setelah `.yt 0` mengonfirmasi pembatalan, tiket masih ada di `.antrean` dan satu pencarian tetap dimulai saat slot bebas. Menu usang sudah berhasil dicegah. | Lepas pelanggan yang batal atau digantikan dari `YoutubeMetadataQueue`. Jika peserta terakhir batal sebelum mulai, bebaskan slot saat itu juga. Uji nol panggilan pencarian untuk satu pemesan yang batal dan satu panggilan bila grup lain masih memerlukan hasil. |
| 41 · Anggaran berkas sebelum unggah | Risiko dari telaah kode. Batas 256 MiB di `MediaCapacity` berlaku saat berkas masuk Sender. Album yang sudah diunduh atau sedang dinormalisasi memakai ruang tambahan. Belum ada bukti VPS kehabisan ruang. | Ukur puncak berkas sementara per tahap, lalu batasi byte gabungan album sebelum dan selama unduhan. Pertahankan satu dokumen besar sesuai konfigurasi. Uji tiga grup pada 768 MiB dan 2 CPU dengan CDN lambat, pembatalan, pembersihan, P95 teks dan sisa berkas akhir. |

### Gelombang 3 · Fitur opsional

| Prioritas | Rencana | Kriteria lulus |
|---|---|---|
| 42 · Versi layanan | Tambahkan identitas commit saat build dan saat proses mulai di `.health resources`, berdampingan dengan HEAD lokal saat pemeriksaan. | Simulasi pull tanpa build dan build tanpa restart menghasilkan peringatan yang berbeda. Tidak perlu SSH, token GitHub atau pengungkapan direktori. |
| 43 · Ulang item album gagal | Setelah 37, pertimbangkan `.ulang` untuk indeks album yang pasti gagal, dibatasi pengirim, chat dan masa berlaku. | Tidak mengirim ulang item sukses atau berstatus tidak pasti, menjaga kuota dan tidak menggandakan statistik. Tolak permintaan lintas chat dan cabut tiket saat akses dicabut. |

Sebelum implementasi, konfirmasikan perubahan perilaku publik dan fitur baru. Kerjakan 35–37 terlebih dulu di PC. Uji ulang secara terisolasi sebelum Owner memperbarui bot utama.

## Audit 8b87a10 · Rencana prioritas 27–34

Prioritas 27–34 sudah diterapkan dan diuji di PC. Reproduksi memakai berkas sintetis, SQLite sementara, soket WhatsApp dan API tiruan di PC. Tidak ada pesan sungguhan atau panggilan API berbayar. Pemeriksaan VPS hanya baca. Saat diperiksa, HEAD sama dengan PC, layanan aktif, RAM layanan sekitar 79 MiB dengan puncak 398 MiB dan batas 768 MiB. Ini satu pengamatan, belum menggambarkan beban puncak jangka panjang.

### Gelombang 1 · Akses dan ketahanan

| Prioritas | Bukti dan dampak | Perubahan dan kriteria lulus |
|---|---|---|
| 27 · Pencabutan akses grup | Satu `.brat` yang sudah antre tetap sampai di soket tiruan sesudah grup dihapus. Filter masuk dan pemeriksaan pengingat belum melindungi semua pekerjaan lama. | Ikat pekerjaan dan draf ke versi izin grup. Periksa ulang sebelum mengunduh, mengunggah ke API, dan mengirim dari Sender. Batalkan tugas lama secara senyap, termasuk saat grup ditambahkan kembali. Pertahankan pengecualian Owner untuk `.add` dan aturan mode self. Uji dua grup, pastikan grup lain tetap berjalan. |
| 28 · Media WA masuk | Simulasi kesalahan tulis ENOSPC saat aliran masih terbuka memicu pengecualian di luar penanganan `Sender.downloadMedia`. Permintaan tetap menggantung. | Gunakan pipeline dengan penghitung byte, batas waktu mulai dan jeda data, serta pembersihan setelah stream ditutup. Uji ruang habis, input berhenti, putus koneksi dan ukuran berlebih. Tidak ada crash, berkas parsial atau slot tertahan. |
| 29 · Isolasi media dan notifikasi | Pada dua contoh dengan ID sama, pencarian View-Once untuk B menghasilkan data A. Ini simulasi benturan ID. Pada uji terpisah, `.imgprompt` tetap memanggil Gemini tiruan sekali saat pemberitahuan mengembalikan `undefined`. | Sertakan chat dan ID pesan pada cache, penanda, serta penunggu kirim ulang. Tinjau cache media balasan lain. Uji ID sama di dua chat dan identitas PN/LID. Hentikan unggahan `.imgprompt` bila pemberitahuan gagal. Pastikan nol panggilan provider pada kegagalan tersebut. |
| 30 · Rotasi backup | Dengan `BACKUP_KEEP_COUNT=0`, uji di direktori sementara menghapus arsip lama dan arsip baru sebelum skrip keluar gagal. Nilai bawaan 4. | Validasi bilangan bulat positif sebelum membuat atau menghapus arsip. Uji 0, negatif, teks, 1 dan 4. Konfigurasi salah harus membiarkan seluruh arsip utuh. Pertahankan verifikasi sebelum unggah dan status parsial Drive. |

### Hasil prioritas 27–30 · Bot 2

- Izin grup memiliki versi selama proses berjalan. Pencabutan atau blacklist membatalkan tiket lama dan memutus unduhan WA aktif. Draf lama tidak bisa dipakai sesudah izin diberikan lagi. Pemeriksaan dilakukan saat masuk antrean, sebelum permintaan API dan saat giliran kirim. Permintaan yang terlanjur diterima layanan eksternal tidak dapat ditarik kembali.
- Unduhan masuk memakai pipeline dengan pemeriksaan byte, batas mulai dan jeda data 30 detik serta batas total 180 detik. Uji lokal mencakup ENOSPC, data kosong, ukuran berlebih, respons terlambat dan koneksi putus.
- Cache View-Once, penanda, penunggu kirim ulang dan cache balasan dibatasi per chat. PN dan LID yang telah dipetakan berbagi identitas DM. Pemberitahuan `.imgprompt` yang gagal menghasilkan nol pemanggilan Gemini tiruan, uji positif satu panggilan.
- Retensi backup tetap empat arsip bila variabel tidak disetel. Nilai eksplisit `BACKUP_KEEP_COUNT` harus 1–999999999 dalam notasi desimal tanpa nol di depan. Nilai kosong atau tidak valid membuat skrip berhenti sebelum membuat atau menghapus arsip.
- Simulasi profil dan sesi Bot 2 terverifikasi dengan tiga grup sintetis, SQLite di memori, socket dan API tiruan. Batas cgroup 768 MiB, CPU 0–1 dengan kuota 200%, swap dimatikan. Pada uji akhir puncak RAM 135,9 MiB, nol OOM, nol file sementara tersisa. Grup A dicabut saat `.bratvid` mengantre dan ketika `.scanqr` mengunduh. Tidak ada balasan lama. Setelah penambahan ulang, `.brat` baru berhasil. Grup B menyelesaikan `.bratvid` dan grup C menerima balasan `.ping`. Pengukuran hanya untuk skenario ini, tanpa trafik WhatsApp atau beban FFmpeg produksi.

### Gelombang 2 · Efisiensi dan konsistensi

| Prioritas | Bukti dan dampak | Perubahan dan kriteria lulus |
|---|---|---|
| 31 · Batasi media siap kirim | Uji 12 stiker dari tiga chat dengan unggahan pertama ditahan. Antrean render sudah kosong, sedangkan Sender memiliki satu aktif, 11 menunggu dan 12 berkas sementara. Semua dibersihkan setelah simulasi putus. | Batasi jumlah dan total byte media yang menunggu unggah lintas chat. Periksa kapasitas sebelum konversi mahal. Pertahankan giliran antar-chat dan jalur teks. Bandingkan P95 `.ping`, waktu tunggu, RAM puncak dan byte temp pada batas 768 MiB. |
| 32 · Restart saat menunggu konfirmasi | `Sender.drain()` kembali saat satu konfirmasi server masih ditunggu. Simulasi menerima ACK sesudah drain selesai. | Hentikan penerimaan tugas baru saat shutdown. Tunggu proses aktif dan ACK dengan tenggat bersama sebelum menutup SQLite. Uji ACK terlambat, hilang, dan ditolak. Statistik hanya naik sekali jika terkonfirmasi. Jangan kirim ulang otomatis ketika hasil tidak pasti. |
| 33 · Pilihan `.yt` | Dua pencarian pengguna yang sama dalam satu chat selesai B lalu A. Hasil lama A menimpa menu B. | Beri versi pada pencarian dan tawaran kualitas cadangan. Hanya permintaan terbaru boleh memperbarui pilihan. Uji pembatalan saat pencarian, balasan ke menu lama, dua grup dan pencarian metadata bersama. |
| 34 · Diagnostik Owner | `.health` selalu menuliskan `creds.json`, termasuk saat memakai SQLite. `.health perf` mencatat balasan pertama yang bisa berupa pemberitahuan persiapan. | Sesuaikan label sesi dengan penyimpanan, bedakan waktu pemberitahuan dan hasil akhir terkonfirmasi, tampilkan jumlah ACK tertunda serta byte menunggu unggah. Usulan `.health backup` menampilkan usia snapshot terverifikasi dan status Drive tanpa isi arsip atau kredensial. |

### Hasil 34 · Diagnostik Owner di Bot 2 lokal

- `.health` memeriksa baris kredensial SQLite secara baca-saja atau berkas `creds.json` sesuai penyimpanan. Nomor bot disamarkan. Laporan utama dan `.health resources` membedakan byte menunggu unggah dari total reservasi media, jumlah pekerjaan sebelum pemrosesan dan ACK yang masih tertunda.
- `.health perf <perintah>` memisahkan persiapan, balasan pertama dan ACK hasil terakhir sejak pesan masuk. Hanya hasil terakhir yang sukses dan dikonfirmasi menyumbang sampel ACK. Pemantauan pasif tidak menghambat antrean teks. Pesan antrean dan reaksi tetap dikecualikan. Waktu sampai layar HP tidak terukur.
- `.health backup` membaca metadata lokal per database. Skrip mencatat hasil verifikasi dan unggahan secara atomik dengan izin 0600. Jika verifikasi berikutnya gagal, snapshot terakhir yang lolos tetap tercatat. Laporan memeriksa keberadaan serta ukuran lokal dan tidak menampilkan isi, nama arsip, lokasi atau konfigurasi Drive. Jalur khusus `DB_PATH` dan `BACKUP_DIR` harus konsisten antara bot dan penjadwal. Riwayat arsip lama tidak diasumsikan sudah terverifikasi.
- Simulasi dengan profil Bot 2 terverifikasi, 3 grup, 3 stiker sintetis, soket WA tiruan, database sementara dan rclone tiruan. Batas cgroup 768 MiB, 2 CPU, tanpa swap. Saat unggahan pertama tertahan, 7.560 dari 11.928 byte masih mengantre. Setelah semua diajukan, 0 byte mengantre dan 3 ACK ditunggu. ACK disimulasikan dalam urutan terbalik, 3 sampel tercatat dan semua penghitung kembali nol. Puncak cgroup 180,3 MiB, nol OOM dan nol file temp tersisa. Akses tamu ditolak. Laporan membedakan backup lokal sukses dan Drive gagal. Seluruh 77 tes terarah lulus dalam batas yang sama. VPS dan Bot 3 tidak diakses.

### Hasil 31–33 · Bot 2 lokal dibandingkan dengan 447519d

- **31.** Enam tugas media boleh aktif sampai hasilnya dikirim dan dibersihkan. Enam lagi dapat menunggu sebelum konversi dengan rotasi antar-chat dan pembatalan lewat `.batal`. Jalur teks dan pencarian metadata tetap terpisah. Pemberitahuan antrean dibatasi satu per 1,05 detik dan dilewati jika pekerjaan sudah dimulai.
- Sender menghitung ukuran berkas aktual, termasuk kedua bagian stiker suara, hingga pengiriman atau ACK selesai. Anggaran bersama 256 MiB. Satu berkas lebih besar sampai `MAX_MEDIA_MB` (1.024 MiB pada Bot 2) hanya dapat masuk saat tak ada unggahan lain. Jika hasil tidak muat, bot menolak pengiriman. Batas ini tidak mencakup semua berkas input, draf, hasil lain dalam album, atau RAM proses.
- **32.** Saat berhenti, bot menolak pekerjaan masuk baru dan menunggu pekerjaan aktif, pengingat, Gold, antrean kirim dan konfirmasi dengan satu tenggat 12 detik sebelum menutup koneksi dan SQLite. Jika lewat tenggat, log mencatat peringatan. Hasil yang belum pasti tidak dikirim ulang otomatis. Tes mencakup ACK terlambat, ganda, ditolak, hilang, tenggat habis, serta pengingat berikutnya yang harus tetap menunggu.
- **33.** Pilihan dan tawaran kualitas alternatif `.yt` memakai versi permintaan per pengirim dan chat serta ID pesan menu. `.yt 0` dapat membatalkan saat pemeriksaan awal atau pencarian. Hasil lama dibuang tanpa mengganggu pencarian metadata bersama. Balasan ke menu lama tidak memilih atau membatalkan menu yang lebih baru.

Profil dan sesi Bot 2 diperiksa lokal. Simulasi memakai tiga grup sintetis, SQLite di memori, render stiker asli, transport WhatsApp dan penyedia YouTube tiruan. Batas cgroup 768 MiB, CPU 0–1 dengan kuota 200%, tanpa swap. Dua belas `.brat` tiap 100 ms dan 20 `.ping` tiap 500 ms. Unggahan pertama ditahan sampai detik 2,5. Angka berikut dari pasangan uji terakhir.

| Metrik | 447519d | Setelah 31–33 |
|---|---:|---:|
| File sementara pada detik 1,75 | 12 | 6 |
| Ukuran sementara pada detik 1,75 | 69.134 byte | 34.048 byte |
| Unggahan aktif + menunggu di Sender | 1 + 11 | 1 + 5 |
| P95 hasil siap hingga unggahan mulai | 7.910,5 ms | 4.459,5 ms |
| P95 total perintah stiker | 7.956,1 ms | 7.956,2 ms |
| P95 `.ping` lokal | 1,9 ms | 2,7 ms |
| Puncak RAM cgroup | 129,6 MiB | 143,9 MiB |

Kedua versi menyelesaikan 12/12 stiker dalam urutan A–B–C empat kali, tanpa OOM atau sisa file. Sebagian waktu tunggu berpindah ke sebelum render. Puncak RAM bervariasi antar-pengulangan, sehingga belum ada bukti penghematan RAM. Waktu lokal tidak mengukur jaringan WhatsApp sampai ke HP.

Uji `.yt` terpisah dengan satu pengirim di tiga grup menghasilkan dua menu aktif, satu pencarian dibatalkan dan nol unduhan dari menu usang. Dua unggahan menunggu konfirmasi. Hanya satu masuk statistik setelah satu diterima dan satu ditolak, termasuk saat ACK diulang. Puncak RAM 102,3 MiB, nol OOM dan nol file tersisa. Seluruh 86 tes terarah lulus dengan batas yang sama. Tidak ada akses VPS atau pengiriman pesan WhatsApp sungguhan pada pengerjaan 31–33.

## Brat rata kiri · Bot 2 lokal

- `.brat` dan `.bratvid` memakai margin kiri 32 piksel. Tata letak frasa lengkap menentukan ukuran huruf dan posisi atas untuk animasi kata demi kata.
- Setiap frame WebP mengganti kanvas 512×512 dengan latar putih penuh untuk mencegah jejak teks dari frame transparan. Durasi tetap 260 ms per langkah dan 1.050 ms di akhir.
- Simulasi router dengan sesi Bot 2 terverifikasi, SQLite di memori dan pengiriman lokal. Sampel `aku admin. kamu member` menghasilkan empat frame opak, frame terakhir identik dengan stiker statis. Tampilan WhatsApp di HP belum diuji.

## Prioritas 23–26 · Bot 2 lokal

- **23.** Versi sesi per chat melindungi penulisan hasil Gemini, pemulihan sesi kedaluwarsa serta antrean lama ketika `.ai reset` dijalankan. Batas tiga permintaan percakapan per chat, dua aktif dan delapan total lintas Gemini. Foto `.ai` dibaca asinkron setelah diterima antrean. Pekerjaan menunggu tetap bisa dibatalkan lewat `.batal`.
- **24.** Hilangkan identitas yang tidak diperlukan dari logger router, pengiriman dan AI. Samarkan JSON akhir Pino, termasuk child logger, parameter pesan, error dan URL bertanda tangan sebelum transport pretty. Identitas database dan audit Owner dipertahankan.
- **25.** Uji satu kali masing-masing untuk video CloudConvert dan suara Groq dengan persetujuan pemilik. Jalur QR, stiker, PDF lokal dan opsi iLoveAPI tidak berubah. Semua varian `.compress` tetap ke CloudConvert sesuai keputusan sebelumnya. Tidak ada perpindahan otomatis media privat ke layanan baru.
- **26.** Tambah `.health quota` khusus Owner. Dua tabel SQLite baru menyimpan agregat per layanan serta hash pesan dengan masa berlaku 24 jam, dibersihkan ketika ada reservasi berikutnya. Transaksi singkat sebelum pengajuan mencegah perebutan tempat terakhir dan replay lintas restart. Semua percobaan termasuk yang statusnya belum pasti masuk hitungan. Batas berlaku per database bot, bukan seluruh akun provider. Bawaan empat variabel `*_DAILY_LIMIT` adalah 0. Penghitung berganti hari pukul 00.00 WIB, jeda HTTP 429 tetap berlaku. SDK Gemini tidak mengulang otomatis permintaan berbayar yang hasilnya tidak pasti.

### Pengukuran sintetis pada profil Bot 2

PC lokal dengan cgroup v2, dua CPU logis, kuota CPU 200%, MemoryMax 768 MiB, swap dinonaktifkan, heap lama Node 256 MiB. Sesi Bot 2 hanya diperiksa, SQLite di memori dan WhatsApp simulasi. Tidak ada akses ke VPS pada tahap ini.

| Uji | Hasil |
|---|---|
| Tiga grup, 10 permintaan AI foto 12.023.329 byte, 36 ping | Dua pekerjaan aktif, enam menunggu, dua ditolak sebelum unduh. Reset menghentikan dua antrean lama dan membuang satu jawaban aktif. Lima jawaban di dua grup lain. Replay tidak mengunduh lagi. Puncak cgroup 295,3 MiB, nol swap dan OOM. Gemini disimulasikan termasuk serialisasi payload. P95 ping sejak waktu terjadwal 25 ms, di router 0,2 ms. |
| Video 1080p 30 FPS 10 detik, 20.643.818 byte, FFmpeg lokal | 5,34 detik, 3.435.087 byte, SSIM 0,987565. Puncak cgroup 533,1 MiB untuk FFmpeg mandiri. |
| Video sama lewat `.compress doc` CloudConvert Live | 27,29 detik sampai siap. Unggah 9,37 detik. Hasil 3.692.795 byte, SSIM 0,987466. H.264 yuv420p, AAC, durasi, resolusi dan FPS cocok. Satu kredit terlapor. Penghapusan job HTTP 204. |
| Groq Live, audio eSpeak sintetis Inggris 15,33 detik dari uji sebelumnya | FFmpeg lokal menyiapkan OGG 52.405 byte. HTTP 200 sesudah 448 ms dari POST, transkrip siap 770 ms sejak awal simulasi bersama. Seluruh 41 kata sesuai setelah normalisasi angka dan kapitalisasi. Satu permintaan, kredit aktual Groq tidak dilaporkan. |

Dua panggilan Live dijalankan bersamaan dengan satu ping grup ketiga. Puncak cgroup proses uji bersama 82,2 MiB, tanpa swap dan OOM. Angka ini mencakup router, persiapan audio dan pemeriksaan video. Tidak termasuk koneksi WhatsApp atau beban lain di host. Pembanding FFmpeg hanya mengukur encoder mandiri. Hasil satu sampel tidak menjamin latensi jaringan atau biaya berkas lain.

Perbandingan konfigurasi memakai salinan VPS lokal. Pertahankan lokasi data, nomor dan mode autentikasi tiap perangkat. Nilai bawaan stiker cocok dengan PC. Gold khusus laptop. Tambahkan kunci provider produksi hanya untuk fitur yang dipakai.

---

## Prioritas 19–22 · implementasi dan simulasi Bot 2

- **19** Satu slot komputasi dan lima tempat tunggu bergiliran antar-chat untuk stiker berat, normalisasi unduhan, FFmpeg musik IG, audio Groq, Sharp foto besar serta worker dan validasi PDF. Pekerjaan bertingkat memakai ulang slot yang sudah dipegang. Tiket yang menunggu tetap dapat dibatalkan. Foto stiker hingga 2 MP punya jalur ringan. Profil kecil membatasi transkode video hingga 2.073.600 piksel dan menolak kerja berat baru bila sisa memori efektif di bawah 160 MiB.
- **20** Slot pengiriman dilepas saat koneksi putus atau pengajuan melewati batas 15 detik untuk teks dan 120 detik untuk media. ACK media wajib punya jendela 10 detik lagi setelah pengajuan. Hasil yang tidak pasti tidak dicoba ulang otomatis. Reaksi dan notifikasi antrean mendahulukan balasan teks. Pemberitahuan yang sudah kedaluwarsa dilewati.
- **21** Owner dapat memeriksa `.health resources`. HEAD adalah versi Git saat pemeriksaan dan waktu build berasal dari berkas hasil kompilasi. Probe alat disimpan 60 detik. Kesiapan PDF mencakup pemeriksaan worker lokal untuk mode API. Groq menggunakan Whisper jarak jauh sehingga model dan pywhispercpp lokal tidak dibutuhkan. Pemeriksaan kunci hanya melihat keterisian.
- **22** Gambar diperiksa dengan ffprobe dan dekode Sharp terbatas. Konversi video diperiksa ulang untuk ukuran, durasi, codec dan trek audio. Bila konversi gagal, sumber dengan metadata valid dapat dikirim sebagai dokumen. Hasil sebelah yang gagal tetap dilaporkan. Tambahan tes untuk JPEG terpotong, video VP9 melebihi batas dan timeout, izin Owner, dependensi hilang, pembatalan bertingkat serta socket terputus sebelum ACK.

### Simulasi lokal

Profil dan sesi Bot 2 diperiksa hanya-baca, SQLite di RAM, tiga grup sintetis, dua CPU logis dengan kuota 200%, heap lama Node 256 MiB, MemoryMax 768 MiB dan swap nonaktif. Tiga putaran masing-masing menjalankan dua `.sac`, satu `.dl`, satu `.compress` dan satu `.transcribe` bersamaan. Ada 24 `.ping` berselang 800 ms dan satu `.health resources`. FFmpeg dan ffprobe nyata pada video sintetis 720×1280 selama tiga detik. Bot memakai berkas sumber lokal, balasan WhatsApp tiruan, hasil CloudConvert dan Groq simulasi dengan jeda 100 ms. Reaksi dan pengiriman stiker suara ditiru langsung. Durasi ini tidak mengukur jaringan atau perangkat penerima.

| Ukuran | Sebelum prioritas notifikasi | Build akhir |
|---|---:|---:|
| Perintah berhasil | 40/40 | 40/40 |
| P95 ping lokal | 2.040 ms | 402 ms |
| Tunggu seluruh antrean median / P95 | 181 ms / 2,24 dtk | 0,2 ms / 2,61 dtk |
| RAM puncak cgroup | 196 MiB | 194 MiB |
| Swap / OOM kill | 0 / 0 | 0 / 0 |

Pada build akhir, 12,10 detik CPU kumulatif, nol periode throttling dan maksimal tiga pekerjaan menunggu slot komputasi. P95 seluruh antrean mencakup waktu tunggu berlapis per perintah. Angka dari satu skenario singkat ini tidak menjamin kapasitas saat trafik berkelanjutan. Simulasi awal 40 ping/detik dihentikan karena melampaui batas tiga pesan teks/detik. Batas laju pengiriman tetap dipertahankan.

Validasi lokal lulus untuk typecheck, 299 tes pada 33 berkas, build dan pemeriksaan rahasia. Tidak ada perubahan VPS. Untuk deployment, pertahankan identitas, penyimpanan sesi, DB dan heartbeat produksi. Siapkan konfigurasi Groq, CloudConvert, iLoveAPI dan Telegram sesuai fitur yang diaktifkan. Jangan menyalin seluruh konfigurasi PC ke server.

---

## Migrasi Groq dan tinjauan perubahan dari VPS

Perbandingan dari `4dd7f9e` (VPS) ke `d95ca64` (delapan commit di PC) ditambah migrasi ini. Pemeriksaan SSH hanya membaca status layanan, versi, kemampuan FFmpeg dan keberadaan berkas. Belum ada deployment. RAM tersedia saat diperiksa 501 dari 887 MiB. Layanan memakai sekitar 102 MiB, puncak 122 MiB dengan batas 768 MiB. Snapshot ini diambil sebelum fitur baru berjalan di VPS.

### Jalur transkripsi

- Ganti Whisper Tiny dengan Groq Whisper Large V3 Turbo untuk `.transcribe` dan kedua mode audio YouTube. Buang dependensi Python khusus Whisper dari proyek. File model dan paket yang sudah tersimpan di PC tidak dihapus. Pertahankan FFmpeg untuk memisahkan trek suara, mengecek durasi sebenarnya dan menyaring senyap. Gunakan antrean Groq terpisah, beritahu pengguna sebelum unggah, tolak pengalihan alamat dan hentikan permintaan sementara ketika HTTP 429.
- Profil Bot 2, dua CPU logis, proses baru per berkas, SQLite memori, router asli, WhatsApp simulasi, satu kali per sampel per mesin. RSS mencakup Node dan proses anak yang disampel sekitar tiap 8 ms. Ketiga permintaan Groq Live mendapat HTTP 200. Pemberitahuan awal API tercatat 2–3 ms di simulasi. Sebelumnya respons pertama langsung berupa transkrip. Waktu tabel diukur sampai command selesai, tanpa jaringan WhatsApp.

| Sampel sintetis | RAM lokal → Groq | Waktu lokal → Groq | Audio terkirim |
|---|---:|---:|---:|
| VN Indonesia 10,15 detik | 270 → 176 MiB | 1.556 → 815 ms | 33.547 byte |
| Video Inggris 15,33 detik | 275 → 181 MiB | 1.645 → 807 ms | 54.238 byte |
| MP3 Indonesia otomatis 48 detik | 367 → 175 MiB | 15.370 → 1.189 ms | 161.647 byte |

Pada teks sintetis, setelah menyamakan angka sembilan, kapitalisasi dan tanda baca, Groq menghasilkan satu perbedaan kata dari 17 pada VN, nol dari 41 pada video dan satu dari 88 pada MP3. Whisper Tiny lokal salah mendeteksi bahasa MP3. Sampel terbatas ini tidak menjamin akurasi pada rekaman nyata. Uji YouTube memakai simulasi tanpa permintaan tambahan ke Groq atau Gemini.

### Dampak delapan commit dan migrasi pada Bot 1

| Perubahan | Dampak dan kebutuhan saat deployment |
|---|---|
| `f0aba38` dan `054aace` | Folder pribadi diabaikan Git. Menu interaktif hanya untuk pengembangan saat berkas lokal ada. Entrypoint produksi tetap `dist/index.js`. |
| `2fe468f` dan `d95ca64` | Brat, Bratvid, QR dan ScanQR lokal. Instalasi Node memakai lockfile baru termasuk jsQR. Semua varian `.compress` memakai `CLOUDCONVERT_API_KEY`. RAM video turun tetapi unggahan besar bisa lebih lambat. |
| `e01416f` dan `9229290` | PDF, MergePDF dan CompressPDF membutuhkan worker Python, pikepdf dan Pillow dari `requirements-pdf.txt`, termasuk mode iLoveAPI. `ILOVEPDF_PUBLIC_KEY` opsional. Skrip update saat ini tidak memasang lingkungan Python. |
| `f7513fe` dan migrasi Groq | `GROQ_API_KEY` untuk suara. Subtitle via yt-dlp. `GEMINI_API_KEY` untuk ringkasan dan `.imgprompt`. Opsi transcript tidak memanggil Gemini. FFmpeg, libopus, volumedetect, atrim, aresample, ffprobe dan yt-dlp tersedia pada VPS saat dicek. |
| `12cdbfc` | MediaFire dan stiker komentar TikTok memakai sumber publik. Telegram memakai `TELEGRAM_BOT_TOKEN` atau JereXD saat opsi api dipilih. TeraBox memerlukan metadata publik valid sebelum jalur cadangan JereXD. Akses provider dari jaringan VPS belum diuji. |

**Urutan berikutnya.** Cek kesiapan dependensi dan kunci tanpa memperlihatkan isinya (21). Batasi pemakaian bersama PDF, pembuatan stiker, ekstraksi audio dan normalisasi downloader (19). Perbaiki pengiriman menggantung saat koneksi putus (20). Terapkan pemantauan kuota lintas pengguna (26). CloudConvert dan Groq sudah menuntaskan migrasi penyedia pada prioritas 25. Risiko reset AI, validasi downloader dan redaksi log pada catatan terdahulu tetap terpisah.

## CloudConvert untuk semua varian `.compress` · bagian dari prioritas 19 dan 25

- Atas permintaan pemilik, pindahkan kompresi foto, video, `doc` dan `24fps` ke CloudConvert. Jangan lakukan kompresi lokal saat gagal. Pertahankan validasi metadata, batas 35 MB, perlindungan berkas aktif dan konfirmasi WhatsApp. `.compresspdf` tetap terpisah.
- Satu antrean CloudConvert dengan lima tempat menunggu, giliran per chat, `.antrean` dan `.batal`. Beri pemberitahuan saat proses dimulai. Batasi tujuan unggah dan unduh ke domain CloudConvert dan bucket regional miliknya. Jangan teruskan token API ke penyimpanan atau ulangi job berbayar otomatis.
- Perbandingan satu kali per input di PC dengan dua CPU logis, profil Bot 2, router asli, SQLite memori, unduh dan kirim WhatsApp simulasi. CloudConvert Live mengonfirmasi satu kredit per konversi dan HTTP 204 untuk penghapusan kedua job. Puncak RSS diambil tiap sekitar 8 ms dari proses Node dan turunannya. Ini bukan pengukuran VPS atau waktu ke HP.

| Input sintetis | RSS lokal → API | Hasil siap lokal → API | Ukuran hasil lokal → API |
|---|---:|---:|---:|
| Foto 3000×2000, 5.590.533 byte | 160 → 133 MiB | 1,39 → 15,57 dtk | 1.973.146 → 2.598.993 byte |
| Video 1080p 30 FPS + AAC, 3 detik, 6.198.922 byte, `24fps doc` | 653 → 189 MiB | 1,78 → 14,80 dtk | 978.315 → 1.060.825 byte |

Pemberitahuan awal API pada simulasi tiba dalam 2–4 ms. Sebelumnya respons pertama langsung berupa hasil akhir. Upload foto dan video masing-masing 10,43 dan 8,68 detik. Hasil video API terverifikasi H.264 1920×1080, 24 FPS, yuv420p dan AAC. Setelah tes Live, pemberitahuan dimulai bersamaan dengan unduhan WhatsApp dan antrean dipisahkan dari analisis. Validasi lanjutan memakai simulasi tanpa pengulangan job Live. Prioritas 19 untuk pekerjaan berat lain dan evaluasi API transkripsi masih terbuka.

## Audit setelah tahap 1–4 dan iLoveAPI · rencana 19–26

Audit PC pada `9229290`, VPS dibaca pada `4dd7f9e` (selisih tujuh commit). Belum ada perubahan runtime atau deployment. Tes sintetis di PC memakai SQLite memori, respons AI dan socket WhatsApp tiruan. Tidak ada unggahan atau panggilan API berbayar.

### Kondisi dan risiko sebelum deploy

- Snapshot VPS saat beban rendah, 2 vCPU, RAM 887 MiB, tersedia 510 MiB, swap terpakai 582 MiB. Selama dua interval satu detik tidak ada lalu lintas swap. Layanan bot memakai 102 MiB, puncak tercatat 122 MiB, batas 768 MiB. Tidak ada kejadian OOM atau restart yang tercatat untuk layanan saat pemeriksaan. Data ini belum mengukur beban fitur baru.
- Di direktori layanan belum ada `.venv/bin/python` dan worker baru. `scripts/update-bot.sh` memasang dependensi Node dan melakukan build, tanpa persiapan Python atau model. `src/services/media/ilovepdf.ts` memanggil worker sebelum unggah dan sesudah unduh. Opsi API tetap membutuhkan validasi lokal. `src/index.ts` mencari model Whisper di direktori `models` di samping database.
- Pengukuran PC Linux dibatasi dua CPU logis dengan RAM laptop. FFmpeg memproses video sintetis testsrc2 H.264 30 FPS selama 3 detik, tanpa audio, CRF 28. Tabel menunjukkan puncak RSS FFmpeg per proses dan waktu dinding dari satu percobaan. Profil uji memakai preset veryfast dengan `rc-lookahead=4:ref=1:bframes=2`. Kualitas visual belum dibandingkan. Jangan menyamakan angka PC dengan latensi VPS.

| Resolusi | Saat ini (medium) | Profil hemat (eksperimen) |
|---|---:|---:|
| 720p | 307 MiB / 0,97 dtk | 169 MiB / 0,47 dtk |
| 1080p | 550 MiB / 1,93 dtk | 272 MiB / 1,07 dtk |
| 4K | 1.758 MiB / 7,67 dtk | 763 MiB / 3,37 dtk |

Sampel terpisah pada jalur `.compress` hasil build memberi puncak 548 MiB untuk 1080p dan 1.755 MiB untuk 4K. Jeda event loop P95 di atas interval ukur 10 ms berubah dari 0,26 menjadi 1,71 ms saat memproses video 1080p enam detik. Angka ini tidak mencakup jaringan WhatsApp atau kondisi kekurangan RAM. Pada 4K, bahkan profil hemat ditambah memori dasar layanan bisa melewati batas 768 MiB.

Foto JPEG sintetis 6/24 MP menghasilkan puncak RSS 138/289 MiB untuk proses Node kompresi terpisah dan 93/196 MiB untuk worker pembuat PDF. Pemeriksaan foto saja menggunakan 58/126 MiB. Whisper Tiny lokal pada nada sintetis 20 detik mencapai 167 MiB. Ini sampel proses, bukan kenaikan RAM di atas bot atau batas maksimum semua input.

### Urutan kerja yang diusulkan

19. **Batasi pekerjaan berat bersama sebelum deploy.** Antrean di `sticker-service.ts` dan `downloader-service.ts` berjalan independen. Satukan izin pemakaian CPU/RAM ketika FFmpeg, Whisper, Sharp gambar besar dan worker PDF aktif, termasuk normalisasi downloader dan validasi PDF API. Pertahankan giliran per chat, jalur teks, pembatalan dan batas antrean. Pindahkan foto besar dari jalur ringan. Uji dua grup dengan `.dl`, `.compress`, `.sac`, `.transcribe` dan `.ping` bersamaan. Ukur puncak seluruh proses serta P95. Jangan jalankan 4K lokal pada profil VPS kecil.
20. **Pulihkan antrean pengiriman setelah putus koneksi.** Di `src/core/sender.ts`, `reply` dan `sendMedia` menunggu `sendMessage` tanpa batas waktu pengajuan. Timer ACK media baru berjalan setelah upload. Simulasi socket tertutup dan Promise menggantung menahan dua dari empat pengiriman lintas chat selama 11 detik hingga Promise dilepas manual. Tambahkan penanganan penutupan socket dan batas waktu sesuai jenis unggahan. Tes ACK terlambat, koneksi baru, pembersihan listener, dan pastikan pengiriman tak pasti tidak diulang otomatis atau dihitung sukses.
21. **Periksa kesiapan fitur dan sediakan `.health resources` khusus Owner.** Periksa versi commit/build, encoder, Python, pikepdf, Pillow, pywhispercpp, model dan keberadaan kunci opsional tanpa mencetak nilainya. Tampilkan memori seluruh layanan, batas, swap, OOM, jeda event loop dan waktu antre. Tampilkan fitur yang belum siap sebelum mengunduh media. Uji dengan dependensi yang sengaja tidak tersedia di lingkungan sementara.
22. **Perketat hasil downloader.** Di `media-normalizer.ts` JPEG sintetis yang dipotong menjadi 200 byte lolos pemeriksaan header walaupun gagal didekode. Validasi integritas dan dimensi dengan batas memori. Jika konversi video gagal atau hasilnya melebihi batas, kode dapat meneruskan video asli yang tidak kompatibel sebagai video inline. Periksa hasil dengan ffprobe, gunakan dokumen yang valid atau laporkan gagal. Uji gambar terpotong, codec tidak kompatibel, timeout dan kegagalan sebagian.
23. **Amankan reset dan beban AI.** Simulasi `.ai reset` saat permintaan aktif menghapus sesi, lalu jawaban lama menulisnya kembali lewat `upsertAiSession`. Gunakan versi sesi per chat dan cegah permintaan lama memulihkan konteks. Batasi antrean per chat yang kini memakai `Infinity` dan jumlah permintaan global. Lakukan penerimaan sebelum mengunduh foto, hindari pembacaan sinkron hingga 12 MiB, dan uji dua chat terpisah.
24. **Kurangi data pribadi pada log operasional.** `router.ts`, `sender.ts` dan `ai-service.ts` meneruskan beberapa JID ke logger. Uji penyamaran PN/LID, pesan galat dan URL sementara di Pino biasa serta pretty. Pertahankan fungsi audit Owner dan jangan ubah kunci identitas di database.
25. **Uji pemrosesan eksternal secara eksplisit.** Pertahankan lokal untuk QR, stiker sederhana, foto ringan dan PDF biasa. Pertahankan iLoveAPI untuk scan bila ukuran penting. Bandingkan [CloudConvert](https://cloudconvert.com/mp4-to-mp4) untuk video besar dan [Groq](https://console.groq.com/docs/speech-to-text) untuk transkripsi opsional dengan input sintetis. Ukur unggah sampai hasil diterima, kualitas, kredit dan pemrosesan lokal yang tersisa. Tanpa persetujuan unggah, tawarkan pilihan atau tunda pekerjaan. Jangan memindahkan file privat otomatis.
26. **Tambahkan `.health quota` khusus Owner.** Tampilkan konsumsi perkiraan per layanan terpisah dari saldo aktual, batas harian proyek, kesalahan 429 dan masa tunggu. Cegah permintaan berbayar ganda dengan reservasi yang aman saat beberapa chat aktif. Jangan simpan isi media.

Uji setiap tahap di Bot 2 dengan data sintetis. Deployment, pemasangan dependensi dan pengujian beban VPS tetap dilakukan oleh pemilik.

## Rencana 15 command untuk Bot 2

Tahap 1–4 sudah diimplementasikan dan diuji lokal dengan profil Bot 2. Kerjakan satu tahap per commit di kode utama. Uji di Bot 2 sebelum mempertimbangkan deploy. Pertahankan semua command lama, termasuk `.ttp`, `.sac`, `.yt` dan `.dl`.

**Target pemakaian JereXD** — 9 command diproses lokal, 4 memakai sumber langsung atau Gemini yang sudah dikonfigurasi, dan 2 perlu pembuktian akses. Jangan panggil JereXD pada jalur yang berhasil secara lokal. Jangan otomatis meneruskan file pribadi ke layanan luar saat alat lokal gagal.

### Tahap 1 — Kompresi, QR dan stiker lokal

| Command | Perilaku |
|---|---|
| `.compress` | Balas gambar atau video. Tampilkan ukuran awal, hasil dan persentase penghematan. Sharp mengoreksi orientasi foto dan menjaga transparansi. FFmpeg mempertahankan rasio, FPS asli dan audio bila ada. Sediakan `.compress 24fps` sebagai opsi video. Jika hasil lebih besar, jangan kirim duplikat. Sediakan opsi dokumen jika ingin menghindari kompresi ulang WhatsApp. |
| `.qr teks` | Buat QR PNG dengan pustaka `qrcode` yang sudah ada. Bisa mengambil teks dari pesan yang dibalas. Batasi ukuran input dan sisakan margin agar mudah dipindai. |
| `.brat teks` | Stiker statis 512×512, huruf hitam, latar putih penuh sampai tepi. Atur ukuran dan pemenggalan baris berdasarkan panjang teks. Render dengan Sharp dan gunakan encoder stiker yang ada. |
| `.bratvid teks` | Render kata demi kata pada latar putih yang sama, tahan sebentar di frame akhir, lalu ulangi. Gunakan WebP animasi lokal. Batasi jumlah frame dan ukuran keluaran. |
| `.scanqr` | Balas gambar QR. Decode piksel lewat Sharp dan pembaca lokal seperti [jsQR](https://github.com/cozmo/jsQR). Tampilkan hasil sebagai teks tanpa membuka URL atau menjalankannya sebagai command. |

Profil awal video mengikuti usulan pengguna, H.264 libx264, CRF 28, preset medium, yuv420p, AAC 128 kbps dan faststart. Jaga dimensi genap tanpa merusak rasio. Uji preset lebih cepat bila antrean berat menghambat bot. Jangan menaikkan FPS sumber rendah. Jika memakai opsi 24 FPS, periksa sinkronisasi durasi audio dan video.

Pengukuran awal pada PC, video sintetis 540×960, 4 detik, 30 FPS dengan audio AAC. Dari 1.325.515 byte, hasil 30 FPS berukuran 406.368 byte (120 frame, 4,000 detik) dan hasil `-r 24` berukuran 395.478 byte (98 frame, 4,083 detik). Keduanya tetap 9:16 dan memiliki audio. Ini satu sampel sebelum dikirim ke WhatsApp. Belum ada tolok ukur VPS.

**Hasil tahap 1 di PC** — Lima command di registri utama. Pemindaian memakai `jsqr` yang sudah disetujui. Worker menangani pemindaian dan pembuatan QR panjang supaya tidak menghambat balasan teks. QR dengan modul 8 piksel lolos uji JPEG 65 pada batas 1.600 byte. Tidak ada pemanggilan JereXD. Input maksimal 35 MB, foto 24 MP dan video 10 menit hingga 4K. Berkas dikirim setelah keluar dari antrean pemrosesan dan dibersihkan setelah konfirmasi atau kegagalan.

Simulasi dua grup dengan profil dan sesi Bot 2 terverifikasi, SQLite di memori, media sintetis dan responder lokal. Satu sampel `.health perf` saat kompresi berlangsung mencatat `.ping` 0,2 ms dan `.bratvid` antre 1,89 detik lalu diproses 128 ms. Puncak heap Node yang tersampel 19 MiB, RSS 167 MiB di luar proses FFmpeg. Video 540×960 4 detik 1.904.986 byte menjadi 457.902 byte pada 30 FPS dan 441.764 byte pada 24 FPS. Keduanya tetap 4 detik dengan audio AAC. Uji terpisah mempertahankan 15 FPS pada video tanpa suara. Angka ini belum mencakup jaringan WhatsApp, tampilan di HP, atau pengujian di VPS.

### Tahap 2 — Dokumen lokal

| Command | Implementasi |
|---|---|
| `.pdf` | Balas satu foto untuk PDF langsung atau pakai `.pdf mulai` dan `.pdf tambah`. Satu gambar per halaman A4, orientasi otomatis, tanpa crop. |
| `.mergepdf` | Tambahkan 2–10 dokumen dengan membalas PDF memakai `.mergepdf` atau `.mergepdf tambah`. Pratinjau urutan dan jumlah halaman sebelum selesai. Halaman disalin tanpa rasterisasi. |
| `.compresspdf` | Optimasi struktur dan stream, lalu kompresi ulang foto yang sesuai bila penghematan awal di bawah 10%. Periksa ulang sintaks, jumlah halaman dan ukuran. Lewati pengiriman jika ukuran tidak berkurang. |

Draf `.pdf` dan `.mergepdf` terpisah per pengirim dan chat. Perintah `status`, `selesai`, `batal` tersedia pada keduanya. Batas 5 menit, 30 MB, 10 file, 100 halaman dan 100 megapiksel total. Maksimal 12 draf aktif dan 120 MB file draf bersama. Lindungi file dari pembersihan sampai konfirmasi kirim, pembatalan atau kedaluwarsa. Draf tidak persisten setelah restart.

Proses Python lokal memakai pikepdf dan Pillow dari `requirements-pdf.txt`, terpisah dari Gold. Batasi CPU 35 detik, waktu 45 detik dan ruang alamat proses 512 MiB. Tolak dokumen rusak, terenkripsi, bertanda tangan, formulir, lampiran dan aksi aktif yang terdeteksi. Draf maupun hasil tidak dikirim ke penyedia eksternal.

Simulasi dua grup Bot 2 menggunakan sesi terverifikasi, SQLite di memori dan responder lokal. Sampel foto tunggal 161 ms, penggabungan 2 PDF 307 ms termasuk antrean dan kompresi 141–208 ms. Teks sintetis 2.088 → 1.126 byte, foto sintetis 865.546 → 291.380 byte. Hasil diperiksa dengan Poppler dan pypdf. Teks serta urutan halaman sesuai, foto potret dan lanskap utuh. Tidak mengukur transfer WhatsApp atau waktu di HP.

### Tahap 3 — Transkripsi dan AI

- `.transcribe [id|en|auto]` mengolah VN, audio dan video di PC dengan FFmpeg dan Whisper Tiny Q5_1 multibahasa via pywhispercpp. Batas 35 MB, 5 menit dan satu pekerjaan berat. Audio hening ditolak. Teks di atas 3.200 karakter dikirim sebagai TXT.
- `.ytsummary` membaca subtitle manual lalu otomatis, satu kali percobaan ulang jika kosong, cache delapan transkrip publik selama lima menit. Gunakan `transcript` untuk hasil tanpa Gemini atau `audio` untuk memilih unduhan audio secara eksplisit.
- `.imgprompt` mengirim gambar JPEG yang diperkecil tanpa EXIF ke Gemini setelah pemberitahuan. Kedua command analisis memakai Gemini 3.5 Flash Lite tanpa sesi, tanpa JereXD. Batas 1.500 token keluaran dan 24.000 karakter masukan ringkasan.
- Pengujian PC dengan profil Bot 2, SQLite sementara, dua grup simulasi dan pengiriman WhatsApp lokal. YouTube publik dan Gemini diakses sungguhan. Model 3.8 Flash sempat 503 dan timeout. Uji Flash Lite menghasilkan prompt dalam 2,08 detik dan ringkasan dalam 8,50 detik, termasuk pengambilan subtitle. Uji audio YouTube pendek menghasilkan transkrip. Whisper mencapai 172,7 MiB RSS pada sampel sintetis Indonesia pendek, dengan beberapa kata keliru. Belum diuji di HP atau VPS. Akses VPS hanya untuk membaca spesifikasi.

### Tahap 4 — Tautan publik dan paket stiker

- `.ttsticker` mengambil stiker dari kolom komentar publik TikTok. Masukkan URL video, lalu pilih maksimal lima indeks per pesan. Satu video uji menghasilkan empat stiker, dua berhasil disiapkan sekaligus sebagai WebP 512×512 tanpa JereXD, termasuk satu animasi.
- `.telesticker` memakai Telegram Bot API dengan token opsional. Pada uji akhir token tersedia di PC. API resmi berhasil membaca 50 item dan menyiapkan satu WebP 512×512 tanpa JereXD. WebM diuji dengan berkas sintetis. `.telesticker api` berhasil membaca 50 item dan mengambil satu stiker dari paket publik melalui JereXD. TGS belum didukung.
- `.mediafire` mengambil satu dokumen publik langsung. File TXT uji 12 byte terunduh dalam 2,27 detik.
- `.terabox` memeriksa metadata satu berkas publik. Sampel tidak memberikan tautan langsung. `.terabox api` mengizinkan cadangan JereXD setelah verifikasi metadata. Hasil uji 4.640.645 byte dalam 12,62 detik, cocok dengan ukuran sumber. Perubahan domain pihak ketiga dapat menghentikan jalur ini.
- Uji memakai profil dan sesi Bot 2, dua grup simulasi, SQLite sementara dan pengiriman tiruan. Semua unduhan publik di atas diuji dari PC, tanpa cookie. Pemilihan stiker dibatasi per pengguna, chat dan command selama lima menit. File sementara dilindungi, antrean memakai pembatas bersama, dan statistik hanya bertambah setelah konfirmasi lengkap.

### Cadangan PDF iLoveAPI

- Pertahankan pemrosesan lokal sebagai bawaan. Aktifkan unggahan hanya lewat `.compresspdf api`, `.pdf api`, `.pdf selesai api` dan `.mergepdf selesai api`. Gunakan Public Key dari `.env`. Validasi semua masukan sebelum unggah dan jumlah halaman hasil sebelum kirim. Pertahankan draf jika gagal, tanpa mengulang permintaan berbayar otomatis.
- Pengujian memakai profil Bot 2, SQLite di memori, responder WhatsApp simulasi, dokumen sintetis dan iLoveAPI asli. Empat kompresi, satu konversi foto dan satu penggabungan menghabiskan perkiraan 55 kredit. Hasil konversi 1 halaman dan penggabungan 6 halaman. Jumlah halaman serta teks yang diekstrak dari sampel kompresi tetap sama setelah normalisasi spasi.
- Perbaiki kompresi lokal JPEG berlapis ASCII85 atau Flate. Hasil pindai lokal mempertahankan 1488×2105 piksel, sedangkan iLoveAPI menurunkannya menjadi 1240×1754. Pilih lokal untuk kecepatan dan privasi, gunakan API bila ukuran hasil pindai lebih penting.

| Sampel sintetis | Awal (byte) | Lokal (byte / ms) | iLoveAPI (byte / ms) |
|---|---:|---:|---:|
| Teks 5 halaman | 31.441 | 5.469 / 139 | 6.259 / 7.967 |
| Pindai | 1.727.128 | 478.423 / 241 | 181.470 / 10.707 |
| Campuran | 2.160.976 | 479.647 / 245 | 182.967 / 5.290 |
| Warna | 1.420.007 | 593.686 / 195 | 388.701 / 5.901 |

### Kriteria lulus setiap tahap

- Satu file per command, registrasi di `src/index.ts`, dokumentasi menu dan izin mengikuti whitelist. Jangan mengaktifkan command yang belum siap. Minta persetujuan sebelum menambah dependensi npm. Periksa ketersediaan alat di PC dan VPS secara terpisah.
- Gunakan antrean ringan dan berat bergiliran antar-chat. Dukung `.antrean` dan `.batal` untuk pekerjaan menunggu. Lindungi berkas aktif dari `.health clean all`, bersihkan temp di `finally` dan catat keberhasilan hanya setelah pengiriman sukses.
- Validasi masukan dengan Zod dan URL publik dengan `url-guard.ts` pada tiap redirect, termasuk URL dari provider. Batasi ukuran selama streaming serta durasi dan memori proses. Validasi isi sesuai jenis berkas, tolak respons HTML palsu. Jangan log token, isi pribadi atau URL bertanda tangan.
- Di Bot 2, uji dua chat bersamaan dan `.ping` selama kompresi. Bandingkan `.health perf`, waktu antre, penggunaan RAM dan jumlah request JereXD. Uji QR bolak-balik, gambar transparan, video 9:16 dan tanpa audio, latar putih stiker, draf lintas grup, dokumen rusak, timeout, kuota dan pembatalan. Jalankan typecheck, seluruh tes, build, pemeriksaan rahasia dan status Git sebelum commit.

## ✅ Selesai Dieksekusi

### Menu lokal Bot 2 di terminal
- `pnpm dev` menampilkan pilihan mode biasa atau Private bila terminal interaktif dan launcher lokal tersedia. Pilihan dipertahankan selama proses watch. Tanpa launcher atau terminal interaktif, jalur normal tetap dipakai. Kode pribadi dan hasil unduh tetap diabaikan Git.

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
- `.s` / `.sticker`: foto, GIF, atau video pendek (maks. `8 detik`) → stiker WebP 512×512 (`<= 100 KB` statis / `<= 500 KB` animasi) dengan default **Utuh Tanpa Crop (`full` + padding transparan)**, mendukung mode opsional `.s crop` (1:1 tengah), `.s atas`, dan `.s bawah`, serta injeksi metadata RIFF EXIF.
- `.toimg` (alias `.topng`, `.togif`, `.tovid`, `.tomp3`):
  - Stiker statis → Gambar **PNG**.
  - Stiker animasi tanpa suara → **GIF WhatsApp** (`gifPlayback: true`, full `ANMF` RGBA delta canvas compositor).
  - Stiker bersuara (*Sound Sticker*) → **Video MP4 bersuara** yang tampil langsung di chat dan bisa dibalas dengan `.sac`. Gunakan `.toimg webm` untuk dokumen WebM berkanal alfa atau `.toimg mp3` / `.tomp3` untuk audio.
- `.ssound` & `.ssoundc`: membuat **WhatsApp Beta Sound Sticker** berdurasi maksimal **`10 detik`** (`MAX_SOUND_DURATION_SEC = 10`, `audioSeconds <= 10`, ukuran Animated WebP terjamin `< 500.000` byte bahkan untuk video HD penuh noise/partikel) lengkap dengan header Big-Endian TIFF EXIF `0x5741` `"sound-sha256"`:
  - `.ssound` (alias `.stikersound`, `.sa`, `.stickersound`): default **tanpa crop (`full`)** menjaga proporsi asli media dengan padding transparan.
  - `.ssoundc` (alias `.stikersoundc`, `.sac`, `.stickersoundc`): default **Auto Crop 1:1 Tengah (`center`)**.
  - **Urutan 2-Langkah Bebas Bolak-Balik:** Stiker / Gambar / GIF / Video tanpa suara bisa dikirim/di-reply lebih dulu lalu Audio/VN (maupun Audio/VN dulu lalu Visual); untuk mengganti suara pada video yang sudah bersuara dapat memakai `.ssound simpan`.
  - **Presisi Sinkronisasi Audio-Visual (`0 ms` Loop Drift + Pre-Lead `85 ms`):** Mengunci durasi klip ke irisan bersama `min(videoDuration, audioDuration, 10s)`, menyelaraskan total milidetik frame `ANMF` WebP persis dengan durasi Ogg Opus (`syncAnimatedLoopDurationMs`), menggunakan tangga profil *Motion-First* (`12–15 FPS` tanpa pernah memotong durasi video di bawah durasi audio), serta mengaktifkan `libopus -application lowdelay` (`2.5 ms` lookahead) + pre-lead `85 ms` untuk mengompensasi latensi cold-start `AudioTrack` WhatsApp Android.

### 8. Pembuka & Pengunduh Media View-Once / 1x Lihat (`src/services/media/view-once.ts`, `src/commands/media/rvo.ts`, `src/core/connection.ts`)
- Login memakai **QR Code (`WA_AUTH_METHOD=qr`)** + profil stabil anti-ban **`WA_BROWSER_PROFILE=web` (`Browsers.ubuntu("Chrome")`)** secara default dengan auto-reset `creds.json` setengah jadi (`registered=false`), dilengkapi percobaan pemulihan on-demand PDO (`requestPlaceholderResend`) serta tangkapan cache di jalur `notify`, `append`, `messages.update`, dan `messaging-history.set`.
- Mendukung 3 variasi protobuf View-Once Baileys v7 (`viewOnceMessage` / `viewOnceMessageV2` / `viewOnceMessageV2Extension`, wrapper grup `groupMentionedMessage` / `ephemeralMessage`, flag langsung `viewOnce: true`, serta pemulihan `mediaKey` & `directPath` otomatis dari `ViewOnceCache` RAM `LRUCache` TTL 60 menit).
- Command `.rvo` (alias `.vo`, `.viewonce`, `.buka`) untuk kirim di ruang chat, serta `.rvo dm` untuk mengirim diam-diam ke chat pribadi (DM) lengkap dengan pencatatan AAA Audit Log (`VIEW_ONCE`).

### 6. AI Assistant & Vision Terbaru + Optimasi IPv4 Keep-Alive (`src/services/ai/` & `src/commands/ai/`)
- Menggunakan `@google/genai` (`^3.5.0`) **Interactions API (`v1`)** dengan custom **IPv4 Keep-Alive HTTP Fetch** (`ipv4-fetch.ts`) + `dns.setDefaultResultOrder("ipv4first")` agar bebas dari delay IPv6 blackhole di Linux.
- `.ai` / `.tanya`: percakapan berlanjut (*stateful*), Vision gambar/stiker, konteks reply, serta `.ai reset`.
- `.aimodel`: mendukung `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-flash-latest`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemma-4-31b-it`, `gemma-4-26b-a4b-it`, pengaturan `.aimodel think <level>`, serta preset kilat `.aimodel fast` (`gemini-3.5-flash-lite` + `minimal`).

### 7. Shortcut Tambah Whitelist Cepat `.add` — User & Grup (Slice 2) (`src/commands/owner/add.ts`, `src/commands/owner/whitelist.ts`, `src/services/db/store.ts`, `src/core/intake.ts`, `src/core/connection.ts`)
- **User Whitelist:** `.add <nomor_target> [catatan]` khusus Owner (otomatis normalisasi `08xx` → `628xx`, `+62 812-...`, maupun reply pesan user) lengkap dengan resolusi LID otomatis.
- **Grup Whitelist (`whitelisted_groups`):**
  - `.add <nama grup> [| catatan]` mencari grup yang diikuti bot (`groupFetchAllParticipating` ber-cache 60 detik, prioritas *exact match* lalu *unique partial match*, serta daftar kandidat otomatis jika ada nama grup mirip/ambigu).
  - `.add` tanpa argumen yang diketik Owner langsung di dalam grup (termasuk bootstrap di grup yang belum di-whitelist) langsung mendaftarkan JID & nama grup tersebut.
  - `.add <jid@g.us> [catatan]`, `.wl list` (menampilkan User + Grup), `.wl del <nomor | nama grup | jid@g.us>`, serta tampilan ringkasan grup aktif pada `.info` dan `.health`.
  - Grup asing di luar `whitelisted_groups` tetap **diabaikan 100% secara senyap** di `IntakeFilter` demi keamanan anti-ban.

### 9. Moderasi & Utilitas Grup Whitelist Seimbang — Slice 3 (`src/commands/group/`, `src/core/hooks/passive-group-hooks.ts`, `src/core/connection.ts`, `src/core/router.ts`)
- Pengaturan moderasi per grup tersimpan persisten di kolom `whitelisted_groups.settings_json` SQLite (`antilink`, `welcome`, `goodbye`, `muted`, `welcomeText`, `goodbyeText`) lengkap dengan migrasi otomatis database lama.
- Passive hooks di Grup Whitelist: **Anti-Link WA** (menghapus `chat.whatsapp.com/...` & `whatsapp.com/channel/...` dari non-admin) serta sapaan otomatis **Welcome** (`add`) & **Goodbye** (`remove`) pada event `group-participants.update` (dibatasi maks. 5 mention sekaligus anti-spam).
- 15 command grup seimbang (`1 Command = 1 File`): `.groupinfo`, `.antilink`, `.welcome`, `.goodbye` (alias `.left`, `.bye`), `.mute`, `.group`, `.hidetag`, `.tagall`, `.addmember` (alias `.undang`, `.invite`, `.addm` — otomatis fallback tautan undangan jika privasi target `403`), `.kick`, `.linkgrup`, `.revokelink`, `.promote`, `.demote`, dan `.del`.

### 10. Klasifikasi 3 Jenis Media Instagram (`.ig`) & Perluasan 11-Platform Downloader + AI Media Tools via Dual-Key JereXD (`src/services/downloader/`, `src/commands/downloader/`, `src/commands/media/`)
- Membedakan **Gambar Biasa** (`image`), **Gambar + Musik IG** (`image_with_audio`, otomatis menggabungkan gambar + trek `music_metadata` menggunakan `ffmpeg` menjadi MP4 H.264 + AAC bersuara), dan **Video/Reels Bersuara** (`video_with_audio`).
- Mendukung **Multi-Account JereXD API Pool** (`JEREXD_API_KEYS` maupun variabel bernomor `jere_xd1`, `jere_xd2`, dst.) dengan rotasi *round-robin* (`120 req/m` gabungan 2 akun) dan *automatic cooldown failover* (`429`/`401`/`403`).
- Diperluas dari 5 menjadi **11 platform downloader** (`.dl` auto-detect + command individual): TikTok (`.tt`), Instagram (`.ig`), YouTube (`.yt`, `.yta`), Cari Lagu Instan (`.play`), Twitter/X (`.x`), Reddit (`.reddit`), Facebook (`.fb`), Threads (`.threads`), Pinterest (`.pin`), CapCut (`.capcut`), Spotify (`.spotify`), dan SoundCloud (`.soundcloud`).
- **AI Media Tools JereXD:** `.hd` / `.remini` (`2x` & `4x` Ultra HD photo/sticker enhancer) dan `.removebg` / `.nobg` (penghapus background menjadi PNG transparan atau `.removebg s` langsung menjadi Stiker WA transparan).
- **Universal WhatsApp Media Integrity & Codec Normalizer (`src/services/downloader/media-normalizer.ts`):**
  - Menyaring segmen DASH tunggal `VP9`/`AV1` bisu Meta (`isMetaDashOnlyTrackUrl` pada IG, FB, Threads) dan mengutamakan stream `xpv_progressive` `H.264 + AAC` utuh bersuara.
  - Memeriksa setiap file unduhan lintas ke-11 platform memakai `ffprobe`: menolak halaman error HTML/JSON yang menyamar sebagai media, mengonversi gambar statis `.webp` CDN menjadi `.jpg`, serta menranskode otomatis video `VP9`, `AV1`, `HEVC/ByteVC1` (TikTok HD), atau 10-bit menjadi `H.264 (avc1, yuv420p) + AAC LC + faststart` agar 100% dapat diputar di WhatsApp Android/iOS/Web/Desktop.

### 11. Utilitas Produktivitas & Pengingat Persisten — Slice 4 (`src/services/scheduler/scheduler-service.ts`, `src/commands/tools/`)
- **`.remind` / `.ingatkan` / `.alarm`**: Pengingat waktu otomatis berbasis SQLite (`reminders` table, zona waktu WIB `Asia/Jakarta`, durasi relatif `15m`/`1h30m`, jam `07:30`, tanggal `YYYY-MM-DD HH:mm`, maks. 10 pengingat aktif per user, penanda `_(terlambat)_` `< 15m` dan `missed` `>= 15m`, serta housekeeping berkala setiap 1 jam).
- **`.calc` / `.hitung`**: Kalkulator ilmiah *recursive-descent* murni TypeScript (0 `eval`, 0 `new Function`) mendukung `+ - * / % ^`, persentase `15%`, tanda kurung, `sqrt`, `abs`, `round`, `floor`, `ceil`, `sin`, `cos`, `tan`, `log`, `ln`, `min`, `max`, `pi`, `e`.
- **`.tr` / `.translate`**: Penerjemah multibahasa *stateless* instan via Gemini (mendukung kode bahasa maupun reply pesan langsung).

### 12. Hardening SQLite Auth & Kit Deployment Server HP Rooted ARM64 — Slice 5 (`src/core/auth/sqlite-auth-provider.ts`, `scripts/`, `deploy/`, `docs/ARM64-DEPLOY.md`)
- **`SqliteAuthProvider` (`AUTH_STORAGE=file|sqlite`)**: Menyimpan `creds` dan seluruh `signal_keys` Baileys v7 secara atomik (`BEGIN IMMEDIATE ... COMMIT`) di database terpisah `./data/auth.db` memakai `node:sqlite` WAL (0 dependensi C++ native, ramah memori flash UFS/eMMC HP).
- **Migrasi 1:1 Aman (`pnpm auth:migrate`)**: Memigrasikan dan memverifikasi seluruh sesi `./data/auth/` ke `./data/auth.db` tanpa perlu scan QR ulang dan tanpa menghapus folder lama secara otomatis.
- **Deployment & 1-Command Git Sync**: `deploy/systemd/wa-bot.service`, supervisor POSIX ringan `deploy/chroot/run-wabot.sh` (`~2 MB` RAM untuk chroot tanpa `systemd`), skrip tarik update `./scripts/update-bot.sh`, serta dokumentasi `docs/ARM64-DEPLOY.md`.

### 13. Keandalan pengingat dan pemrosesan media
- Scheduler menetapkan status `done` setelah Sender mengembalikan ID pesan. Pengingat tanpa ID tetap menunggu percobaan berikutnya dalam batas keterlambatan 15 menit.
- Unduhan platform dan `.play` memakai slot `DOWNLOAD_CONCURRENCY` hingga normalisasi media selesai.
- Tes crop 9:16 membuat video dan audio sintetis dengan FFmpeg di direktori sementara.

### 14. Rotasi log chroot dan latensi command
- Supervisor mengalirkan stdout dan stderr ke log aktif, merotasinya pada 5 MiB, menyimpan satu arsip, dan mencatat kode keluar proses sebelum restart.
- Sender langsung mengirim setelah mendapat slot antrean, termasuk untuk teks, mention, media dan stiker suara. Batas laju antrean tetap berlaku.
- `.ping` mengukur waktu dari event pesan masuk hingga handler menyiapkan balasan dengan jam monotonik. Durasi eksekusi per command tersedia pada `durationMs` di log.

### 15. Konversi balik Sound Sticker
- Pulihkan audio dari metadata pesan asli yang masih di cache saat kutipan tidak lengkap. Jika hash audio tersedia di EXIF tetapi audio tidak bisa ditemukan, tampilkan galat yang bisa ditindaklanjuti.
- Pertahankan kanvas, transparansi, dan audio melalui dokumen WebM yang dapat dibalas dengan `.sac` atau `.ssound`.

### 16. Video inline dan izin kirim pesan grup
- `.toimg` mengirim Sound Sticker sebagai video MP4 bersuara. `.toimg webm` menyediakan ekspor dokumen dengan transparansi.
- `.group admin` dan `.group semua` memakai aksi yang sama dengan `.group close` dan `.group open`.

### 17. Kelancaran animasi Sound Sticker
- Untuk sumber video, `.sac` dan `.ssound` mencoba hingga 24 FPS sesuai frame rate sumber. Profil kompresi menurunkan detail gambar sebelum beralih ke FPS lebih rendah.
- Ekspor `.toimg` mengikuti durasi frame animasi hingga 24 FPS agar konversi ulang tidak turun ke 15 FPS secara otomatis.

### 18. Border GIF dari stiker animasi tanpa suara
- Ekspor GIF WhatsApp memangkas margin transparan di luar area visual seluruh animasi sebelum konversi ke MP4. Tepi buram dan area yang terisi pada frame lain tetap diperhitungkan.

### 19. Ekspor stiker panjang, heartbeat, dan backup parsial
- Ekspor `.toimg` mendekode secara bertahap, membatasi ukuran batch, dan membaca satu frame RGBA per giliran.
- Heartbeat membaca status di direktori database. File yang tetap hilang setelah toleransi startup menghasilkan ping gagal.
- Kode backup `2` berarti snapshot lokal berhasil dan backup Drive gagal. Maintenance tetap lanjut pada kondisi ini dan berhenti jika snapshot lokal gagal.

### 20. Status antrean media
- `.sac`, `.toimg`, dan `.dl` memberi tahu jumlah pekerjaan yang sedang berjalan dan menunggu di depan permintaan baru, ketika permintaan harus menunggu.
- Antrean pemrosesan stiker dan unduhan masing-masing menerima maksimal lima pekerjaan menunggu. Permintaan di luar kapasitas ditolak tanpa menambah pekerjaan.

### 21. Log penautan WhatsApp
- Tampilkan kode pairing hanya di terminal interaktif selama penautan. Log aplikasi dan audit koneksi menyimpan nomor yang sudah disamarkan.

### 22. Verifikasi arsip backup
- `node scripts/verify-backup.mjs <arsip>` memeriksa integritas gzip dan SQLite, lalu merangkum whitelist, pengaturan grup, dan pengingat dari salinan sementara yang dibuka dalam mode baca saja.
- Backup otomatis menjalankan verifikasi sebelum publikasi lokal, rotasi, dan unggah Drive. Jika verifikasi gagal, arsip lama tetap tersedia dan maintenance berhenti.

### 23. Fallback audio foto Instagram dan urutan provider
- `.ig` menyimpan foto yang berhasil diunduh dan lanjut mencari audio lewat endpoint atau provider cadangan. Satu foto dengan audio menghasilkan MP4 bersuara.
- Cookie Instagram, TikTok, YouTube, dan Reddit hanya dicoba setelah jalur publik dan provider yang tersedia. README mencatat urutan tiap command downloader.

### 24. Urutan provider CapCut dan Facebook
- `yt-dlp` menjadi pilihan pertama setelah menghasilkan video valid pada 3 dari 3 sampel CapCut dan 2 dari 3 sampel Facebook. JereXD gagal di semua sampel kedua platform dan tetap tersedia sebagai cadangan.
- Fallback `yt-dlp` memakai opsi CLI yang didukung. Transfer HTTP yang terputus atau melewati batas ukuran membersihkan file parsial dan mengembalikan error ke pemanggil.

### 25. Latensi TikTok dan pengamanan downloader
- Batasi lookup dan transfer TikTok, coba versi standar jika HD gagal, dan utamakan format H.264 yang sesuai untuk menghindari konversi video panjang.
- Jika FxTwitter tidak memberi media, teruskan ke VxTwitter. Batasi ukuran JSON provider dan format yang boleh diproses FFmpeg secara lokal. Hentikan redirect API berkredensial dan hapus header sensitif saat redirect media berganti origin.
- Perbarui Zod agar mencakup patch CVE-2023-54404 untuk konsumsi memori saat validasi koleksi.

### 26. Prioritas H.264 untuk video TikTok panjang
- Gunakan durasi dari lookup TikWM untuk mencoba versi H.264 publik sebelum transfer HD pada video berdurasi minimal 2 menit. Jika alternatif tidak tersedia atau gagal validasi, lanjutkan ke provider semula tanpa mengulangi percobaan format H.264.

---

## 📋 Rencana Tahap Berikutnya (Menunggu Konfirmasi Eksekusi)

_Seluruh rencana Slice 1 hingga Slice 5 beserta perluasan 11-Platform Downloader & AI Media Tools JereXD telah selesai 100% dieksekusi._

### Prioritas berikutnya untuk Bot 2 di laptop

Prioritas 1 sampai 6 sudah diterapkan serta diuji lokal. Gold hanya dijalankan manual saat dibutuhkan. Tidak ada deploy, perubahan Bot 1, atau eksekusi Bot 3.

1. **Pisahkan draf dan pilihan per percakapan.** Penyimpanan di `soundsticker.ts` dan `yt.ts` kini memakai pasangan chat dan pengirim dengan identitas PN/LID yang konsisten. Pertahankan penggunaan bersama draf oleh `.ssound` dan `.sac` di chat yang sama. Uji satu orang di DM dan dua grup, serta dua orang dalam satu grup. Memilih, membatalkan, kedaluwarsa, dan memulihkan draf saat antrean penuh hanya boleh memengaruhi konteks asal.
2. **Lindungi berkas aktif dari pembersihan.** `.health clean all` memakai batas usia nol dan penyapu kini mengecualikan draf aktif serta berkas unduhan, konversi, dan unggahan yang masih diperlukan. Uji di direktori sementara dengan pekerjaan aktif dan berkas terlantar. Pastikan berkas aktif tetap terbaca sampai selesai, lalu dibersihkan saat sukses, gagal, atau kedaluwarsa.
3. **Ukur sumber keterlambatan per perintah.** Gunakan `.health perf` khusus Owner dengan jumlah sampel, median, P95 dan kegagalan per perintah. Bedakan waktu antre, akses provider, transfer, konversi dan pengiriman bila tersedia. Gunakan agregat terbatas tanpa isi pesan, nomor atau URL. Bandingkan minimal 30 percobaan per skenario untuk `.ping`, `.s` foto, `.sac`, `.toimg` dan `.dl`, sendiri dan bersamaan dari dua grup. Pisahkan waktu internal dari waktu tampil di HP.
4. **Optimalkan tahap terlama berdasarkan pengukuran.** Jika provider mendominasi waktu `.dl`, lewati sementara provider yang berulang kali timeout atau terkena pembatasan, hormati Retry-After dan uji kembali setelah jeda. Pertahankan urutan cadangan, cookies terakhir, pemeriksaan URL dan validasi media. Pakai kumpulan tautan yang sama sebelum dan sesudah. Terima perubahan jika P95 membaik tanpa menurunkan keberhasilan, kualitas hasil, atau kecepatan balasan teks.
5. **Kelola antrean per pengguna dan chat.** `.antrean` menampilkan ID, perintah dan status pekerjaan media, downloader serta AI milik pengirim di chat aktif. `.batal <id>` melepas pekerjaan yang masih menunggu dan langsung mengembalikan kapasitas. Pekerjaan berjalan tetap diselesaikan. Uji dua grup dan DM, lintas pengguna termasuk Owner, pembatalan ganda, pergantian giliran, pembersihan berkas dan pembatalan sebelum API AI dipanggil. Draf dan pilihan kualitas tetap memakai perintah masing-masing.
   - **YouTube di VPS.** Saat metadata `yt-dlp` gagal sementara dan ada kunci JereXD, `.yt <link>` menawarkan target yang belum terverifikasi. Log analisis membedakan jeda jalur dari timeout tanpa mencatat URL atau kunci. Pada Bot 2, tautan uji menghasilkan H.264 + AAC 1080p melalui jalur normal. Dengan dua jalur lokal dijeda secara sintetis, API mengembalikan 360p bersuara. Pengirim WhatsApp simulasi menerima video setelah konfirmasi `.yt 1`. Penyebab kegagalan spesifik di VPS belum diverifikasi.
6. **Periksa Gold sebelum mulai.** Menu 6 memeriksa socket privat, koneksi, tujuan Info AI di Muhayara Corp, profil lokal Threads serta kunci pemantau, lalu menampilkan pratinjau lokal. Menu 1–3 otomatis memeriksa sumber yang dipilih. Threads memastikan login saat pemantau dimulai. Setelah laptop bangun, pemantau memeriksa ulang koneksi dan grup sebelum putaran berikutnya. Tanpa autostart.
   - Uji menu 6 dengan sesi Bot 2 dan database sementara berhasil memverifikasi grup asli. Jalur kirim dinonaktifkan dan tidak ada panggilan kirim. Uji offline menolak startup. Simulasi memeriksa pemulihan setelah tidur, peluncuran ganda, Ctrl+C, pelepasan kunci dan pratinjau tanpa pengiriman.

Kerjakan satu tahap per commit setelah dipilih. Gunakan fixture sintetis dan database sementara untuk regresi. Jalankan tes terkait, typecheck, seluruh Vitest, build, dan cek status Git sebelum setiap commit kode. CI, `.trim`, pengingat berulang, dan pencarian audio foto Instagram tetap di luar rencana.

### Rencana berikutnya setelah prioritas 1–6

Tinjauan statis atas commit `721d63f`. Prioritas 7–10 sudah diterapkan serta diuji lokal. Prioritas 11–12 masih usulan. Uji satu perubahan per commit di Bot 2 dengan SQLite sementara dan pengirim simulasi. Tidak ada deploy otomatis.

7. **Periksa ulang izin pengingat sebelum mengirim.** Penghapusan grup dari whitelist sekaligus membatalkan pengingat tertunda dalam transaksi yang sama. Menambahkan grup kembali tidak mengaktifkan pengingat lama. Scheduler memeriksa izin tujuan dan status pending ketika membaca batch serta saat mendapat giliran di Sender. Pembatalan tidak bisa menimpa pesan yang sudah diserahkan kepada WhatsApp. Simulasi Bot 2 saat antrean tertahan menghasilkan nol kiriman ke grup yang dicabut dan masing-masing satu ke grup aktif serta DM.
8. **Selaraskan hasil kirim, statistik dan audit.** Statistik baru menghitung satu unduhan setelah semua berkasnya mendapat ACK server WhatsApp yang sesuai ID. Batas tunggu ACK 10 detik setelah unggah, tanpa menahan slot unggahan. Album parsial, koneksi terputus, ACK negatif, ID salah atau konfirmasi yang hilang tidak menambah hitungan. Data historis tetap. Simulasi Bot 2 dengan SQLite sementara dan pengirim simulasi menunjukkan `.mystats` tetap nol setelah satu media ditolak dan naik menjadi satu saat kedua berkas dikonfirmasi. ACK server tidak membuktikan penerimaan di HP. Typecheck, 146 tes Vitest dan build lulus.
9. **Kurangi waktu tunggu reaksi awal.** Reaksi awal berjalan bersamaan dengan pekerjaan utama. Balasan teks yang diajukan pada giliran yang sama bisa mengambil slot kosong lebih dulu. Reaksi per chat tetap berurutan, tanpa mengubah batas kirim. Detail `.health perf ai` dan perintah lain mencatat respons teks atau media pertama dari waktu pesan masuk ke bot. Reaksi serta pemberitahuan antrean dikecualikan. Untuk media downloader, waktu mencakup konfirmasi server. Total tetap mengukur durasi handler dan dapat mencakup reaksi penutup.
   - Perbandingan lokal Bot 2 terhadap `443a6f1` menggunakan router, Sender dan antrean asli dengan SQLite sementara. Jam virtual, provider 400 ms, reaksi 150 ms, teks 60 ms, pengambilan media 50 ms, kirim media 120 ms dan ACK simulasi. Masing-masing skenario menguji 30 putaran dengan delapan perintah, sendiri dan bersamaan di dua grup dengan urutan dirotasi. Semua 480 permintaan per versi mendapat respons. Tidak ada pesan nyata. Angka ini tidak mengukur jaringan VPS atau waktu tampil di HP.
   - Saat sendiri, median dan P95 total pada `.health perf` turun 150 ms untuk tujuh perintah. Ping tetap 60 ms. Untuk dua grup, tabel berikut membandingkan median / P95 dalam ms. Waktu respons pertama diukur pada pengirim simulasi untuk kedua versi karena versi awal belum punya metrik itu. Hasil sesudah perubahan cocok dengan detail `.health perf <perintah>`. Total diambil dari `.health perf`. Beberapa median total naik karena reaksi akhir harus menunggu antrean teks.

| Perintah | Respons awal sebelum | Respons awal sesudah | Total sebelum | Total sesudah |
|---|---:|---:|---:|---:|
| `.ai` | 2060 / 4060 | 1060 / 1180 | 4450 / 5300 | 4450 / 5150 |
| `.tr` | 2060 / 3060 | 1120 / 1120 | 2060 / 3060 | 1120 / 1120 |
| `.yt` menu | 3060 / 4060 | 1180 / 1180 | 4450 / 5300 | 5150 / 5150 |
| `.play` | 1790 / 2790 | 520 / 640 | 3270 / 4210 | 3300 / 3300 |
| `.spotify` pencarian | 2670 / 3880 | 640 / 640 | 4450 / 5300 | 4300 / 4300 |
| `.hd` | 2380 / 4230 | 2020 / 2140 | 3450 / 4450 | 4150 / 4150 |
| `.removebg` | 2290 / 4350 | 2140 / 2140 | 5150 / 5300 | 5300 / 5300 |
| `.ping` | 210 / 210 | 60 / 60 | 210 / 210 | 60 / 60 |

10. **Batasi pencarian metadata YouTube.** Antrean metadata terpisah memakai maksimal dua proses mengikuti `DOWNLOAD_CONCURRENCY` dan lima slot tunggu. ID video yang sama berbagi pencarian selama proses aktif atau mengantre, dengan batas 64 pemohon. Hasil dan kegagalan dilepas setelah selesai. Jeda provider tetap berlaku. Setiap pemohon mempunyai ID antrean dan pilihan sendiri di chat asal. Pembatalan terakhir membebaskan slot tunggu.
   - Uji lokal Bot 2 memakai dua grup simulasi, lima pengirim, satu video publik, dua format URL, tanpa cookies dan SQLite di memori. Sepuluh perintah bersamaan menghasilkan sepuluh menu melalui satu proses yt-dlp asli. Median / P95 `.health perf yt` 3,43 / 3,46 detik tanpa kegagalan. Unduhan simulasi menerima 360p dan 1080p dari pengirim yang sama di dua grup. Satu pengguna lain membatalkan menunya. Tujuh menu tersisa setelah kedua pemilihan. Pengujian sintetis mencakup kapasitas penuh, pembatalan bersama, timeout dan percobaan baru.
11. **`.health provider` khusus Owner.** Laporan pasif per platform dan jalur menghitung P50/P95, percobaan, kegagalan per penyebab, pemakaian cadangan, jeda jalur dan akun JereXD. Sampel dibatasi 100 per jalur di RAM sejak restart. API dihitung sampai JSON selesai dibaca, yt-dlp termasuk transfer. Antrean, normalisasi dan pengiriman WhatsApp tidak dihitung. Hanya label tetap, angka dan kategori kegagalan yang disimpan.
   - Simulasi Bot 2 dengan SQLite di memori dan WhatsApp tiruan. Dua akun sintetis menghasilkan 429 dan timeout, satu fallback, jeda akun 90 detik dan jalur 30 detik. Permintaan saat jeda dan pembacaan laporan tidak menambah panggilan API. Setelah waktu dimajukan, permintaan kembali dijalankan. Pengguna whitelist non-Owner tidak mendapat laporan.
12. **`.mediainfo` untuk bahan edit.** Balas video, audio, voice note atau dokumen video/audio hingga 35 MB. ffprobe lokal membaca codec, resolusi dan rasio tampilan setelah rotasi, FPS, durasi, ukuran, bitrate total dan per trek serta detail audio. Pemeriksaan memakai antrean ringan dengan dukungan `.antrean` dan `.batal`. Jalur file dan tag pribadi tidak ditampilkan.
   - Simulasi Bot 2 memakai router, Sender, SQLite di memori, socket tiruan dan FFmpeg/ffprobe asli. Video 360 × 640 pada 29,97 FPS terbaca 9:16. Salinan bisu berotasi 90° terbaca 640 × 360 dan 16:9. Voice note Opus dan file rusak ditangani. Folder sementara kosong setelah setiap perintah. Tes terpisah mencakup pembatalan, antrean penuh, batas ukuran dan sampul album.
13. **Konfirmasi pengingat.** Sender memeriksa izin saat mendapat giliran, lalu mengubah status dari `pending` menjadi `unconfirmed` sesaat sebelum pengiriman. Hanya ACK positif dengan ID yang cocok menghasilkan `done`. Socket yang sudah offline tidak mengambil pengingat. Penolakan eksplisit mengembalikan status ke `pending` selama akses masih berlaku. Putus koneksi setelah pengiriman dimulai, error ambigu atau timeout 10 detik tidak memicu pengiriman ulang, termasuk setelah restart. Verifikasi backup mengenali dan menghitung status baru tanpa migrasi tabel.
14. **Durasi pengingat.** Parser mengenali satuan panjang lebih dulu, termasuk `15menit`, `2jam`, `30detik`, `10min`, `30sec` dan gabungan `1jam30menit`.
15. **Tanggal kalender WIB.** Tolak tanggal yang bergeser ke bulan berikutnya, termasuk 29 Februari pada tahun biasa. Tahun kabisat tetap didukung.
16. **Validasi video stiker suara.** Pemeriksaan ffprobe melalui antrean ringan berlaku juga pada GIF dan mode draf. File tidak terbaca dibersihkan. Hanya video valid yang boleh disimpan. Hasil pemeriksaan dipakai kembali untuk video bersuara langsung.
17. **Detail stiker video.** Teruskan resolusi dan FPS pada jalur langsung dan draf video. Detail awal mengikuti argumen pengguna dengan batas 512 piksel, kemudian dapat dikurangi agar ukuran berkas sesuai batas. Kanvas tetap 512 × 512.
18. **Regresi dan simulasi Bot 2.** Router serta Sender asli, SQLite di memori, socket tiruan dan FFmpeg asli. Enam format durasi diterima dan dua tanggal tidak valid ditolak. Uji ACK mencakup koneksi putus, penolakan dan konfirmasi. Video rusak ditolak. Video sintetis satu detik dengan `.sac 64p 15fps` menghasilkan 15 frame pada kedua jalur dan folder temp kembali kosong. Tes terpisah membuka ulang database sementara untuk memeriksa status setelah restart.

---

## ⏸️ Ditunda Sesuai Arahan User (Deferred)

### 1. Role Bertingkat & Kuota Download Dinamis
- **Alasan ditunda:** Pemakai bot saat ini masih sedikit (di bawah 50 orang / masih hitungan jari), sehingga proteksi `ACCESS_MODE=whitelist` + cooldown + anti-spam + AAA Audit Log sudah sangat mencukupi.

### 2. Audio dari postingan foto Instagram tanpa cookies
- Pencarian provider tambahan ditunda. Pada postingan `Dfp-YaXBX6y`, `.ig` menghasilkan satu JPEG karena provider yang diuji belum memberikan sumber audio.

---

## 🌐 Blueprint Kandidat Lainnya: Network Engineer Toolkit (Opsional)

Seluruh fitur dirancang **100% tanpa eksekusi shell bebas (`exec`)** (murni perhitungan bitwise TypeScript, modul `node:dns/promises`, `node:tls`, dan `fetch` terproteksi anti-SSRF):
1. **`.ipcalc <ip/prefix>` & `.vlsm <network/prefix> <daftar_host...>`** — Kalkulator CIDR & VLSM instan.
2. **`.dns <domain> [tipe]`** — Multi-record DNS (`A`, `AAAA`, `CNAME`, `MX`, `NS`, `TXT`, `SOA`, `PTR`) + perbandingan resolver.
3. **`.ssl <domain>`** — Inspeksi masa berlaku & SAN sertifikat TLS/SSL.
4. **`.headers <url>`** — Inspeksi HTTP response & *Security Headers* anti-SSRF.
5. **`.mac <alamat_mac>` & `.port <nomor>`** — OUI Vendor Lookup & kamus port TCP/UDP.

## Prioritas balasan dan antrean media

- Balasan teks dan penghapusan moderasi didahulukan dari reaksi yang masih mengantre. Batas pengiriman tetap berlaku, dan tugas yang sudah berjalan dibiarkan selesai.
- Stiker foto statis, quote, meme, dan stiker teks memakai satu slot pemrosesan tersendiri. Video, stiker bersuara, konversi balik, dan ekstraksi audio tetap di antrean berat dengan satu slot. Masing-masing menerima hingga lima pekerjaan menunggu. Antrean downloader dan upload WhatsApp tetap berbagi kapasitas per instans bot.
- Uji paralel dua grup di PC dengan konfigurasi Bot 2, database sementara, fixture sintetis, dan simulasi pengiriman WhatsApp. Pada satu perbandingan terkontrol, waktu tunggu balasan `.ping` turun dari 996 ke 86 ms, dan antrean pemrosesan `.s` foto turun dari 1.813 ke <1 ms. Lama pemrosesan `.s` sebanding (55 dan 58 ms).

### Giliran per grup dan chat pribadi

- Setiap antrean pemrosesan media dan downloader memilih chat secara bergantian. Kapasitas per jenis pekerjaan dibagi seluruh chat dalam satu instans. Satu chat bisa menempati maksimal empat dari lima tempat tunggu agar chat lain mendapat kesempatan. Angka pekerjaan di depan menunjukkan posisi saat masuk dan dapat berubah saat chat lain ikut mengantre.
- Pengiriman teks, reaksi, dan media juga bergiliran per chat pada tingkat prioritas yang sama, mengikuti batas pengiriman sebelumnya. Pesan dari chat berbeda dalam satu batch WhatsApp dapat mulai diproses bersamaan.
- Uji Bot 2 di PC dengan dua grup simulasi, database sementara, media sintetis dan provider simulasi, dibandingkan dengan commit 025b166. Saat menjalankan lima `.dl` bersama `.sac`, `.s` foto dan `.ping`, urutan mulai unduhan berubah dari A1 A2 A3 B1 B2 menjadi A1 B1 A2 B2 A3. Dalam uji ini B1 menunggu 928 ms (semula 2.736 ms) dan A3 menunggu 3.909 ms (semula 1.833 ms). Puncak unduhan aktif tetap satu.

## Integrasi Gold ke WhatsApp

- Uji perubahan di Bot 2 pada PC terlebih dahulu. Deploy produksi menargetkan layanan utama saja. Bot pribadi hanya boleh dijalankan atau dimulai ulang atas instruksi khusus pemilik.
- Gold memakai socket Unix privat dalam direktori 0700. Isi GOLD_SOCKET di .env root wa-bot dengan path absolut, contoh /opt/wa-bot/data/gold/notify.sock. Gunakan pengguna Linux yang sama. Aktifkan bot sebelum meluncurkan pemantau Gold. Di PC path mengikuti data/dev/gold/notify.sock.
- Tautan hanya dikirim ke grup Info AI di komunitas Muhayara Corp setelah memeriksa GOLD_GROUP_JID, GOLD_COMMUNITY_JID, nama, dan hubungan grup. Peringatan login tanpa tautan masuk ke DM Owner pertama. Menu 6 hanya menampilkan pratinjau lokal. Bot memprioritaskan notifikasi Gold di antrean teks, mematikan pratinjau, dan mencatat hash setelah ACK server WhatsApp. Jika gagal, temuan berikutnya dapat mencoba lagi. ACK yang hilang tetap bisa menyebabkan kiriman berulang.
- Pengujian di PC dengan sesi Bot 2 dan satu DM sintetis memerlukan 1.922 ms dari Gold sampai ACK dan pencatatan riwayat. Sesudah uji DM, tujuan dikunci ke grup dan metadata grup dipersiapkan saat koneksi dibuka. Median uji lokal 100 tautan sintetis ke grup dengan ACK simulasi 1,44 ms (P95 2,44 ms).
- Pemantau WhatsApp sekarang berada di [gold/](../gold/README.md) dalam repositori ini. Mulai dengan bash gold/menu.sh. Pemantau aktif hanya Threads (utama) dan Bluesky (paralel). Profil Threads lokal baru memerlukan login melalui menu 7. Jangan salin rahasia atau sesi PC saat deploy.
- Template hanya berisi judul tebal Referral Claude dan satu tautan per baris. Satu pemindaian menghasilkan maksimal sepuluh tautan unik per pesan tanpa menunggu pemindaian lain. Satu kiriman sintetis Bot 2 ke Info AI di Muhayara Corp mendapat ACK setelah 963,32 ms sejak masuk Sender dan memerlukan 969,41 ms dari Gold sampai respons dan pencatatan. Waktu pencarian serta tampilan pada HP tidak diukur. Azure ditunda.

### Optimasi Gold dan audit sebelum commit

- Hapus pemantau lain dari Gold dan pertahankan downloader bot. Daftarkan sumber baru hanya setelah dipilih pemilik. Instal dependensi pemantau dari requirements.txt di root. Threads membaca respons API dan HTML awal tanpa menunggu scroll. Tautan yang sedang diproses dikecualikan dari pengiriman bersamaan.
- Bot 2 menyiapkan data grup dan cache perangkat sebelum pengiriman. Dalam satu uji nyata ke Info AI, persiapan terpisah memakan 655,40 ms, waktu Sender 197,88 ms termasuk sekitar 188 ms menunggu ACK. Dari Gold sampai riwayat tertulis perlu 204,09 ms. Uji 969,41 ms sebelumnya memakai socket baru tanpa cache metadata. Kedua uji tidak mengukur penemuan di platform maupun waktu muncul di HP.
- Ganti nomor Owner dan identitas realistis di fixture dengan data sintetis. Jalankan node scripts/check-secrets.mjs --staged sebelum commit. Nomor Owner masih ada di riwayat lama Git. Pembersihan riwayat bersama memerlukan koordinasi tersendiri. Tidak ada push atau deploy.

### Kecepatan deteksi referral

- Prioritaskan Threads dengan target awal pemindaian setiap 3 detik, lalu Bluesky 5 detik secara paralel. Baca kartu Threads yang sudah tampil sebelum menunggu tab dan scroll. Perlambat pemindaian saat gagal, hormati Retry-After dan catat umur postingan sebelum pengiriman.
- Benchmark PC memakai konfigurasi Bot 2, socket lokal sementara dan simulasi WhatsApp. Bandingkan e73ec60 dengan versi baru memakai 24 postingan sintetis tiap sumber, terbit tiap detik mulai 150 ms setelah pemindaian pertama. Respons Chromium lokal 350 ms untuk Threads dan API simulasi 150 ms untuk Bluesky. Akhir pengukuran saat link diserahkan untuk pengiriman. Semua 48 tautan terdeteksi sekali pada tiap versi.
- Threads median 4,711 → 2,033 detik, P95 8,218 → 3,245 detik. Bluesky median 5,974 → 2,734 detik, P95 10,727 → 4,885 detik. Jumlah pemindaian naik dari 4 ke 9 dan 4 ke 6. Tidak termasuk pengindeksan publik. Threads publik meminta login, Bluesky mengembalikan 24 postingan tanpa tautan segar yang memenuhi filter.
- Uji regresi downloader menemukan kondisi balapan saat koneksi putus sebelum berkas tujuan selesai dibuka. Tunggu stream ditutup sebelum menghapus file parsial.

### Login Threads dari PC

- Menu 7 membuka Brave biasa dengan profil khusus jika tersedia, lalu memeriksa akses Threads dari profil yang akan dipakai pemantau. Profil Chromium sebelumnya tetap terpisah. Tidak ada pemindahan sesi dari browser pribadi. Login dan konfirmasi keamanan dilakukan pemilik di browser.
- Uji Bot 2 setelah Brave ditutup dan dibuka ulang berhasil memverifikasi sesi. Profil kosong gagal verifikasi sesuai harapan. Pencarian Recent asli mendapat HTTP 200 dalam 1,997 detik dan pemindaian selesai dalam 6,360 detik. Tidak ada referral yang lolos filter 20 menit, sehingga latensi sejak publikasi belum terukur. Pengiriman WhatsApp dinonaktifkan selama uji.

### Percepatan pencarian Threads di Bot 2

- Baca data pencarian Recent langsung dari respons HTML setelah navigasi dimulai. GraphQL tetap aktif. Pertahankan pemeriksaan tampilan pada putaran pertama, tiap lima putaran, ketika ada temuan baru, saat data tidak lengkap, dan selama pemulihan.
- Tiga uji berpasangan tanpa pengiriman WhatsApp membaca 19 postingan per respons. Waktu jaringan 2.279 / 2.121 / 2.514 ms, pemeriksaan hingga selesai menggulir 5.624 / 6.048 / 6.289 ms. Median berkurang 62,3%. Belum ada tautan yang memenuhi filter 20 menit untuk mengukur latensi dari publikasi.
- Uji loop Gold Bot 2 dengan satu sesi Brave, tanpa screenshot atau pengiriman. Putaran awal dengan pemeriksaan Recent 6.307 ms, putaran biasa 2.637 dan 2.554 ms. Ketiganya membaca 19 postingan tanpa galat.

### Isolasi percakapan dan pembersihan aman di Bot 2

- Draf suara dan pilihan YouTube dipisahkan menurut chat dan pengirim. Identitas DM menggunakan pemetaan PN/LID yang tersedia. Masa berlaku tetap 5 dan 10 menit. Draf suara tetap terlindungi saat diproses dan saat dipulihkan setelah antrean penuh.
- Pembersih manual dan otomatis melewati jalur aktif dalam proses bot yang sama. Saat salah satu proses media gagal, tunggu pasangannya selesai sebelum membersihkan file.
- Uji lokal konfigurasi Bot 2 dengan database sementara, dua grup dan satu DM simulasi. Dua stiker bersuara berhasil diproses dengan FFmpeg asli selama 20 kali pembersihan, tanpa sisa file. Pembatalan pilihan YouTube di grup kedua tidak menghapus dua pilihan lainnya. Provider dan pengiriman WhatsApp disimulasikan. Typecheck, 119 tes Vitest dan build lulus.

### Pengukuran perintah dan perbaikan YouTube di Bot 2

- Owner dapat menjalankan `.health perf` dan `.health perf <perintah>`, termasuk alias seperti `sac`. Riwayat di RAM menyimpan 100 sampel terakhir per perintah sampai restart. Median dan P95 memakai metode nearest rank. Durasi internal dihitung dari awal eksekusi handler hingga selesai, termasuk waktu antre selama handler berjalan. Laporan tidak mengukur tampilan pada HP. Kolom gagal mencakup exception yang mencapai router dan kegagalan yang ditandai oleh jalur media, AI, downloader dan pengiriman. Kesalahan yang ditangani sendiri oleh command lain tanpa penanda bisa tidak terhitung.
- Tahap yang tersedia mencakup antrean, provider, transfer HTTP atau unduhan masuk, pemrosesan media dan pengiriman. Tahap dapat berjalan bersamaan atau bertumpang tindih. Durasi provider mencakup transfer. Transfer dalam proses eksternal yt-dlp tidak dipecah lagi.
- Pengujian lokal memakai konfigurasi Bot 2 dan database sementara. Tiap perintah diuji 30 kali bergantian dan 30 kali paralel dari dua grup simulasi. Semua 300 percobaan berhasil. FFmpeg dan Sharp memproses media sintetis, provider unduhan memakai fixture lokal, dan pengiriman WhatsApp disimulasikan.

| Perintah | Sendiri median / P95 (ms) | Paralel median / P95 (ms) |
|---|---|---|
| .ping | <0,1 / 0,1 | 1,2 / 3,3 |
| .s | 32 / 55 | 48 / 74 |
| .sac | 246 / 301 | 259 / 375 |
| .toimg | 53 / 74 | 56 / 104 |
| .dl | 48 / 62 | 57 / 105 |

- YouTube kini membedakan permintaan verifikasi anti-bot, login dan batas usia. Urutan unduhan memakai yt-dlp publik, klien publik alternatif bila relevan dengan dukungan Node dan FFmpeg, JereXD, lalu cookies jika tersedia. Hasil 1080p diperiksa dengan ffprobe. Jika hanya tersedia resolusi lebih rendah, bot memberi tahu pengguna.
- Uji terpisah pada video contoh tanpa cookies, dengan pengiriman disimulasikan. Jalur utama menghasilkan H.264 1920×1080 dan AAC dalam 4,86 detik. Setelah penolakan pertama disimulasikan, jalur publik alternatif mengunduh 1080p asli dalam 6,70 detik. JereXD hanya memberikan 640×360 untuk permintaan 1080p. Permintaan 360p lewat API setelah dua kegagalan simulasi selesai dalam 4,63 detik. Sampel tunggal per skenario, tanpa pengujian VPS.

### Downloader adaptif dan persetujuan kualitas YouTube

- Pemantauan lokal per instans melewati rute yang timeout selama 30 detik dan rute HTTP 5xx selama 15 detik. HTTP 429 memakai Retry-After jika tersedia atau 60 detik. Status kunci JereXD terpisah dan kunci yang masih dibatasi tidak dicoba. Waktu lookup API dibatasi per rute, bersama untuk semua kunci pada rute itu. Tidak ada penyimpanan URL atau kunci di penghitung waktu.
- Batas awal unduhan YouTube melalui yt-dlp adalah 8 detik untuk jalur pertama dan 12 detik untuk alternatif. Setelah progres byte pertama, batas total sebelumnya tetap berlaku. Transfer HTTP melalui streamHttpDownload dibatalkan setelah 10 detik tanpa data. Cookies tetap terakhir. Provider tunggal tanpa alternatif tetap dapat gagal.
- Saat 1080p tidak didapat tetapi ada hasil lebih rendah dengan audio, tawarkan hasil terbaik yang terverifikasi. Tunggu `.yt 1` atau `.yt 0` dari pengirim di chat asal. File tersimpan sementara di disk hingga 10 menit dengan anggaran bersama 256 MiB. File dapat tergeser lebih awal jika batas tercapai. File aktif terlindungi dari `.health clean all` dan dibersihkan setelah dibatalkan, kedaluwarsa, diganti atau selesai dikirim. Perbaiki penyapuan file nonaktif yang waktu modifikasinya lebih presisi daripada jam JavaScript.
- Perbandingan dengan 69a6791 di konfigurasi Bot 2 dengan SQLite sementara dan WhatsApp simulasi. Setiap baris berisi median / P95 dari `.health perf`. Uji .dl memakai empat tautan sintetis yang sama, respons FX lambat 4,6 detik atau HTTP 429 setelah 300 ms, lalu VX 80 ms. Semua fixture berhasil. Sampel kecil dan P95 adalah nilai maksimum dalam setiap baris.

| Skenario | Sebelum | Sesudah |
|---|---|---|
| .dl lambat, 4 kali | 4,69 / 4,73 detik | 84 ms / 3,12 detik |
| .dl HTTP 429, 4 kali | 384 / 385 ms | 84 / 383 ms |
| .yt 1080 asli, 3 kali | 4,65 / 4,71 detik | 4,94 / 5,35 detik |

- Manfaat terbesar terjadi pada percobaan berikutnya selama jeda. Jalur YouTube normal belum terbukti lebih cepat. Tautan pengguna memberikan H.264 1920×1080 dan AAC selama enam percobaan asli tanpa cookies. Penolakan jaringan pada screenshot tidak terulang secara alami di PC. Ketika kedua penolakan disimulasikan, API JereXD asli mengembalikan 640×360 dengan audio. Tidak ada video sebelum konfirmasi dan satu video diteruskan sesudah `.yt 1`. Laporan perf menghitung penawaran dan konfirmasi sebagai dua eksekusi. Tidak ada pesan nyata, deploy, atau akses Bot 3.
- Verifikasi lokal mencakup 130 tes Vitest, typecheck, build, audit rahasia, dan uji batas awal yt-dlp memakai proses sintetis yang macet atau aktif.
