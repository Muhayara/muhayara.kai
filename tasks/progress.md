# Status & Progres Aktif (`tasks/progress.md`)

> Ringkasan cepat untuk **Claude CLI**, **Codex**, dan **Antigravity**.  
> Riwayat selesai dipindahkan ke [`../docs/history/INDEX.md`](../docs/history/INDEX.md). Rencana besar ada di [`rencana-pengembangan-muhayara-kai.md`](rencana-pengembangan-muhayara-kai.md).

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
- **Lokal (`main`):** commit terbaru `0d079df` (*ahead 1* dari `origin/main` — belum di-push/di-pull ke VPS).
- **VPS (`muhayara-vm`):** berada di `f32e7bd` (`main...origin/main`).
- **Tindak lanjut tertunda:** `.mediafire` untuk file ZIP 4,16 GB masih terhalang challenge Cloudflare di halaman MediaFire dan kegagalan semua resolver publik; fokus kini bergeser ke penataan repo & rencana pengembangan berikutnya.

## Sedang Dikerjakan
- [x] Merapikan struktur `tasks/` dan `docs/history/` (memecah `tasks/notes.md` ke arsip bulanan + `INDEX.md`).
- [x] Menyelaraskan `AGENTS.md` & `GEMINI.md` (sumber tunggal di `AGENTS.md`, target Azure VM, hapus referensi mati `docs/ARM64-DEPLOY.md`).
- [x] Memutuskan `docs/` dan `tasks/` tetap dilacak di Git (Opsi A — setelah dipastikan bebas rahasia/data sensitif).
- [x] [Arsitektur](../ARCHITECTURE.md), [spesifikasi produk](../PRD.md) dan [panduan deploy](../DEPLOY.md) tersedia. Ikuti [alur sinkronisasi dokumentasi](../AGENTS.md#alur-baca-dan-sinkronisasi-dokumentasi) saat melakukan perubahan.

## Rencana Aktif Berikutnya (Menunggu Pilihan Prioritas)
Detail lengkap ada di [`rencana-pengembangan-muhayara-kai.md`](rencana-pengembangan-muhayara-kai.md):
1. Push / putuskan nasib commit `0d079df` + verifikasi `.backup` dan `rclone config redacted gdrive:`.
2. Fondasi bersama: helper konfirmasi 2 langkah, guard DM-only owner, dan audit antrean penuh di router.
3. `.errors` (kotak masuk insiden di DM Owner).
4. `.drive` (manajemen Google Drive via `rclone`, root terkunci `Bot-Storage`).
5. `.vault` / cermin backup Telegram terenkripsi (`age`/`gpg`).
6. Dashboard web mini read-only (bind `127.0.0.1`, akses lewat SSH port-forward).
