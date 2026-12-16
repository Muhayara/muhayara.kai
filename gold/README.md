# Gold untuk WhatsApp

Bot mengirim tautan referral hanya ke **Info AI** di komunitas **Muhayara Corp**.
Threads adalah sumber utama dan Bluesky berjalan paralel sebagai sumber kedua.
Nama platform tidak muncul di pesan. Tautan baru dari satu pemindaian dikirim
langsung dalam urutan penemuan, maksimal sepuluh tautan unik per pesan.
Tidak ada waktu tunggu untuk mengumpulkan hasil dari pemindaian lain.

```text
*Referral Claude*
https://claude.ai/referral/GoldTest_1234
https://claude.ai/referral/GoldTest_5678
```

## Menjalankan dari root wa-bot

Gunakan Linux dengan Python 3.11+ dan pengguna OS yang sama untuk bot dan
pemantau. Tidak ada dependensi pada folder Gold Telegram. Siapkan sekali
untuk setiap instalasi baru.

```bash
python3 -m venv gold/.venv
gold/.venv/bin/python -m pip install -r requirements.txt
gold/.venv/bin/python -m playwright install chromium
```

1. Isi `GOLD_SOCKET` dengan path absolut di direktori privat mode 0700, serta
   `GOLD_GROUP_JID` dan `GOLD_COMMUNITY_JID` di `.env` root. Jangan gunakan
   socket yang sama untuk dua instans bot. Biarkan `GOLD_SOCKET` kosong untuk
   menonaktifkan integrasi.
2. Mulai Bot 2 dengan `pnpm dev` di PC. Di terminal kedua jalankan
   `bash gold/menu.sh`. Menu 6 memeriksa kesiapan kedua sumber dan menampilkan
   pratinjau lokal tanpa memulai pemantauan atau mengirim pesan.
3. Hentikan pemantau Threads sebelum memilih 7. Jika Brave terpasang, Gold
   membuka Brave biasa dengan profil khusus. Login Instagram di tab Instagram,
   kemudian pilih Lanjutkan dengan Instagram di tab Threads. Bila tab Threads
   masih memuat, muat ulang setelah login Instagram selesai. Setelah beranda
   Threads terbuka, tutup semua jendela khusus Gold dan tunggu verifikasi di
   terminal. Profil Brave dipakai pemantau setelah lolos verifikasi. Profil
   Chromium lama tetap terpisah. Tanpa Brave, Gold memakai Chromium Playwright.
   Bluesky tidak memerlukan login.
4. Menu 1 memulai kedua sumber. Pilih 2 untuk Threads saja atau 3 untuk
   Bluesky saja. Saat pemantauan berjalan, temuan baru dapat memicu pesan
   nyata ke grup. Gunakan Ctrl+C untuk berhenti.

## Pemeriksaan sebelum mulai

Menu 1–3 menjalankan pemeriksaan otomatis untuk sumber yang dipilih. Kamu
bisa langsung memilih sumber tanpa membuka menu 6 terlebih dahulu. Pemeriksaan
memastikan socket privat milik pengguna bot, WhatsApp terhubung, dan grup
Info AI terhubung ke komunitas Muhayara Corp. Bot memverifikasi tujuan lewat
`GET /health`. Menu 6 juga mengambil contoh pesan lewat `GET /preview`.

Gold mengunci tiap sumber selama pemantauan. Jika sumber sudah aktif,
hentikan dengan Ctrl+C di terminal asal. Untuk Threads, pemeriksaan lokal
memastikan profil tersedia dan bebas dipakai. Status login diperiksa saat
browser pemantau terbuka, sebelum pemindaian pertama. Jika login gagal,
gunakan menu 7. Menu 3 bisa digunakan tanpa profil Threads.

Setelah laptop bangun dari tidur, pemantau memeriksa ulang koneksi dan
tujuan grup sebelum putaran berikutnya. Jika bot belum siap, Gold mencoba
lagi setelah 2 detik lalu memperpanjang jeda hingga 30 detik. Threads juga
memeriksa ulang sesi. Gold hanya berjalan saat dimulai secara manual.

## Kecepatan dan konfirmasi

Threads memproses GraphQL dan data `searchResults` dalam respons HTML Recent
segera setelah data tersedia. Setiap postingan tetap melewati filter umur
dan deduplikasi. Pemantau juga memeriksa tab Recent dan menggulir halaman
pada putaran pertama, setiap kelipatan lima, saat ada temuan baru, saat
data tidak lengkap, dan selama pemulihan setelah gangguan.
Threads dan Bluesky berjalan sebagai proses terpisah.

Saat sumber sehat, jeda awal pemindaian ke awal berikutnya ditargetkan
3 detik untuk Threads dan 5 detik untuk Bluesky, dengan tambahan acak 0–300 ms.
Atur `POLL_INTERVAL` di `threads/config.py` atau `bluesky/config.py`.
Pemindaian tidak bertumpuk. Setelah pemindaian lambat ada jeda minimum 0,5
detik. Kegagalan beruntun memperpanjang jeda hingga 120 detik. Batas waktu
`Retry-After` yang lebih panjang tetap dihormati.

Log “Umur postingan saat ditemukan” mengukur selisih jam PC dan waktu terbit
jika tersedia, sebelum pengiriman ke WhatsApp. Metrik ini mencakup keterlambatan
indeks platform dan bergantung pada keakuratan waktu terbit serta jam PC.
Hasil yang ditemukan saat pertama kali memulai pemantau bisa sudah lama terbit.

Saat Gold dikonfigurasi dan WhatsApp tersambung, bot menyiapkan metadata
serta cache perangkat grup terverifikasi. Persiapan diulang sekitar lima menit
sekali. Kegagalan persiapan memakai jalur pengiriman biasa. Di log bot,
`queueMs` mengukur antrean, `sendMs` mengukur pemanggilan Baileys hingga
pengiriman selesai, `ackWaitMs` mengukur sisa waktu menunggu konfirmasi.
Angka dibulatkan per tahap. Log Python juga mencakup perjalanan ke bot lokal.

Peringatan login Threads tanpa tautan masuk ke DM Owner pertama.
Status NOTIFIED berarti ACK dari server WhatsApp sudah diterima. Status itu
tidak membuktikan pesan sudah muncul di perangkat anggota. Setelah kegagalan
pengiriman, tautan dapat dicoba lagi pada pemindaian berikutnya. ACK yang
hilang dapat menyebabkan pengiriman berulang.

## Tes lokal

```bash
gold/.venv/bin/python gold/test_gold.py
pnpm test tests/services/gold.test.ts
```

Tes memakai data sintetis dan simulasi pengiriman. Profil browser, riwayat,
log, tangkapan layar, lingkungan Python dan konfigurasi rahasia tetap lokal.

## Menambah sumber

Tambahkan pemantau dalam subfolder sendiri lalu daftarkan skrip di daftar
`SOURCES` pada `preflight.py` dan opsi pemanggilnya di `menu.sh`. Gunakan `dispatch_referrals` dari
`whatsapp_notifier.py` untuk mengirim daftar URL kanonis dan tunggu hasil per
tautan. Tandai selesai hanya saat menerima `notified` atau `duplicate`.
Sumber tidak boleh menentukan penerima. Untuk permintaan API baru, gunakan
endpoint tetap dengan validasi Zod dan pemeriksaan URL di bot.
