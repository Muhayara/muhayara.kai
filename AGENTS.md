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
- **Alur Catatan & Riwayat (Hemat Konteks):**
  - `tasks/progress.md` → status & pekerjaan aktif saat ini (baca ini saat mulai sesi).
  - `tasks/rencana-pengembangan-muhayara-kai.md` → rencana aktif gabungan.
  - `tasks/backlog.md` → item ditunda & blueprint opsional.
  - `docs/history/INDEX.md` → **baca indeks ini dulu**; buka file bulanan (`docs/history/YYYY-MM.md`) **hanya** untuk topik yang dibutuhkan.
  - Saat pekerjaan selesai: tulis detailnya ke `docs/history/YYYY-MM.md` dan tambahkan 1 baris ringkas ke `docs/history/INDEX.md`.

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
- **Perintah VPS:** Berikan perintah **satu baris** untuk terminal SSH user (paste multi-baris sering kehilangan newline).
- **Kolaborasi Human-in-the-Loop:** Untuk langkah manual (scan QR WhatsApp, angkat admin grup, ekspor cookie browser, buat API key, pengaturan OAuth Google), langsung beri langkah praktis yang ringkas.

---

## 3. Tech Stack & Perintah Proyek
- **Runtime:** Node.js `>= 22.13.0` (ESM `"type": "module"`, `node:sqlite` WAL bawaan tanpa `node-gyp`)
- **Bahasa:** TypeScript 5 (`strict: true`, `noUncheckedIndexedAccess: true`, `module: "NodeNext"`)
- **WhatsApp Client:** `@whiskeysockets/baileys` v7 (`7.1.0`, exact pin)
- **AI SDK:** `@google/genai` (`^3.5.0`, wajib **Interactions API `v1`**, default `gemini-4-hydrogen`)
- **System Binaries & Pendukung:** `ffmpeg` (`libwebp`, `libopus`, `libx264`, `libmp3lame`), `ffprobe`, `yt-dlp`, `sharp`, Python `.venv` (`pikepdf`, `Pillow` untuk PDF), `rclone` (backup Google Drive)
- **Dependensi Inti:** `zod`, `pino`, `p-queue`, `lru-cache`, `qrcode`, `vitest`

### Perintah Penting
- `pnpm dev` — Mode development (`tsx watch --exclude './data/**' src/index.ts`)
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
1. **Access Control (`src/core/intake.ts`, `src/core/router.ts`):** `whitelist` / `self`, `markOnlineOnConnect: false`, grup non-whitelist diabaikan senyap (kecuali `.add` oleh Owner), filter anak ganda `[HD]`. *(Catatan: `permission: "owner"` tidak otomatis membatasi ke DM — command sensitif wajib menolak grup secara eksplisit seperti `.backup`.)*
2. **Downloader & Publik (`src/services/downloader/`):** `.dl`, `.tt`, `.ig`, `.yt`, `.yta`, `.play`, `.x`, `.reddit`, `.fb`, `.threads`, `.pin`, `.capcut`, `.spotify`, `.soundcloud`, `.mediafire` (split berurutan hingga 32 × 128 MiB + fallback), `.terabox`, `.ttsticker`, `.telesticker`, `.ulang`, `.mystats` + normalizer codec universal (`media-normalizer.ts`) & pool JereXD multi-akun.
3. **Media & Stiker (`src/services/media/`, `src/commands/media/`):** `.s` (default `full`), `.ssound`/`.sa`/`.sac` (batas default `30s`, `950 KB`, `24 FPS`; animasi bisu `180s`, `950 KB`, `24 FPS`), `.wm`, `.smeme`, `.ttp`, `.brat`, `.bratvid`, `.qc`/`.qct`, `.toimg`, `.tovn`, `.tomp3`, `.compress` (CloudConvert), `.hd`, `.removebg`, `.mediainfo`, `.rvo` (View-Once).
4. **AI, Tools & Grup:** `.ai`/`.aimodel` (Interactions API + IPv4 keep-alive), `.transcribe`/`.ytsummary` (Groq Whisper), `.imgprompt`, `.pdf`/`.mergepdf`/`.compresspdf` (lokal + iLoveAPI), `.qr`/`.scanqr`, `.remind`, `.calc`, `.tr`, `.antrean`, `.batal`, serta 15 command moderasi grup whitelist.
5. **Observabilitas & Operasional Azure VM:**
   - `.health` (perf, provider, resources, quota, backup, clean), `.logs`, `.logexport`, `.backup`, `.bl` (Bot #3).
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
