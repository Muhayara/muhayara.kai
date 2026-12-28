# PRD Muhayara.Kai

**Status** — Spesifikasi perilaku yang dituju untuk fitur yang sudah ada pada revisi `3c27fee`. Dokumen ini dipakai Owner untuk menentukan prioritas dan pengembang untuk menilai perubahan sebelum rilis. Kriteria penerimaan di bawah adalah hal yang harus diuji pada setiap perubahan terkait.

[Arsitektur](ARCHITECTURE.md) · [Deploy dan pemulihan](DEPLOY.md) · [Rencana aktif](tasks/PLAN.md) · [Backlog](tasks/backlog.md)

## 1. Masalah dan tujuan

Pengguna ingin menyelesaikan pekerjaan singkat langsung di WhatsApp. Satu grup bisa mengirim beberapa video di saat grup lain hanya perlu jawaban teks. Owner mengoperasikan bot dengan RAM terbatas dan perlu memahami kegagalan tanpa membaca percakapan pengguna.

| Kebutuhan | Hasil yang diharapkan | Cara menilai |
|---|---|---|
| Mendapat jawaban saat bot sibuk | Perintah ringan tetap dilayani selama pekerjaan media berjalan. Posisi tunggu dan kondisi penuh bisa dipahami. | Bandingkan median dan P95 di `.health perf` saat sepi dan saat beberapa grup aktif. Pisahkan waktu antre, proses dan kirim bila tersedia. |
| Memakai bot bersama | Draf, tiket dan pilihan milik orang lain tidak dapat dilihat, dilanjutkan atau dibatalkan. | Uji dua pengirim dalam satu grup dan pengirim yang sama di dua grup. Jumlah kebocoran yang dapat diterima nol. |
| Mendapat hasil yang benar | Kegagalan kirim tidak dihitung sebagai unduhan sukses. Pilihan kualitas eksplisit dihormati. | Bandingkan balasan, `.mystats` dan hasil konfirmasi pada sukses, penolakan dan timeout. |
| Menjaga biaya serta ketersediaan | Kerja berat dibatasi. Gangguan satu penyedia tidak menghentikan seluruh bot. | Periksa `.health resources`, `.health provider`, `.health quota` dan status backup sebelum serta sesudah rilis. |

**Batas pengukuran.** `.ping` mengukur waktu proses lokal sebelum membalas. Untuk mengukur waktu yang dirasakan pengguna, catat dari pengiriman perintah hingga hasil muncul di HP. Pisahkan respons awal dari selesainya transfer. Catat jumlah sampel, jaringan, ukuran media dan kondisi antrean. Belum ada janji latensi dalam milidetik untuk semua perintah.

## 2. Siapa yang boleh menggunakan bot

| Aktor | Cakupan dan wewenang |
|---|---|
| Pengguna DM | Dalam mode whitelist, Owner dan pengguna terdaftar dapat memakai fitur umum yang diaktifkan. |
| Anggota grup whitelist | Berhak memakai fitur dasar di grup itu. Keanggotaan tidak sekaligus membuka akses DM. |
| Admin grup | Dapat mengelola grupnya. Tindakan tertentu juga membutuhkan hak admin pada akun bot. |
| Owner | Mengelola akses dan operasi, termasuk perintah dengan izin admin. Perintah sensitif tertentu hanya dapat digunakan di DM. |
| Akun pribadi mode `self` | Hanya pesan dari akun sendiri yang diproses, mengikuti blacklist grup dan daftar command aktif. |

- Bot 1 melayani produksi. Bot 2 menggunakan nomor dan data uji yang terpisah. Bot 3 adalah instans pribadi.
- Dalam mode whitelist, grup yang belum didaftarkan diabaikan, dengan pengecualian pendaftaran lewat `.add` oleh Owner. `DM_ONLY=true` tetap menerima grup whitelist. `false` tidak otomatis memberi akses ke grup lain.
- Izin pribadi mengikuti nomor WhatsApp (PN). Jika identitas alternatif (LID) berpindah ke nomor lain, nomor lama tetap terdaftar dan pemegang baru perlu izin sendiri. Bot membatalkan pengingat ke LID yang berpindah agar isi pesan tidak sampai ke orang lain.
- Pencabutan akses grup harus menghentikan pemakaian baru, membatalkan pekerjaan terkait yang masih dapat dibatalkan, mencegah pengingat baru terkirim dan menghapus memori AI grup. Data yang sudah dikirim ke pihak lain tidak dapat ditarik kembali.
- Contoh memakai prefiks titik. Prefiks, `ENABLED_COMMANDS`, izin, status koneksi dan konfigurasi provider menentukan apa yang benar-benar dapat digunakan. Lihat [registrasi](src/index.ts), [registry](src/core/registry.ts) dan [router](src/core/router.ts).

## 3. Katalog fitur

Ada **82 nama utama** dalam registrasi kode, termasuk `.bl` yang khusus mode self serta `.errors`, `.wrapped`, `.receipt` dan `.redact` di luar mode self. Alias seperti `.sac` dihitung bersama nama utamanya. Gunakan `.help <nama>` untuk sintaks lengkap pada instans yang sedang dipakai.

### Bantuan dan alat sehari-hari

