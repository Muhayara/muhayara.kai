# AGENTS.md — Sumber Aturan Tunggal (`Muhayara.Kai` / `wa-bot`)

> **Single Source of Truth** untuk seluruh agen AI: **Claude CLI** (prioritas saat paket Claude Pro aktif), **OpenAI Codex**, dan **Antigravity / Gemini**.  
> [GEMINI.md](GEMINI.md) hanya merujuk ke file ini agar aturan tidak pernah duplikat atau tidak sinkron.

---

## 1. Konteks Lingkungan & Status Proyek
- **Laptop pengembang:** Dual-boot **Arch Linux** (utama) dan **Windows** (cadangan kompatibilitas).
- **Server produksi:** **Azure VM** (`Ubuntu 24.04.5 LTS`, `Standard_B2ats_v2`, 2 vCPU, RAM `887 MiB` + Swap `4 GiB`, Disk `29 GB`).  
  *(Rencana HP Xiaomi ARM64 ditangguhkan karena kendala unlock bootloader — jangan rancang fitur khusus ARM64 Android kecuali diminta.)*
- **3 Instance Bot:**
  - **Bot #1 (`wa-bot.service` di Azure):** produksi (`ACCESS_MODE=whitelist`, `DM_ONLY=true`, `AUTH_STORAGE=sqlite`, `./data/`, `WA_BROWSER_PROFILE=android` untuk `.rvo`).
  - **Bot #2 (PC lokal):** untuk pengujian & pengembangan sebelum deploy di Azure & dev (`data/dev/`).
  - **Bot #3 (`wa-bot-self.service` di Azure):** pribadi (`ACCESS_MODE=self`, `DM_ONLY=false`, `AUTH_STORAGE=sqlite`, `./data-self/`, `WA_BROWSER_PROFILE=web` tanpa `.rvo` demi keamanan akun pribadi).

### Alur baca dan sinkronisasi dokumentasi

**Awal sesi.** Baca [progres aktif](tasks/progress.md) dan [indeks riwayat](docs/history/INDEX.md). Buka arsip bulanan hanya untuk topik yang relevan. Periksa `git status --short` sebelum menyunting agar pekerjaan pengguna atau agen lain tetap utuh.

**Sebelum analisis atau implementasi.** Pilih semua baris yang berlaku. Baca bagian terkait dari dokumen tersebut dan cocokkan dengan kode, tes atau skrip yang sedang dikerjakan. Untuk perubahan lintas sistem, tinjau ketiganya.

| Dokumen | Kapan wajib dibaca | Apa yang diperbarui bila berubah |
|---|---|---|
| [PRD.md](PRD.md) | Fitur, command, alias, izin, pengalaman pengguna, privasi atau batas penggunaan | Tujuan dan lingkup, katalog dan jumlah nama utama, contoh, batas, hasil sukses atau gagal serta kriteria penerimaan. Cocokkan dengan registrasi di `src/index.ts`, handler dan tes. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Alur pesan, modul, antrean, sesi, data, integrasi, keamanan atau kinerja | Tanggung jawab komponen, diagram, alur data, isolasi antarbot, siklus hidup, kapasitas dan penanganan kegagalan. Periksa implementasi di `src/core/` dan `src/services/`. |
| [DEPLOY.md](DEPLOY.md) | Instalasi, konfigurasi, dependensi, build, migrasi, systemd, sumber daya, pemantauan, backup atau pemulihan | Prasyarat, nama variabel dan nilai bawaan, perbedaan antarinstans, langkah update, verifikasi dan pemulihan. Cocokkan dengan `src/config/env.ts`, contoh env, manifest paket, `scripts/` dan `deploy/`. |

**Saat mengerjakan perubahan.** Perbarui bagian yang terdampak dalam perubahan yang sama. Contohnya, provider baru dengan API key dan batas ukuran baru memengaruhi ketiga dokumen. Perbaikan yang mengembalikan perilaku sesuai spesifikasi cukup diverifikasi bila isi dokumen tetap akurat. Jangan mengubah persyaratan untuk membenarkan bug. Laporkan perbedaan yang belum dapat dipastikan.

**Rencana aktif.** Baca [tasks/PLAN.md](tasks/PLAN.md) saat membahas prioritas atau mengerjakan fitur di dalamnya. Periksa ketergantungan dan keputusan yang masih terbuka. Nomor bab tidak menentukan prioritas. Gunakan [backlog](tasks/backlog.md) untuk ide yang ditunda.

