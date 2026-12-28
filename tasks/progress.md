# Status & Progres Aktif (`tasks/progress.md`)

> Ringkasan cepat untuk **Claude CLI**, **Codex**, dan **Antigravity**.  
> [Rencana aktif](PLAN.md) · [Backlog](backlog.md) · [Indeks riwayat](../docs/history/INDEX.md)

---

## Lingkungan & Deployment Saat Ini
- **Laptop pengembang:** Dual-boot **Arch Linux** (utama) + **Windows** (cadangan kompatibilitas).
- **AI Agent utama:** Claude CLI (prioritas saat paket Claude Pro aktif), Codex, Antigravity.
- **Server produksi:** **Azure VM** (`Ubuntu 24.04.5 LTS`, `Standard_B2ats_v2`, 2 vCPU, RAM `887 MiB` + Swap `4 GiB`, Disk `29 GB`).  
  *(Catatan: rencana HP Android Xiaomi ARM64 sebagai server ditangguhkan/kemungkinan besar batal karena kendala unlock bootloader.)*
- **Instance bot:**
  - **Bot #1 (`wa-bot.service` di Azure):** produksi, `ACCESS_MODE=whitelist`, `DM_ONLY=true`, `WA_BROWSER_PROFILE=android` (untuk `.rvo`).
  - **Bot #2 (PC lokal):** untuk pengujian & pengembangan sebelum deploy di Azure (`data/dev/`).
  - **Bot #3 (`wa-bot-self.service` di Azure):** pribadi, `ACCESS_MODE=self`, `DM_ONLY=false`, `WA_BROWSER_PROFILE=web` (tanpa `.rvo` demi keamanan akun pribadi).