| Perintah | Hasil atau batasan |
|---|---|
| `.wrapped [minggu\|bulan\|tahun\|all]` | Di DM sendiri, tampilkan rentang WIB, rasio sukses, hari teraktif, jumlah hari aktif, lima perintah teratas dan unduhan lengkap per platform. Bawaan bulan berjalan. Pilihan lain mencakup tujuh hari termasuk hari ini, tahun berjalan atau seluruh data tersedia hingga 366 hari. |
| `.wrapped download [periode]`, `.wrapped grup [periode]` | Unduhan pribadi di DM. Rekap grup hanya atas permintaan admin atau Owner di grup tersebut, tanpa rincian anggota. |
| `.wrapped off`, `.wrapped on`, `.wrapped hapus` | Jeda, lanjutkan, atau hapus riwayat Wrapped sendiri sekaligus jeda. Dapat dipakai di DM atau grup yang diizinkan. Tidak mengubah `.mystats`, audit atau arsip backup lama. |
| `.help` (alias `.menu`), `.ping`, `.info` | Bantuan, waktu lokal dan ringkasan kondisi bot. Sisa kapasitas disk server tidak ditampilkan di `.info`. |
| `.antrean`, `.batal <id>` | Melihat tiket sendiri di chat asal dan membatalkan yang masih menunggu. Unduhan menampilkan tahap dan jumlah bagian yang sudah dikonfirmasi. Estimasi MediaFire muncul setelah dua bagian selesai dalam percobaan ini. Pekerjaan aktif tidak dijanjikan dapat dihentikan. |
| `.remind` | Pengingat sekali jalan, mendukung jeda atau waktu WIB, `list` dan `del <id>`. Rentang 10 detik hingga 365 hari, maksimal 10 aktif per pengguna. Jam tanpa tanggal yang sudah tiba atau lewat berlaku besok. Jika masih tersisa kurang dari 10 detik, pilih waktu yang lebih lambat. Saat WhatsApp menolak pengiriman secara tegas, bot mencoba lagi setelah 15, 30 lalu 60 detik selama akses masih berlaku. Batasnya 15 menit dari jadwal asli. Tanpa kepastian hasil, bot tidak mengirim ulang otomatis. |
| `.calc`, `.tr` | Hitung ekspresi atau terjemahkan teks langsung maupun pesan kutipan. |
| `.qr`, `.scanqr` | Buat atau baca QR secara lokal. Hasil pemindaian berupa teks tanpa membuka tautan. |
| `.redact cek`, `.redact metadata` | Di DM, periksa JPEG, PNG atau PDF secara lokal atau buat salinan tanpa metadata utama. |
| `.redact pilih`, `.redact konfirmasi <kode>`, `.redact batal` | Tentukan kotak pada salinan, konfirmasi dengan membalas berkas asli atau hapus pilihan. |
| `.receipt`, `.receipt bantuan` | Di DM, tampilkan panduan dan peringatan privasi tanpa mengunggah foto. |
| `.receipt api` | Balas atau beri caption pada satu foto struk rupiah biasa. Bot mengirim foto ke Gemini, menampilkan toko, tanggal, rincian, diskon, pajak, layanan dan total tercetak. |
| `.receipt lihat`, `.receipt batal` | Baca atau hapus draf pribadi. Draf berlaku 10 menit sejak pemindaian. |
| `.receipt bagi 3`, `.receipt simpan` | Bagi rata untuk 2–100 orang atau kirim ringkasan teks ke DM. Hanya bila semua item dan nominal lengkap serta jumlah cocok. |
| `.pdf`, `.mergepdf`, `.compresspdf` | Ubah foto menjadi PDF, gabungkan PDF atau kompres PDF. Pemrosesan lokal menjadi pilihan awal. Opsi `api` mengizinkan pengiriman ke iLoveAPI. |

**Contoh dokumen.** Balas satu foto dengan `.pdf`. Untuk beberapa halaman, mulai dengan `.pdf mulai`, balas setiap foto dengan `.pdf tambah`, cek `.pdf status`, lalu `.pdf selesai` atau `.pdf selesai api`. Alur `.mergepdf` memakai berkas PDF sebagai masukan. Gunakan `batal` pada perintah yang sama untuk menghapus draf. Draf bersifat sementara dan terpisah per pengirim serta chat. Jika isi draf berubah, dibatalkan atau kedaluwarsa saat menunggu, permintaan selesai yang lama gugur. Periksa status lalu kirim ulang perintah selesai untuk draf baru. Opsi API hanya berlaku untuk versi yang dipilih. Membuka draf kosong, melihat status dan membatalkan draf tetap bisa dilakukan saat alat PDF tidak tersedia. Jika `mulai` disertai berkas, bot memeriksa alat PDF sebelum mengunduh.

### Menu WhatsApp

`.menu` menampilkan nama bot, sapaan sesuai WIB, nama pengguna dan jumlah perintah terdaftar yang terlihat tanpa menghitung alias ganda. Pagi mulai pukul 04.00, siang 11.00, sore 15.00 dan malam 18.00. Label Group Chat dan Personal Chat menunjukkan dua jenis chat yang didukung. Batas akses tiap perintah tetap berlaku.

Menu utama dan submenu memakai simbol ✧ di judul, penanda kutipan pada tiga baris informasi dan kode sebaris untuk nama pengguna. Nama bot dan judul kategori memakai tiga backtick tanpa tanda bintang. Pemisah antarperintah dalam satu baris adalah satu spasi lebar (U+3000). Setiap baris perintah memakai satu pasang backtick dengan penanda tebal di luar. Petunjuk bawah hanya memakai kode sebaris. Tampilan kombinasi format mengikuti aplikasi WhatsApp pengguna.

Buka satu kategori dengan `.menu media`, `.menu downloader`, `.menu ai`, `.menu utilities`, `.menu group`, `.menu general` atau `.menu owner` (khusus Owner). Nama lengkap kategori juga diterima. Ketik `.menu` untuk kembali. Gunakan `.help ai` atau `.help group` untuk detail perintah dengan nama yang sama. Menu memakai alias ringkas `.sa` dan `.sac` serta menempatkan `.mystats`, `.antrean` dan `.batal` di General tanpa mengubah kategori statistik.

### Informasi bot

`.info` (alias `.status` dan `.runtime`) tersedia bagi Owner dan pengguna whitelist. Sapaan WIB dan jumlah perintah mengikuti `.menu`. Ringkasan memuat status koneksi, performa terkini dan waktu aktif bot. Enam bagian berikutnya menampilkan informasi bot, performa, server, statistik akses, lima perintah teratas dan profil pemanggil. Identitas cukup berupa jenis pengenal tanpa nomor atau JID mentah.

Indikator **Performa** mengambil tingkat tertinggi dari sinyal yang tersedia. Jika semua di bawah ambang, hasilnya **Normal**. Batas berikut bersifat inklusif.

| Sinyal | Sedang | Sibuk |
|---|---:|---:|
| Rata-rata jeda event loop, 60 detik terakhir | 20 ms | 100 ms |
| CPU proses dibanding kapasitas inti yang tersedia, hingga 60 detik | 75% | 90% |
| Penggunaan RAM layanan saat ini | 75% | 90% |
| Waktu tunggu terlama di antrean aktif | 5 detik | 30 detik |
| P95 balasan pertama perintah ringan, 5 menit terakhir | 1,5 detik | 5 detik |