**Batas penulisan.** Untuk tanya jawab, saran atau permintaan baca saja, jangan menulis file kecuali keluaran yang diminta secara eksplisit. Hormati pembatasan file dari pengguna, termasuk untuk catatan dan riwayat. Catat usulan hanya jika diminta atau disetujui.

**Pemeriksaan akhir**

1. Bandingkan perubahan akhir dengan ketiga cakupan di atas. Periksa juga file baru lewat `git status --short`. Selaraskan istilah, angka, contoh, tautan dan diagram yang terkait. Gunakan contoh tanpa rahasia. Jangan menjalankan operasi VPS untuk memvalidasi dokumentasi.
2. Jika status pekerjaan berubah, sesuaikan [progres aktif](tasks/progress.md). Untuk pekerjaan selesai, catat hasil dan verifikasi di `docs/history/YYYY-MM.md` serta satu baris ringkas di [indeks](docs/history/INDEX.md). Hindari menyalin seluruh spesifikasi ke riwayat.
3. Dalam laporan akhir perubahan, sebutkan singkat dokumen yang diperbarui atau alasan tidak diperlukan. Jika ada pembaruan yang tertunda karena batas izin atau bukti belum cukup, sebutkan bagian yang masih perlu diselaraskan.

---

## 2. Gaya Komunikasi & Alur Kerja Wajib
- **Bahasa:** Selalu jawab dalam **Bahasa Indonesia** yang ringkas, teknis, dan langsung ke inti.
- **Verifikasi Wajib Sebelum Selesai:** Setiap perubahan kode/konfigurasi wajib lolos pemeriksaan berikut dengan `0` error (laporkan hasilnya secara jujur; jika hanya mengubah dokumen markdown, sebutkan secara transparan):
  1. `pnpm install` *(hanya jika `package.json` berubah)*
  2. `pnpm typecheck` (`tsc --noEmit`)
  3. `pnpm test` (`vitest run`)
  4. `pnpm build` (`tsc -p tsconfig.build.json`)
  5. `git status --short` *(pastikan `.env` dan `data/` tidak ikut ter-stage)*