## Posisi Kode & Git
- **Pemeriksaan 28 Desember 2026.** Sebelum penggantian nama rencana, `main` lokal dan remote `origin/main` sama-sama menunjuk ke `5365c0b`, termasuk perubahan MediaFire `0d079df` dan tiga dokumen utama. Untuk posisi terkini gunakan `git status --short --branch` dan `git ls-remote origin refs/heads/main`.
- **VPS.** Pemeriksaan 28 Desember pada `ad3366e`. Bot 1 dan dashboard aktif. Pintasan `update wa-bot` sudah diuji tanpa restart pada versi yang sama.
- **Tindak lanjut MediaFire.** [Uji ZIP 4,16 GB](../docs/history/2026-12.md#cadangan-tambahan-mediafire-setelah-prexzy) masih gagal memperoleh URL unduhan. Beberapa provider berhasil pada file pembanding.

## Pekerjaan dokumentasi yang selesai
- [x] Merapikan struktur `tasks/` dan `docs/history/` (memecah `tasks/notes.md` ke arsip bulanan + `INDEX.md`).
- [x] Menyelaraskan `AGENTS.md` & `GEMINI.md` (sumber tunggal di `AGENTS.md`, target Azure VM, hapus referensi mati `docs/ARM64-DEPLOY.md`).
- [x] Memutuskan `docs/` dan `tasks/` tetap dilacak di Git (Opsi A — setelah dipastikan bebas rahasia/data sensitif).
- [x] [Arsitektur](../ARCHITECTURE.md), [spesifikasi produk](../PRD.md) dan [panduan deploy](../DEPLOY.md) tersedia. Ikuti [alur sinkronisasi dokumentasi](../AGENTS.md#alur-baca-dan-sinkronisasi-dokumentasi) saat melakukan perubahan.

## Prioritas 53 dan 54

- ID dan status akhir per eksekusi serta jurnal insiden `.errors` sudah diterapkan lokal. Uji Bot 2 memakai tiga grup sintetis dan transport simulasi. Belum di-deploy ke VPS.
- Laporan hanya untuk DM Owner di luar mode self. Cek `.health` untuk status penulisan jurnal. [Hasil pengujian](../docs/history/2026-12.md#prioritas-53-dan-54).

## Prioritas 55

[Downloader generasi kedua](../docs/history/2026-12.md#prioritas-55-downloader-generasi-kedua) sudah diterapkan lokal setelah commit `dfca439`. Cakupannya meliputi peringkat jalur setara, transfer publik MediaFire terverifikasi, progres `.antrean` serta tiket lanjut per pengirim dan chat. [Uji Bot 2 dengan tiga grup](../docs/history/2026-12.md#prioritas-55-downloader-generasi-kedua) memakai provider dan WhatsApp simulasi. Belum di-deploy. Hasil sintetis tidak membuktikan ketersediaan tautan MediaFire lama.

## Dashboard web

Owner mengonfirmasi [login tunggal Cloudflare Access](../DEPLOY.md#login-owner-melalui-cloudflare-access) di Bot 1. [Pusat insiden](../docs/history/2026-12.md#pusat-insiden-dashboard) sudah di-commit pada `695469d`. Provider Monitor dan Backup Monitor sudah di-commit pada `55ec7fa`. [Riwayat rilis dan grafik performa](../docs/history/2026-12.md#riwayat-rilis-dan-grafik-performa) sudah di-commit pada `9b2b115`. Pemasangan pertama bisa belum masuk riwayat karena updater lama yang berjalan. [Monitor antrean](../docs/history/2026-12.md#monitor-antrean-dashboard) sudah di-commit pada `bf91146`. Keempat tahap dashboard bagian C sudah diterapkan lokal. Belum ada verifikasi tahap keempat di VPS. [Pengujian tahap kedua](../docs/history/2026-12.md#pemantauan-provider-dan-backup). Salinan maintenance milik root cocok saat audit Drive. Uji Bot 2 menggunakan tiga grup sintetis. [Hasil uji dan batas pengukuran](../docs/history/2026-12.md#pusat-insiden-dashboard). [Panduan perbaikan keyring MySQL](../DEPLOY.md#memperbaiki-expkeysig-mysql-pada-ubuntu-noble) sudah tersedia. VPS hanya dibaca.

[Dashboard hanya baca](../DEPLOY.md#dashboard-web-opsional) tersedia di Bot 1 dan Bot 2. Menu `pnpm dev` menyediakan dashboard lokal Bot 2 di 3848 (pilihan 3) dan tunnel SSH Bot 1 di 3847 (pilihan 4) dalam dua terminal. Mode demo dihapus. [Hasil uji](../docs/history/2026-12.md#dua-dashboard-bersamaan).

## Stiker Brat

Brat statis dan animasi mempertahankan kata pendek dan membagi kata terlalu lebar ke baris lanjutan. [Uji lokal](../docs/history/2026-12.md#baris-lanjutan-brat).

## Menu WhatsApp

[Statistik unduhan pribadi](../PRD.md#statistik-unduhan-pribadi) memakai grafik 20 segmen untuk tiga platform teratas dan 10 segmen untuk sisanya.

[Informasi bot](../PRD.md#informasi-bot) memakai sapaan yang sama dengan menu dan bar persentase untuk RAM serta heap.

[Menu ringkas](../PRD.md#menu-whatsapp) dengan sapaan WIB, kutipan informasi, judul monospace dan spasi lebar antarperintah tersedia di build lokal. [Simulasi DM dan grup](../docs/history/2026-12.md#menu-whatsapp).

## Privasi dokumen

[`.redact`](../PRD.md#menyamarkan-data-pribadi) tersedia di Bot 2 untuk JPEG, PNG dan PDF di DM. Pemeriksaan, OCR dan verifikasi hasil berjalan lokal. [Uji sintetis](../docs/history/2026-12.md#privasi-dokumen). Belum diterapkan ke VPS. Siapkan [paket Python dan Tesseract](../DEPLOY.md) sebelum pemakaian di Bot 1.

## Struk di DM

[`.receipt`](../PRD.md#membaca-struk) tersedia lokal di Bot 2. Pembacaan foto melalui Gemini dengan opsi `api`, koreksi dan pembagian tanpa permintaan tambahan. [Uji struk sintetis](../docs/history/2026-12.md#struk-di-dm). Belum diterapkan ke VPS.

## Wrapped dan Analitik

[Rekap pribadi dan grup](../PRD.md#3-katalog-fitur) dan tab Analitik tersedia lokal di Bot 2. Data mulai terkumpul sejak aktivasi, tanpa rekonstruksi statistik lama. [Pengujian lokal](../docs/history/2026-12.md#wrapped-dan-analitik). Belum diterapkan ke VPS.

## Backup Google Drive

Penyimpanan pribadi Drive dan Vault dibatalkan. Backup rclone tetap terpisah. Pada [audit sebelumnya](../docs/history/2026-12.md#fondasi-drive), salinan dari update cocok dengan arsip lokal dan terbaca di RAM. Periksa hasil manual dan mingguan berikutnya serta status publikasi OAuth.

## Update Bot 1

[Update Bot 1](../DEPLOY.md#4-memperbarui-bot-1) memakai `release.json` hasil build laptop. Setelah push, gunakan `ssh muhayara-vm` dan `update wa-bot`. Updater transisi sudah terpasang. Paket pertama sudah tersedia di commit d670687.

[Muhayara Radar](backlog.md#muhayara-radar) ditunda. Rencana koleksi stiker dibatalkan. Lihat [VPS kedua](PLAN.md#vps-kedua) dan [keputusan terbuka](PLAN.md#yang-belum-diputuskan).