P95 memerlukan minimal 20 sampel sukses dari `.ping`, `.help` termasuk `.menu`, `.info`, `.mystats`, `.antrean` dan `.calc`. Waktu dihitung sejak pesan diterima bot hingga balasan pertama dikirim ke WhatsApp. Waktu tampil di HP tidak diukur. Indikator ini hanya memberi informasi dan tidak membatasi eksekusi perintah.

Bar RAM Bot dan RAM server memakai 10 segmen ▰▱. Keduanya memakai total RAM server sebagai pembagi. RAM Bot mengukur RSS proses. RAM server di Linux dihitung dari total dikurangi memori yang tersedia. Nilai RAM dan heap ditampilkan dalam MiB. Bar heap memakai 20 segmen █░ dan membandingkan heap terpakai dengan heap yang dialokasikan. Jika kapasitas tidak tersedia, persentase tidak ditampilkan.

### Statistik unduhan pribadi

`.mystats` (alias `.dlstats`) memakai sapaan WIB seperti `.menu`. Ringkasan berisi total unduhan berhasil yang dikonfirmasi WhatsApp, jumlah platform dan platform teratas milik pemanggil. Urutan mengikuti jumlah unduhan terbesar, lalu kode platform secara alfabetis jika seri. Setiap persentase dihitung dari total pribadi dan dibulatkan ke persen terdekat.

Setelah nomor WhatsApp (PN) dan identitas alternatif (LID) terhubung, statistik unduhan dan batas 10 pengingat aktif berlaku untuk satu pengguna. Pengingat tetap dikirim ke chat asal. Di grup, daftar dan pembatalan tetap terbatas pada pengingat sendiri di grup tersebut.

Satu `.dl` dengan beberapa tautan tetap dihitung sebagai satu perintah. Wrapped dan Analitik menghitung setiap tautan yang selesai dan terkonfirmasi, termasuk beberapa tautan dari platform yang sama. Satu album lengkap dihitung sekali. Jika hanya sebagian tautan berhasil, hitungan unduhan yang berhasil tetap masuk.

Input keliru, akses ditolak, batas penggunaan tercapai dan pembatalan tidak menambah jumlah perintah berhasil, tidak memengaruhi rasio sukses Wrapped dan tidak menghasilkan insiden di `.errors`.

Top Platforms memuat maksimal tiga platform dengan bar 20 segmen █░. Other Platforms hanya muncul mulai platform keempat dengan bar 10 segmen ▰▱. Profil menampilkan nama dan peran. Jika riwayat kosong, bot memberi contoh `.dl` serta pintasan bantuan dan menu downloader.

### Menyamarkan data pribadi

Gunakan di DM dengan akses aktif. Grup, media sekali lihat dan mode self tidak didukung. Bot memeriksa salinan yang diterima lewat WhatsApp. Untuk menilai metadata foto asli, kirim sebagai dokumen. Batas masukan 15 MiB, JPEG atau PNG statis hingga 12 megapiksel dan 16.000 piksel per sisi, PDF tanpa enkripsi 1–6 halaman. Keluaran maksimal 30 MiB.

1. Balas berkas dengan `.redact cek`. Bot melaporkan jumlah indikasi GPS, metadata, email, nomor identitas, QR dan wajah tanpa mengutip nilainya. Untuk PDF, bot juga menghitung halaman berteks, anotasi dan lampiran serta memperingatkan bila ada tanda tangan atau kolom tanda tangan. PDF tersebut hanya bisa diperiksa.
2. Untuk menghapus metadata saja, balas berkas dengan `.redact metadata`. Salinan PNG mempertahankan transparansi. PDF kehilangan Info dan XMP yang terdeteksi. Isi yang terlihat, teks, anotasi dan metadata foto tertanam bisa tetap ada. Bot menolak mode ini pada PDF dengan lampiran atau fitur interaktif yang dikenali.
3. Untuk menutup isi, gunakan `.redact pilih 1,2` atau `.redact pilih semua` untuk kotak bernomor yang terdaftar, hingga 24. Untuk posisi manual, `.redact pilih 1 10 20 90 40` berarti halaman 1, kiri 10%, atas 20%, kanan 90%, bawah 40%, dari sudut kiri atas. Pisahkan kotak dengan titik koma. Nomor halaman boleh dihilangkan untuk berkas satu halaman.
4. Periksa posisi lalu balas **berkas asli yang sama** dengan `.redact konfirmasi <kode>` dalam lima menit sejak pemeriksaan. Kode berlaku sekali. Gunakan `.redact batal` untuk menghapus pilihan. Kotak diganti piksel hitam pada salinan. PNG memakai latar putih untuk area transparan. Seluruh halaman PDF menjadi gambar sehingga pencarian teks, tautan, formulir, anotasi dan lampiran asli hilang. Elemen yang terlihat di luar kotak tetap bisa terbaca.
5. Bot membuka ulang hasil dan memeriksa kotak, teks serta QR. Periksa secara visual sebelum membagikan. Temuan tanpa kotak perlu ditutup manual. Deteksi dapat melewatkan informasi, termasuk bila OCR lokal gagal. Isi anotasi, lampiran dan metadata gambar di dalam PDF tidak diperiksa. Dokumen asli dan pesan di WhatsApp tetap ada.

### Membaca struk

Tutupi nomor kartu, rekening, identitas transaksi dan informasi pribadi di foto sebelum memakai `.receipt api`. Area yang masih terlihat ikut dikirim ke Gemini. Gunakan JPEG, PNG atau WebP statis maksimal 35 MiB dan 24 megapiksel. Batasi satu struk hingga 30 baris barang, jumlah 1–999 unit dan nominal rupiah bulat hingga Rp999.999.999 per nilai. Hanya DM masuk yang diizinkan. Foto sekali lihat dan grup ditolak.