- **Wajib Saran Commit:** Di akhir respons yang mengubah file, selalu sertakan saran perintah `git add` & `git commit` berformat **Conventional Commits** (jangan commit/push otomatis tanpa diminta).
- **Update Bot 1.** AI menjalankan seluruh proses pnpm di laptop, termasuk build akhir sesudah perubahan sumber. Sertakan `release.json` dalam saran git add jika berubah. Dilarang mengandalkan build di VPS. Jika dependensi runtime berubah, siapkan rencana penyelarasan paket saat mengerjakan fitur dan laporkan jika belum terselesaikan. Operator cukup add, commit, push, `ssh muhayara-vm` dan `update wa-bot`. Izin tulis VPS berlaku hanya untuk permintaan yang secara eksplisit memberikannya.
- **Kompatibilitas rollback.** Bila rilis membuat data atau sesi tidak bisa dipakai build lama, naikkan angka di [deploy/rollback-generation](deploy/rollback-generation) dan dokumentasikan migrasi serta pemulihan manual di [DEPLOY.md](DEPLOY.md#rollback-otomatis). Uji SQLite sintetis tidak menjamin semua perubahan data kompatibel. Pertahankan aturan persetujuan untuk perubahan skema yang memutus kompatibilitas.
- **Perintah VPS:** Berikan perintah **satu baris** untuk terminal SSH user (paste multi-baris sering kehilangan newline).
- **Kolaborasi Human-in-the-Loop:** Untuk langkah manual (scan QR WhatsApp, angkat admin grup, ekspor cookie browser, buat API key, pengaturan OAuth Google), langsung beri langkah praktis yang ringkas.

---

## 3. Tech Stack & Perintah Proyek
- **Runtime:** Node.js `>= 22.13.0` (ESM `"type": "module"`, `node:sqlite` WAL bawaan tanpa `node-gyp`)
- **Bahasa:** TypeScript 5 (`strict: true`, `noUncheckedIndexedAccess: true`, `module: "NodeNext"`)
- **WhatsApp Client:** `@whiskeysockets/baileys` v7 (`7.1.0`, exact pin)
- **AI SDK:** `@google/genai` (`^3.5.0`, wajib **Interactions API `v1`**, default `gemini-4-hydrogen`)
- **System Binaries & Pendukung:** `ffmpeg` (`libwebp`, `libopus`, `libx264`, `libmp3lame`), `ffprobe`, `yt-dlp`, `sharp`, Python `.venv` (`pikepdf`, `Pillow` untuk PDF, `pypdfium2` dan `opencv-python-headless` untuk `.redact`), Tesseract dengan `eng` untuk OCR lokal `.redact`, `rclone` (backup Google Drive)
- **Dependensi Inti:** `zod`, `pino`, `p-queue`, `lru-cache`, `qrcode`, `vitest`

### Perintah Penting
- `pnpm dev` — Menu interaktif di `scripts/dev.sh`. Mode bot memakai `tsx watch`, pilihan 3 membuka dashboard Bot 2, pilihan 4 menjalankan tunnel SSH Bot 1. Tanpa TTY, bot biasa tetap menjadi bawaan.
- `pnpm typecheck` — Pemeriksaan tipe TypeScript (`tsc --noEmit`)
- `pnpm test` — Jalankan seluruh test suite (`vitest run`)
- `pnpm build` — Kompilasi produksi ke `dist/` (`node scripts/build.mjs` / `tsc -p tsconfig.build.json`)
- `pnpm start` — Jalankan build produksi (`node --disable-warning=ExperimentalWarning dist/index.js`)
- `pnpm auth:migrate` — Migrasi sesi `data/auth/` ke `data/auth.db` (`SqliteAuthProvider`)

---

## 4. Arsitektur & Konvensi Kode
- **1 Command = 1 File:** Letakkan di `src/commands/<kategori>/<nama>.ts` (`general`, `owner`, `downloader`, `media`, `ai`, `group`, `tools`) dan daftarkan lewat `CommandRegistry` di `src/index.ts`.
- **ESM Ketat (`NodeNext`):** Semua relative import wajib memakai ekstensi `.js`.
- **Isolasi `WASocket`:** Jangan mengekspos `WASocket` mentah ke command. Command hanya menerima `BotContext`; semua pengiriman teks/media/reaksi/sound sticker melewati antrean `Sender` (`src/core/sender.ts`).
- **Dual Identity Baileys v7 (`PN` + `LID`):** Selalu dukung `@s.whatsapp.net` maupun `@lid` via `src/utils/jid.ts` dan tabel `jid_mappings`.
- **Auth Storage (`AUTH_STORAGE=file|sqlite`):**
  - Default dev lokal: `file` (`./data/auth`) atau `sqlite` terpisah per bot.
  - Produksi Azure VM: `sqlite` (`./data/auth.db` untuk Bot #1, `./data-self/auth.db` untuk Bot #3 — terpisah dari `bot.db`).
  - Baileys v7 QR companion login meninggalkan `creds.registered === false` walau `creds.me`/`creds.account` terisi — gunakan `hasEstablishedWaSession(creds)`.
- **Isolasi Test SQLite:** Semua test SQLite wajib memakai `:memory:` atau direktori sementara `os.tmpdir()` dan dibersihkan di blok `finally`.

---

## 5. Subsistem Aktif & File Operasional
Gunakan bagian ini sebagai peta singkat. Rujuk [katalog fitur](PRD.md#3-katalog-fitur), [alur runtime](ARCHITECTURE.md#2-perjalanan-sebuah-pesan) dan [prosedur rilis](DEPLOY.md#4-memperbarui-bot-1) untuk rincian. Jika ringkasan ini ikut terdampak, selaraskan juga.

1. **Access Control (`src/core/intake.ts`, `src/core/router.ts`):** `whitelist` / `self`, `markOnlineOnConnect: false`, grup non-whitelist diabaikan senyap (kecuali `.add` oleh Owner), filter anak ganda `[HD]`. *(Catatan: `permission: "owner"` tidak otomatis membatasi ke DM — command sensitif wajib menolak grup secara eksplisit seperti `.backup`.)*
2. **Downloader & Publik (`src/services/downloader/`):** `.dl`, `.tt`, `.ig`, `.yt`, `.yta`, `.play`, `.x`, `.reddit`, `.fb`, `.threads`, `.pin`, `.capcut`, `.spotify`, `.soundcloud`, `.mediafire` (split berurutan hingga 32 × 128 MiB, tiket lanjut 15 menit, penggabungan permintaan file tunggal terverifikasi dan fallback adaptif), `.terabox`, `.ttsticker`, `.telesticker`, `.ulang`, `.mystats` + normalizer codec universal (`media-normalizer.ts`) & pool JereXD multi-akun.
3. **Media & Stiker (`src/services/media/`, `src/commands/media/`):** `.s` (default `full`), `.ssound`/`.sa`/`.sac` (batas default `30s`, `950 KB`, `24 FPS`; animasi bisu `180s`, `950 KB`, `24 FPS`), `.wm`, `.smeme`, `.ttp`, `.brat`, `.bratvid`, `.qc`/`.qct`, `.toimg`, `.tovn`, `.tomp3`, `.compress` (CloudConvert), `.hd`, `.removebg`, `.mediainfo`, `.rvo` (View-Once).
4. **AI, Tools & Grup:** `.ai`/`.aimodel` (Interactions API + IPv4 keep-alive), `.transcribe`/`.ytsummary` (Groq Whisper), `.imgprompt`, [`.redact`](PRD.md#menyamarkan-data-pribadi) (DM, pemrosesan lokal, di luar mode self), [`.receipt`](PRD.md#membaca-struk) (DM, Gemini hanya dengan opsi api, di luar mode self), `.pdf`/`.mergepdf`/`.compresspdf` (lokal + iLoveAPI), `.qr`/`.scanqr`, `.remind`, `.calc`, `.tr`, `.antrean`, `.batal`, serta 15 command moderasi grup whitelist.
5. **Observabilitas & Operasional Azure VM:**
   - [Dashboard web](DEPLOY.md#dashboard-web-opsional) opsional di `src/dashboard/` dan `dashboard/`. Jalankan terpisah dari bot, hanya baca pada loopback. Bot 2 memakai port 3848 atau `DASHBOARD_PORT` lokal. Port 3847 untuk Bot 1 melalui SSH. Gunakan folder sementara dan simulasi SSH saat pengujian. Periksa tampilan, kontrak heartbeat dan batas unit `wa-bot-dashboard.service` bila terkait.
   - [Wrapped dan Analitik](ARCHITECTURE.md#wrapped-dan-analitik) di luar mode self. Rekap pribadi di DM, rekap grup agregat untuk admin atau Owner, dashboard tanpa identitas. Pertahankan pilihan jeda, penghapusan dan isolasi grup.
   - `.health` (khusus DM Owner, termasuk alias dan opsi perf, provider, resources, quota, backup, clean), `.errors` (DM Owner di luar mode self, jurnal terpisah di `diagnostics/incidents.db`), `.logs`, `.logexport`, `.backup`, `.bl` (Bot #3).
   - Unit systemd & skrip nyata: `deploy/systemd/wa-bot.service`, `deploy/systemd/wa-bot-self.service`, `deploy/journald/wa-bot-journal.conf`, `scripts/update-bot.sh`, `scripts/backup-db.sh`, `scripts/verify-backup.mjs`, `scripts/heartbeat.sh`, `scripts/maintain-server.sh`, `scripts/check-secrets.mjs`. *(File `deploy/chroot/run-wabot.sh` dipertahankan hanya sebagai arsip.)*

---

## 6. Jebakan Teknis Penting (Known Gotchas)
- **Baileys `proto.Message.prototype`:** Properti seperti `protocolMessage = null` dan `conversation = ""` ada di *prototype*. Jangan memakai `"field" in msg`; cek nilai nyata (`msg.protocolMessage != null`, `conversation.length > 0`, atau `Object.prototype.hasOwnProperty.call(...)`).
- **Gemini Interactions API (`@google/genai >= 3.5.0`):** Dilarang memakai API lawas `generateContent`/`chats.create`, parameter deprecated (`temperature`, `top_p`, `top_k`, `thinking_budget`), atau model deprecated (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`).
- **Manajemen Memori Azure VM (`887 MiB` RAM):** Streaming media selalu ke `data/tmp/` dan bersihkan di blok `finally`; perhatikan total `MemoryMax` (`wa-bot` 768M + `wa-bot-self` 512M) melebihi RAM fisik.
- **LRUCache `dispose` pada Draft 2-Langkah:** Tandai `draft.consumed = true` sebelum `draftStore.delete(...)` agar callback `dispose` tidak menghapus file sementara yang sedang diproses.

---

## 7. Batasan Keamanan & Anti-Ban (Zero-Trust)
- **Selalu:** Validasi input eksternal dengan `zod`; isolasi error per command; sanitasi log/audit.
- **Tanya User Dulu:** Sebelum menambah dependensi npm baru, mengubah skema tabel SQLite secara *breaking*, atau mengubah perilaku command publik yang sudah mapan.
- **Dilarang Permanen:**
  - Commit `.env`, `data/`, `data-self/`, atau mencetak API key/token/nomor telepon/JID asli ke log, docs, atau output.
  - Menambahkan `/broadcast` massal, `eval()`, `new Function()`, atau eksekusi shell bebas (`exec`) dari input chat.
  - Menampilkan sisa kapasitas disk/storage host pada `.info`.
  - Mengambil URL eksternal tanpa melewati `url-guard.ts` (proteksi anti-SSRF pada setiap redirect).
  - Mengotomatisasi/melewati CAPTCHA atau verifikasi Cloudflare challenge.
