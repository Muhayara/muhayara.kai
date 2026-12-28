# Rencana pengembangan aktif Muhayara.Kai

**Acuan perencanaan untuk semua agen AI.** Dokumen ini menggabungkan dua rancangan pada 27 Desember 2026. Lihat [progres](progress.md) untuk pekerjaan berjalan, [PRD](../PRD.md) untuk fitur aktif dan [backlog](backlog.md) untuk ide yang ditunda.

Dokumen ini hanya memuat pekerjaan yang masih dipertimbangkan atau belum selesai. Hasil implementasi dan pengujian ada di [riwayat](../docs/history/INDEX.md). Lihat [ketergantungan](#ketergantungan) dan [keputusan terbuka](#yang-belum-diputuskan) sebelum memilih pekerjaan.

## Keputusan dan batasan

| Hal | Ketetapan |
|---|---|
| Tempat fitur baru | Bot #1 saja. Bot 2 di PC tetap untuk pengujian, Bot #3 di luar rencana ini |
| Cara mengecek bot | Dashboard Owner lewat Cloudflare Access, DM WhatsApp dan SSH dari laptop ke VPS |
| VPS (dari rencana Antigravity) | 2 vCPU, RAM 887 MiB, swap 4 GiB, disk 29 GB |

Ikuti [aturan proyek](../AGENTS.md), termasuk izin untuk dependensi atau perubahan skema yang tidak kompatibel, isolasi Bot 2 dan pengujian dengan data sintetis. Cocokkan kondisi kode dengan [arsitektur](../ARCHITECTURE.md) dan implementasi saat mulai bekerja.

### Peta fitur

| Kelompok | Fitur |
|---|---|
| Infrastruktur | VPS kedua |

## VPS kedua

Hanya bila pengukuran menunjukkan perlu kapasitas tambahan.

| VPS A | VPS B |
|---|---|
| Sesi WhatsApp, whitelist, router, SQLite utama, antrean, konfirmasi kirim | Baca metadata, OCR pilihan, tugas berat |
| Otorisasi sebelum mulai dan sebelum kirim | Jenis tugas, waktu, RAM, dan ukuran dibatasi |
| Pemilik status akhir dan statistik | Mengembalikan hasil dengan ID tugas, tanpa sesi WhatsApp |

- Kanal privat terautentikasi, ID tugas unik, masa berlaku, pembatalan, pembersihan file.
- B mati: A tetap melayani perintah ringan. A mati: B tidak otomatis mengambil alih.
- Jika tujuannya ketersediaan: A aktif, B cadangan dengan pemulihan teruji, satu penulis database, proses lama dipastikan berhenti. Jangan berbagi SQLite aktif atau menjalankan sesi yang sama dua kali.
- Hitung lalu lintas antarserver. ZIP 3,88 GiB yang diunduh di B menambah sekitar 3,88 GiB transfer ke A sebelum unggah ke WhatsApp.

## Ketergantungan

Ini bukan jadwal. Gunakan untuk melihat apa yang ikut dikerjakan saat memilih satu fitur.

| Fitur | Butuh lebih dulu | Bisa berdiri sendiri |
|---|---|---|
| VPS kedua | Data beban nyata | Tidak |

**Sebelum fitur mana pun jalan di VPS:** ukur RAM, puncak swap, dan disk kosong saat beban ramai. Batas `MemoryMax` (768M bot utama, 512M Bot #3 di berkas unit repo, ditambah 96M dashboard) melebihi RAM fisik. Itu batas atas, bukan pemakaian, tetapi tetap perlu diawasi.

## Yang belum diputuskan

Apakah VPS kedua diperlukan untuk kapasitas, pemulihan, atau nomor lain?