- Jika ada tanda `?`, periksa sumber dan koreksi data yang kurang. Gunakan `.receipt koreksi toko Kedai Pagi`, `.receipt koreksi tanggal 2026-12-28` atau `.receipt koreksi pajak 4.500`. Kolom nominal lain adalah `diskon`, `layanan` dan `total`.
- `.receipt item 1 2 36000 Kopi` mengubah baris pertama menjadi dua kopi seharga Rp36.000 untuk seluruh baris. Gunakan `.receipt tambah 1 12000 Roti` atau `.receipt hapus 2` untuk menambah atau menghapus baris.
- Bot menjumlahkan nilai baris, mengurangi diskon, lalu menambahkan pajak dan layanan terpisah. Periksa hasil dengan struk asli meskipun jumlah cocok. Pembagian menyebarkan sisa satu rupiah per orang hingga habis.
- Hanya pemindaian memakai API. Draf hilang saat restart, akses dicabut, kedaluwarsa, atau diganti pemindaian baru. `.receipt simpan` mengirim `ringkasan-struk.txt` ke chat yang sama. Pesan dan dokumen WhatsApp tetap berada di chat setelah draf bot dihapus.

### Unduhan dan tautan publik

| Perintah | Hasil atau batasan |
|---|---|
| `.dl` | Kenali platform dari URL. Mendukung sebelas platform pada baris berikut. |
| `.tt`, `.ig`, `.yt`, `.x`, `.reddit`, `.fb`, `.threads`, `.pin`, `.capcut`, `.spotify`, `.soundcloud` | Jalur khusus platform. Jenis media, kualitas, audio, ukuran dan ketersediaan bergantung pada sumber serta provider. |
| `.yta`, `.play` | Permintaan audio YouTube melalui tautan atau pencarian. |
| `.ulang <kode> [nomor]`, `.mystats` | Ulangi bagian album TikTok atau Instagram yang gagal melalui tiket yang sesuai. Lihat statistik unduhan pribadi. |
| `.mediafire` | Satu file publik. Jika perlu, kirim berurutan dalam maksimal 32 bagian, masing-masing paling besar 128 MiB atau batas media yang lebih kecil. Memerlukan dukungan sumber. Permintaan bersamaan untuk file tunggal publik identik dapat berbagi transfer setelah verifikasi. |
| `.mediafire lanjut <kode>` | Jika ditawarkan, pengirim dapat melanjutkan di chat asal selama 15 menit dalam proses bot yang sama. Bot hanya meneruskan setelah verifikasi ulang. Jika status kirim meragukan, periksa chat sebelum mencoba lagi. |
| `.terabox` | Satu file publik. Opsi `api` mengizinkan jalur cadangan JereXD. |
| `.ttsticker`, `.telesticker` | Pilih stiker dari komentar video TikTok publik atau paket Telegram. Maksimal lima pilihan sekaligus dalam lima menit. Jalur Telegram langsung membutuhkan token bot Telegram, opsi `api` memakai JereXD. |

**Contoh dua grup.** Dua pengguna meminta URL yang sama dengan `.yt <URL>`. Pencarian metadata dapat dibagi. Masing-masing memperoleh pilihan sendiri selama sepuluh menit. Pengguna pertama memilih nomor kualitas, pengguna kedua mengirim `.yt 0` tanpa kutipan untuk membatalkan menu, pencarian atau unduhannya di chat itu. Pembatalan juga berlaku saat menunggu giliran. Kiriman yang sudah diserahkan ke WhatsApp tidak dapat ditarik lewat perintah ini. Hasil pengguna pertama harus tetap berjalan. Jika kualitas eksplisit tidak tersedia dan ditemukan alternatif yang lebih rendah, tawarkan pilihan sebelum mengirim.

**Kegagalan sebagian.** File yang sudah sampai sebelum kegagalan tidak otomatis ditarik. Pengguna perlu memeriksa kelengkapan bagian. Tiket album tidak berlaku sebagai mekanisme melanjutkan file MediaFire sesudah restart. Konten privat, terhapus, dibatasi akses atau membutuhkan verifikasi dapat gagal.

### Stiker dan media

| Perintah | Hasil atau batasan |
|---|---|
| `.s` | Stiker foto atau animasi. Bawaan `full`, opsi `crop`, `atas` dan `bawah` mengatur bidang gambar. |
| `.ssound` (alias `.sa`), `.ssoundc` (alias `.sac`) | Stiker bersuara, varian kedua memotong bidang gambar. Terima video bersuara atau alur visual ditambah audio. Bergantung pada aktivasi fitur dan dukungan pemutar WhatsApp. Opsi `batal`, `cancel` dan `reset` dapat menghapus draf meski FFmpeg tidak tersedia, termasuk saat membalas media. |
| `.wm`, `.smeme`, `.ttp` | Ganti metadata paket, beri teks meme atau buat stiker teks. |
| `.brat`, `.bratvid` | Stiker teks statis atau animasi, latar putih dan rata kiri. Bot mengutamakan kata utuh pada ukuran font 32–152 px. Kata yang masih terlalu lebar pada 32 px dibagi ke beberapa baris seimbang tanpa tambahan tanda hubung. Jika susunan masih terlalu besar, seluruh teks diperkecil agar muat pada kanvas 512 × 512. Maksimal 200 karakter, dengan batas tambahan 24 kata untuk animasi. |
| `.qc`, `.qct` | Stiker kutipan dan varian dengan teks pengganti. Hasil merupakan gambar buatan pengguna. Bot memakai inisial bila foto profil tidak dapat diproses atau melebihi 5 MiB atau 12 megapiksel. |
| `.toimg`, `.tomp3`, `.tovn` | Ekspor stiker atau konversi media ke audio dan pesan suara. Format keluaran menentukan dukungan animasi, suara dan transparansi. |
| `.mediainfo` | Balas video atau audio untuk membaca durasi, resolusi, rasio, FPS, codec, bitrate dan trek yang tersedia. Batas 35 MiB. Unduhan dimulai saat giliran pemeriksaan tiba. Antrean penuh atau pembatalan saat menunggu tidak mengunduh berkas. |
| `.compress`, `.hd`, `.removebg` | Kompres foto/video melalui CloudConvert, tingkatkan resolusi atau hilangkan latar melalui layanan gambar. Batas hasil gambar dari JereXD untuk `.hd` dan `.removebg` adalah 35 MiB. |
| `.rvo` | Fitur media sekali lihat yang dibatasi ketersediaan media, izin dan dukungan klien. Bila media tidak tersedia, beri penjelasan singkat tanpa menampilkan data teknis sensitif. |

Batas acuan stiker animasi bisu 180 detik dan stiker bersuara 30 detik, dengan target maksimum bawaan 950 KB dan 24 FPS. Durasi dan kualitas hasil dipengaruhi ukuran berkas serta konfigurasi. Pemutaran ulang audio di aplikasi penerima tidak dijamin.

### AI dan pemahaman media

| Perintah | Hasil atau batasan |
|---|---|
| `.ai`, `.aimodel` | Percakapan dengan konteks per chat dan `.ai reset`. Anggota grup berbagi konteks grup. Pengguna dapat melihat model, Owner mengubah konfigurasi. |
| `.transcribe` | Balas audio, pesan suara atau video. Pilihan bahasa `id`, `en` atau `auto`. Batas masukan lima menit dan 35 MiB. |
| `.ytsummary` | Ringkasan dari subtitle video publik non-live hingga 60 menit. Opsi `transcript` meminta teks tanpa ringkasan. Opsi `audio` memakai Groq untuk video hingga lima menit. Ringkasan dibatasi 24.000 karakter masukan. |
| `.imgprompt` | Balas foto untuk membuat deskripsi prompt. Hasil AI perlu diperiksa pengguna. |

### Moderasi grup

| Perintah | Wewenang dan hasil |
|---|---|
| `.groupinfo` | Anggota grup yang diizinkan dapat membaca informasi grup. |
| `.group`, `.mute` | Admin atau Owner mengatur siapa yang dapat mengirim pesan (`admin` atau `semua`) atau mengubah info grup (`lock` atau `unlock`). `.mute` mengatur respons bot terhadap anggota biasa. |
| `.antilink`, `.welcome`, `.goodbye` | Admin atau Owner mengatur kebijakan tautan dan pesan peserta. |
| `.hidetag`, `.tagall`, `.del` | Penyebutan anggota atau penghapusan pesan dalam grup oleh admin atau Owner. |
| `.addmember`, `.kick`, `.promote`, `.demote`, `.linkgrup`, `.revokelink` | Kelola peserta, peran dan undangan sesuai izin grup dan akun bot. |

Untuk `.addmember`, `.kick`, `.promote` dan `.demote`, bot hanya melaporkan sukses jika WhatsApp mengonfirmasi peserta yang dituju. Saat hasilnya belum pasti, periksa daftar anggota dan admin sebelum mencoba lagi. Bot tidak mengulangi tindakan secara otomatis.

### Operasi Owner

Kirim perintah administrasi pribadi dari akun Owner ke DM bot. Bot mengabaikan perintah tersebut bila diketik dari akun bot ke DM orang lain. Pendaftaran grup dengan `.add` dan kontrol `.bl` mode self tetap berlaku.

| Perintah | Lingkup |
|---|---|
| `.add`, `.wl` (alias `.whitelist`) | Kirim `.add` tanpa argumen atau kutipan untuk mendaftarkan grup tempat Owner mengetik. Gunakan `.wl add`, `.wl del` dan `.wl list` melalui DM Owner. |
| `.errors` | DM Owner, di luar mode self. Lihat 24 jam, `.errors 7d` untuk tren atau `.errors mediafire` untuk satu command selama tujuh hari. Ringkasan menampilkan hingga 10 kelompok dengan yang terbuka lebih dulu. |
| `.errors E001`, `.errors selesai E001`, `.errors export 7d` | Ganti E001 dengan ID laporan. Periksa detail, tandai selesai atau ambil CSV hingga 5.000 kelompok. Masalah yang terulang terbuka kembali. Tidak ada DM otomatis per insiden. |
| `.logs`, `.logexport`, `.backup` | Audit, ekspor dan backup manual hanya lewat DM Owner. Saat mulai dan setiap 24 jam, bot membersihkan catatan audit berumur lebih dari 90 hari. Ekspor CSV memuat 500 baris secara bawaan, maksimal 5.000. Selama ekspor, grup lain tetap dapat memakai perintah. Ringkasan `.logs stats` memisahkan pengiriman pengingat dari perintah pengguna. Arsip backup dan ekspor lama tetap memiliki masa simpan sendiri. Bot menyamarkan informasi sensitif pada detail error, termasuk ketika membaca audit lama. Lindungi hasil ekspor seperti data pribadi. |
| `.health` | Hanya di DM Owner, termasuk alias `.hc`, `.cekbot`, `.doctor` dan semua opsi. Di grup, bot menolak sebelum mengambil laporan atau membersihkan berkas. |
| `.bl` | Kelola daftar grup yang diabaikan dalam mode self. |

**Gold** adalah integrasi opsional yang dijalankan terpisah. Tujuannya mengirim tautan referral dari pemantau ke grup dan komunitas yang sudah ditentukan. Lihat [panduan Gold](gold/README.md).

### Dashboard web Owner

[Dashboard opsional](DEPLOY.md#dashboard-web-opsional) melengkapi `.errors` di laptop. Operator dapat memeriksa koneksi, heartbeat, uptime, restart, file sementara, sumber daya host, hasil backup, kuota harian, HTTP 429 serta jeda provider. Ringkasan dan insiden mendukung periode bergulir 24 jam atau tujuh hari dan filter kategori. Alert keamanan tetap global. Dashboard menghitung perintah pengguna `.remind` dan mengecualikan pengiriman otomatis, termasuk saat memakai audit lama. Persentase sukses mencakup hasil melalui cadangan dan memakai semua perintah tercatat sebagai penyebut. P95 dan rata-rata mengukur durasi perintah yang masuk audit, tanpa mengukur waktu sampai layar penerima.

Di domain Bot 1, sesi Cloudflare Access Owner yang sah membuka dashboard tanpa token kedua setelah setup. Akses lokal lewat SSH wajib memakai token. Dashboard produksi berhenti saat startup bila token atau konfigurasi Access wajib hilang. Mode khusus SSH dipilih secara eksplisit dan menolak akses tunnel Cloudflare. Tab Layanan menunjukkan keberhasilan akses lewat domain atau status proses cloudflared melalui SSH. Di HP, navigasi dan filter tetap dapat digunakan pada lebar 320 piksel.

**Performa historis.** Di Ringkasan, pilih 24 jam, 7 hari atau 30 hari khusus grafik. Rentang global tetap 24 jam atau 7 hari. CPU dan RSS proses bot serta RAM dan swap host memperlihatkan rata-rata dan puncak sampel semua kategori. Volume perintah, persentase insiden dan perkiraan P95 mengikuti kategori. Insiden meliputi gagal, parsial, antrean penuh dan pengiriman tanpa konfirmasi. Ketuk grafik atau buka Lihat data untuk membaca waktu WIB, cakupan menit, jumlah durasi dan tanda rilis. Interval tanpa data tetap kosong. P95 historis memakai histogram terpisah dari batas audit 20.000 perintah sebelum filter kategori.

**Antrean saat ini.** Di Layanan, Owner melihat jumlah permintaan bertiket berjalan dan menunggu, umur tunggu terlama serta rincian kategori dan tahap ketika diambil. Permintaan dengan tiket bertingkat dihitung sekali dan status menunggu didahulukan. Bagian Jalur aktif menunjukkan pemakaian sepuluh antrean yang juga dipantau `.health`, termasuk pengiriman tanpa tiket. Beberapa permintaan metadata yang sama dapat berbagi satu slot. Hitungan ini tidak dijumlahkan dengan jumlah permintaan.

Sampel bertanda waktu WIB. Pekerjaan selesai atau batal menghilang pada sampel berikutnya. Pekerjaan singkat bisa selesai di antara dua sampel. Tampilkan status tidak tersedia bila sumber hilang, kedaluwarsa atau berasal dari proses lain. Hanya panel terlihat dengan data segar yang diperbarui tiap lima detik. Jeda atau tab tersembunyi menghentikan pembaruan otomatis. Tidak ada nama chat, identitas, ID tiket, URL, isi pesan atau tombol pembatalan di web. Akses `.antrean` dan `.batal` di WhatsApp tetap terbatas pada pengirim di chat asal.

**Adaptive Resource Guard.** Di luar mode self, bot membatasi awal pekerjaan berat saat RAM, CPU atau event loop tertekan. Contohnya unduhan, stiker video, transkripsi dan pemrosesan PDF, termasuk penambahan foto atau PDF ke draf. Pemeriksaan media melalui `.mediainfo`, pembacaan gambar melalui `.scanqr`, `.imgprompt` dan `.receipt api` juga mengikuti batas ini sebelum transfer. Status, pembatalan dan pembuatan draf kosong tetap tersedia. Tingkat Normal mengizinkan enam pekerjaan berat, Sedang tiga, Tinggi menunda pekerjaan baru dan Kritis langsung menolak permintaan berat baru. Pekerjaan yang sudah masuk proses tetap berjalan. Saat menunggu slot awal, tiket berat berlaku maksimal 60 detik dan bisa dibatalkan. Bot memberi tahu pengguna bila antrean penuh atau masa tunggu habis. Pembatasan tidak menambah statistik sukses. Teks, kontrol antrean dan stiker foto biasa tetap dapat diproses sesuai kapasitas masing-masing.

Di Layanan → Antrean saat ini dan `.health resources`, Owner dapat memeriksa tingkat, alasan, jumlah pekerjaan berat aktif, batas saat ini dan jumlah penolakan kritis serta tiket kedaluwarsa sejak proses dimulai. Angka aktif bisa melebihi batas sementara ketika beban baru naik.

**Riwayat rilis.** Layanan memisahkan 64 percobaan update terbaru dari 48 kejadian proses dan koneksi. Tiap percobaan mencatat waktu hasil, versi sebelumnya di disk, tujuan dan status atau tahap kegagalan. Versi aktif hanya berasal dari heartbeat yang masih segar. Tampilkan peringatan jika versinya berbeda dari pemasangan sukses terakhir. Proses mulai dan koneksi pulih tidak menghasilkan penanda rilis.

**Pemulihan rilis otomatis.** Jika dashboard aktif, keberhasilan rilis juga mensyaratkan API lokal menolak akses anonim, kesiapan autentikasi dan penolakan permintaan tunnel tanpa JWT. Jika pemasangan melalui `update wa-bot` gagal setelah checkout mulai berubah, updater mencoba memulihkan kode dan build sebelumnya tanpa menimpa database, sesi atau konfigurasi privat. Pada tab Layanan, percobaan tetap berstatus Gagal. Label **Versi lama pulih** menunjukkan pemulihan berhasil. **Periksa rollback** berarti operator harus memeriksa kondisi layanan. Kegagalan sebelum pemasangan dan catatan dari updater lama dapat tampil tanpa label pemulihan. Hanya pemasangan berhasil yang menandai grafik.

**Provider Monitor.** Di Kuota & API, tiap platform menampilkan permintaan terukur, percobaan, pemakaian cadangan, kiriman lengkap dan file terkonfirmasi. Buka provider untuk melihat jumlah respons, hasil berupa URL atau file, kecocokan format, kiriman tidak lengkap, P50, P95, cooldown dan alasan kegagalan. Permintaan metadata YouTube tidak mengukur pengiriman. Satu permintaan bisa melibatkan beberapa percobaan dan beberapa file. Tampilkan maksimal 100 permintaan terakhir per platform dan 100 percobaan per jalur sejak restart. Saat heartbeat kedaluwarsa, sembunyikan angka lama.

**Backup Monitor.** Di Layanan, tampilkan percobaan terakhir, usia verifikasi lokal dan unggahan Drive terakhir yang berhasil serta riwayat 12 percobaan. Waktu percobaan mingguan berdiri sendiri. Tampilkan terlambat bila lebih dari tujuh hari ditambah toleransi satu jam sejak percobaan mingguan terakhir. Sebelum ada catatan mingguan, tampilkan status belum tersedia. Unggahan yang dilaporkan rclone, kecocokan salinan Drive dan uji pemulihan sementara memiliki bukti terpisah. Pemeriksaan tambahan hanya atas perintah operator di luar dashboard.

**Pusat insiden.** Ringkasan menghitung seluruh kelompok terbuka dalam periode dan kategori aktif. Ketuk salah satu dari tiga kelompok terbuka dengan kejadian terbanyak untuk membuka detail di tab Insiden. Saring menurut status, perintah, provider, kode atau ID dari `.errors`. Urutkan menurut jumlah kejadian atau waktu terbaru. Tampilkan 20 kelompok per halaman. Insiden yang ditandai selesai di DM kembali terbuka saat masalah terulang.

Detail memisahkan fakta tercatat dan saran pemeriksaan serta menyediakan salinan perintah `.errors <ID>` untuk DM Owner. Bandingkan kejadian kelompok dibagi seluruh permintaan perintah yang sama pada dua periode berurutan, lalu dua versi terakhir dalam jurnal tersimpan. Percobaan cadangan tidak menggandakan permintaan. Tampilkan penolakan dan pembatalan terpisah. Tandai sampel di bawah 20 permintaan, riwayat pendek, data tidak lengkap dan versi tak dikenal. Perubahan rasio ditampilkan dalam poin persentase bila sampel memadai dan urutan pembanding jelas. Penyelesaian tetap melalui DM Owner.

**Analitik.** Pilih 7 atau 30 hari WIB untuk melihat aktivitas harian, jam ramai, pengguna unik, rasio sukses per kategori, perintah terpopuler dan unduhan terkonfirmasi per platform. Bandingkan periode sebelumnya jika tersedia. Jumlah pengguna unik hari ini, 7 dan 30 hari serta total per bulan kalender memakai rentang tetap. Hari ini dan bulan ini masih berjalan. Penghitungan dimulai saat aktivasi, tanpa mengisi masa lalu dari statistik kumulatif. Angka dapat berbeda dari Ringkasan karena pengecualian dan pilihan privasi [Wrapped](ARCHITECTURE.md#wrapped-dan-analitik).

Tidak ada log mentah, isi chat atau kontrol operasional di web. Operator bisa membuka kedua dashboard di tab terpisah melalui pilihan 3 dan 4 di `pnpm dev`. Judul tab dan halaman menampilkan identitas bot setelah data dimuat. Konflik port lokal memberi pesan singkat dan opsi port lain untuk Bot 2.

## 4. Privasi dan biaya

- **Layanan pihak ketiga.** Teks, konteks terkait atau gambar dapat diproses Gemini untuk fitur AI, terjemahan dan pemindaian struk dengan persetujuan `.receipt api`. Groq memproses audio pada transkripsi dan jalur audio YouTube. CloudConvert menerima media `.compress`. iLoveAPI menerima dokumen atau foto saat opsi PDF `api` dipilih. Provider unduhan dapat menerima tautan atau identitas sumber. Hindari input pribadi tanpa izin.
- **Batas penggunaan.** Kunci yang tidak tersedia, batas harian lokal, kuota penyedia atau waktu tunggu habis dapat membuat suatu fitur gagal. `.health quota` mencatat penggunaan yang diukur bot. Saldo resmi mengikuti dashboard penyedia. `.health provider` hanya mencakup jalur dengan pengukuran. Peringkat di antara jalur setara mengikuti hasil nyata setelah minimal lima sampel per jalur. Pilihan kualitas, urutan biaya dan batas akses tetap berlaku.
- **Insiden.** Jurnal lokal menyimpan penghitung dan jejak teknis tersaring hingga 30 hari, lebih singkat saat ruang jurnal menipis. Jejak kedaluwarsa tidak ditampilkan selama pembersihan bertahap. Tanpa isi chat, identitas, URL, nama file atau respons mentah. Ekspor hanya berisi statistik kelompok.
- **Retensi data.** Bot membersihkan pengingat selesai, batal atau terlewat setelah 30 hari. Pengingat tertunda dan yang belum mendapat konfirmasi tetap tersimpan. Nama profil tanpa pembaruan selama lebih dari 180 hari dapat dihapus. Bot mempertahankan profil Owner, whitelist, serta profil yang diperlukan untuk pengingat aktif dan sesi AI. Pemetaan PN/LID tetap tersimpan. Pembersihan ini tidak mengubah isi arsip lama.
- **Penyimpanan.** Whitelist, pengaturan, audit dan pengingat dapat bertahan setelah restart serta masuk arsip. Draf dan tiket antrean dapat hilang. Jangan memasukkan kredensial atau isi percakapan asli ke laporan pengujian. Lihat [siklus hidup data](ARCHITECTURE.md#4-data-dan-siklus-hidup).

## 5. Kriteria penerimaan rilis

Gunakan Bot 2, identitas uji, data sementara dan media sintetis. Tabel ini menghubungkan skenario dengan titik awal pengujian. Keberadaan tes otomatis saja belum membuktikan hasil di perangkat penerima.

| ID | Skenario | Syarat lulus | Rujukan uji |
|---|---|---|---|
| AK-01 | Pengguna tak terdaftar, anggota, admin dan Owner mencoba aksi terbatas | Tidak ada aksi tanpa izin. Grup di luar daftar tetap senyap kecuali pendaftaran yang sah. | [Router](tests/core/router.test.ts), [grup](tests/commands/group.test.ts) |
| AK-02 | Akses grup dicabut saat ada draf, AI atau pengingat | Pekerjaan lama tidak aktif kembali saat akses diberikan ulang. Tidak ada pengingat baru ke grup yang dicabut. | [Akses grup](tests/core/group-access.test.ts), [scheduler](tests/services/tools-scheduler-auth.test.ts) |
| RD-01 | Foto GPS, QR, wajah, PDF berlapis, pilihan lintas akun dan memori terbatas | Periksa lokal, tolak akses yang tidak sesuai, verifikasi piksel dan struktur hasil sebelum kirim, hapus berkas sementara. Jika memori tidak cukup untuk pemeriksaan, beri tahu pengguna tanpa membuat draf baru. Pemeriksaan berikutnya dapat berjalan saat memori tersedia. | [Privasi](tests/commands/redact.test.ts) |
| RC-01 | Struk buram, selisih, koreksi, batas DM dan kuota | Tolak unggahan tanpa opsi api, jangan bagi atau ekspor saat selisih, hapus berkas sementara dan pisahkan draf. | [Struk](tests/commands/receipt.test.ts) |
| WR-01 | DM, tiga grup, jeda, penghapusan dan pergantian PN/LID | Pisahkan rekap, batasi akses grup, hitung unduhan lengkap sekali, hapus kontribusi dan sembunyikan identitas dari Analitik. | [Wrapped](tests/services/wrapped.test.ts) |
| AN-01 | Dua grup mengantrekan pekerjaan berat dan satu chat mengirim teks | Teks tetap diproses, giliran tersedia bagi kedua grup, antrean penuh memberi pesan. Pembatalan lintas pengguna atau chat ditolak. | [Antrean](tests/commands/media-queue.test.ts), [sumber daya](tests/services/resources.test.ts) |
| AN-02 | Tekanan naik, lalu turun ketika beberapa grup menunggu | Teks tetap berjalan, pekerjaan aktif selesai, tiket batal, kedaluwarsa atau dicabut tidak hidup kembali. Batas pulih bertahap. | [Guard](tests/services/resources.test.ts), [integrasi antrean](tests/commands/media-queue.test.ts) |
| DL-01 | Dua permintaan YouTube identik, satu dibatalkan | Pencarian bersama tidak membatalkan pelanggan lain. Tidak ada pilihan kualitas yang tertukar. | [Metadata](tests/services/youtube-metadata-queue.test.ts) |
| DL-02 | Provider lambat, album gagal sebagian atau pengiriman tidak terkonfirmasi | Gunakan cadangan bila diizinkan. Jangan menggandakan statistik atau melaporkan hasil lengkap secara keliru. | [Provider](tests/services/provider-health.test.ts), [album](tests/services/album-retries.test.ts), [kiriman](tests/services/health-delivery.test.ts) |
| DL-03 | Tiga grup meminta dokumen publik identik, lalu satu membatalkan | Satu transfer terverifikasi dapat dipakai bersama. Izin, konfirmasi dan statistik terpisah. Tautan bertanda tangan tidak digabung. | [Tautan publik](tests/commands/public-links.test.ts) |
| DL-04 | MediaFire terputus sesudah bagian 22 dari 32 | Saat dilanjutkan, ambil bagian 23. Tolak kode lintas chat, file berubah, respons Range salah atau hash berbeda. Jangan ulangi kiriman dengan konfirmasi tak pasti. | [Lanjutan MediaFire](tests/commands/public-links.test.ts) |
| MD-01 | Berkas rusak, terlalu besar, atau draf PDF di dua grup | Tolak input tidak valid dengan aman, pisahkan draf dan bersihkan file setelah pekerjaan selesai. | [Media](tests/commands/local-media.test.ts), [PDF](tests/commands/pdf.test.ts), [tautan](tests/commands/public-links.test.ts) |
| OP-01 | Backup manual dan mingguan | Verifikasi menolak arsip rusak, tabel Wrapped yang tidak lengkap dan kegagalan inisialisasi salinan sementara pada rilis terpasang. Arsip lama tanpa Wrapped tetap didukung. Setelah penyegaran token mingguan, backup manual tetap dapat memakai konfigurasi yang sama. Jika izin rclone atau unggahan gagal, arsip lokal valid dipertahankan dan DM Owner menampilkan status parsial beserta petunjuk. | [Verifikasi](tests/deploy/verify-backup.test.ts), [operasi](tests/deploy/operations.test.ts) |
| OP-02 | 100 command gagal di tiga grup, masing-masing mencoba empat provider | Satu kelompok dengan 100 insiden dan nol DM otomatis. Laporan WhatsApp hanya lewat DM Owner. Kegagalan jurnal terlihat di `.health`. | [Jurnal](tests/services/incidents.test.ts) |
| OP-03 | Operator memeriksa dashboard dengan jurnal aktif, hilang atau kedaluwarsa | ID cocok dengan DM, satu kelompok terbuka di balik 100 kelompok selesai tetap terlihat, data kosong ditandai dan heartbeat lama tidak dianggap online. Tolak penulisan dan akses API lintas situs. Pada mode Access, validasi JWT Owner di domain dan token di SSH. | [Dashboard](tests/dashboard.test.ts) |
| OP-04 | Provider awal gagal, cadangan mengirim satu file | Dua percobaan, satu permintaan sukses dan satu file. Membuka ulang dashboard tidak menambah angka. | [Tes dashboard](tests/dashboard.test.ts) |
| OP-05 | Drive gagal setelah pernah berhasil | Tampilkan kegagalan terbaru dan waktu unggahan sukses sebelumnya. Bukti pemulihan tidak berpindah ke unggahan lain. | [Tes operasional](tests/deploy/operations.test.ts) |
| OP-06 | Deploy gagal, restart biasa dan WhatsApp pulih | Hanya update sukses menandai grafik. Heartbeat lama tidak membuktikan versi aktif. API anonim terbuka, autentikasi belum siap atau respons tunnel yang keliru menggagalkan rilis. | [Updater](tests/deploy/update-bot.test.ts), [riwayat](tests/dashboard-history.test.ts) |
| OP-07 | Lonjakan RAM, jam kosong dan volume per jam timpang | Puncak dan jeda terlihat, P95 memakai gabungan durasi. Gangguan penyimpanan tidak mematikan bot. | [Riwayat](tests/dashboard-history.test.ts) |
| OP-08 | Tiga grup memakai antrean bertingkat, satu membatalkan dan bot restart | Permintaan unik, slot dan umur tunggu sesuai sumber. Tiket selesai hilang. Data lama tidak terlihat kosong. | [Monitor antrean](tests/dashboard-queues.test.ts), [integrasi](tests/commands/media-queue.test.ts) |

Untuk perubahan berat, simulasikan beberapa grup pada batas **768 MiB dan dua CPU** di Bot 2. Laporkan puncak memori, antrean, kegagalan serta median/P95 sebelum dan sesudah. Gunakan hanya tujuan dan kuota uji yang disetujui. Ikuti [prosedur rilis](DEPLOY.md#4-memperbarui-bot-1).

## 6. Batas ruang lingkup

Pembukaan akses publik tanpa kontrol, broadcast massal, eksekusi shell dari chat dan pengelakan verifikasi layanan tidak termasuk tujuan produk. Bot tidak menjamin ketersediaan semua URL, ketepatan semua jawaban AI atau pemulihan setiap pekerjaan setelah restart.

Muhayara Radar ditunda dan masuk [backlog](tasks/backlog.md#muhayara-radar).

Pemisahan tugas berat ke [VPS kedua](tasks/backlog.md#vps-kedua) ditunda. Evaluasi ulang memerlukan data beban nyata dan persetujuan Owner.

Penyusunan tujuan, pengguna, ukuran keberhasilan dan batas lingkup mengacu pada [panduan PRD Atlassian](https://www.atlassian.com/agile/product-management/requirements). Rincian fitur mengikuti repositori ini.
