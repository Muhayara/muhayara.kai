# AGENTS.md — Panduan Kerja Codex & Agen AI (`Muhayara.Kai` / `wa-bot`)

> File ini dibaca otomatis oleh **OpenAI Codex** (Codex CLI, Codex App, Codex Extension, & Codex Cloud) serta agen AI lain yang mendukung standar `AGENTS.md`. Selaraskan perubahan aturan proyek dengan [GEMINI.md](GEMINI.md) dan catat rencana/progres di [tasks/notes.md](tasks/notes.md).

---

## 1. Gaya Komunikasi & Alur Kerja Wajib
- **Bahasa:** Selalu jawab user dalam **Bahasa Indonesia** yang ringkas, teknis, dan langsung ke inti.
- **Verifikasi Wajib Sebelum Selesai:** Setiap perubahan kode/konfigurasi **WAJIB** lolos seluruh pemeriksaan berikut dengan `0` error sebelum menyatakan tugas selesai (dan laporkan hasilnya secara jujur):
  1. `pnpm install` *(hanya jika `package.json` berubah)*
  2. `pnpm typecheck` (`tsc --noEmit`)
  3. `pnpm test` (`vitest run`)
  4. `pnpm build` (`tsc -p tsconfig.build.json`)
  5. `git status --short` *(pastikan `.env` dan `data/` tidak ikut ter-stage)*
- **Wajib Saran Commit:** Di akhir setiap respons yang mengubah file, selalu sertakan saran perintah `git add` & `git commit` berformat **Conventional Commits**.
- **Kolaborasi Human-in-the-Loop:** Jika suatu langkah hanya bisa dilakukan secara manual oleh manusia (mis. scan QR WhatsApp, mengangkat bot menjadi admin grup di HP, ekspor cookie browser `ig_cookies.txt`, pengaturan privasi Komunitas WA, pembuatan API key eksternal, atau konfigurasi root/ACC di HP fisik), **segera beritahu user dengan langkah praktis** agar pengembangan tidak terhambat.
- **Catatan Rencana:** Catat rencana fitur baru atau fitur yang ditunda di `tasks/notes.md`.

---

## 2. Tech Stack & Perintah Proyek
- **Runtime:** Node.js `>= 22.13.0` (ESM `"type": "module"`, `node:sqlite` WAL bawaan tanpa `node-gyp` / native C++ addons)
- **Bahasa:** TypeScript 5 (`strict: true`, `noUncheckedIndexedAccess: true`, `module: "NodeNext"`)
- **WhatsApp Client:** `@whiskeysockets/baileys` v7 (`7.1.0`, exact pin)
- **AI SDK:** `@google/genai` (`^3.5.0`, wajib **Interactions API `v1`**, default model `gemini-4-hydrogen`)
- **System Binaries:** `ffmpeg` (`libwebp`, `libopus`, `libx264`, `libmp3lame`), `ffprobe`, `yt-dlp`
- **Dependensi Inti:** `zod`, `pino`, `p-queue`, `lru-cache`, `qrcode`, `vitest`

### Perintah Penting
- `pnpm dev` — Jalankan mode development (`tsx watch --exclude './data/**' src/index.ts`)
- `pnpm typecheck` — Pemeriksaan tipe TypeScript ketat (`tsc --noEmit`)
- `pnpm test` — Jalankan seluruh unit & integration test (`vitest run`)
- `pnpm build` — Kompilasi produksi ke `dist/` (`tsc -p tsconfig.build.json`)
- `pnpm start` — Jalankan hasil build produksi (`node --disable-warning=ExperimentalWarning dist/index.js`)
- `pnpm auth:migrate` — Migrasi 1:1 sesi `data/auth/` (MultiFile) ke `data/auth.db` (`SqliteAuthProvider`) tanpa scan QR ulang

---

## 3. Peta Arsitektur & Konvensi Kode
- **1 Command = 1 File:** Setiap perintah wajib berada di file terpisah di `src/commands/<kategori>/<nama>.ts` (`general`, `owner`, `downloader`, `media`, `ai`, `group`, `tools`) dan didaftarkan lewat `CommandRegistry` di `src/index.ts`.
- **ESM Ketat (`NodeNext`):** Semua relative import wajib memakai ekstensi `.js` (contoh: `import { parseEnv } from "../config/env.js"`).
- **Isolasi `WASocket`:** Jangan pernah mengekspos `WASocket` mentah ke layer command. Command hanya menerima `BotContext` bersih; seluruh pengiriman teks, media, reaksi, hapus pesan, dan `sendSoundSticker` wajib melewati antrean `Sender` (`src/core/sender.ts`).
- **Dual Identity Baileys v7 (`PN` + `LID`):** Selalu dukung pencocokan identitas `@s.whatsapp.net` maupun `@lid` melalui `src/utils/jid.ts` dan tabel `jid_mappings` di `BotDatabase` (`src/services/db/store.ts`).
- **Auth Storage (`AUTH_STORAGE=file|sqlite`):**
  - Default PC dev: `file` (`MultiFileAuthProvider` -> `./data/auth`).
  - Target server HP ARM64: `sqlite` (`SqliteAuthProvider` -> `./data/auth.db` terpisah dari `./data/bot.db`, transaksi `BEGIN IMMEDIATE ... COMMIT`, kompatibel `migrateAuthState`).
  - **Penting:** Baileys v7 QR companion login meninggalkan `creds.registered === false` walau `creds.me` / `creds.account` sudah terisi — gunakan `hasEstablishedWaSession(creds)` dan jangan pernah menghapus sesi tertaut saat restart.
- **Isolasi Test SQLite:** Semua test SQLite wajib menggunakan `:memory:` atau direktori sementara `os.tmpdir()` dan dibersihkan di blok `finally`.

---

## 4. Ringkasan Subsistem Aktif & Aturan Perilaku
1. **Access Control & Anti-Ban (`src/core/intake.ts`, `src/core/router.ts`):**
   - `ACCESS_MODE=whitelist`, `markOnlineOnConnect: false` (siluman saat idle).
   - Grup di luar tabel `whitelisted_groups` diabaikan **100% senyap** (kecuali Owner mengetik `.add` langsung di dalam grup).
   - Pesan anak ganda WhatsApp `[HD]` (`associatedChildMessage`, mis. `HD_VIDEO_DUAL_UPLOAD`) disaring di `IntakeFilter` agar command media tidak tereksekusi 2x.
2. **11-Platform Downloader & AI Media Tools (`src/services/downloader/`):**
   - Mendukung `.dl` (auto-detect), `.tt`, `.ig`, `.yt`, `.yta`, `.play`, `.x`, `.reddit`, `.fb`, `.threads`, `.pin`, `.capcut`, `.spotify`, `.soundcloud`, `.mystats`, plus `.hd` & `.removebg` via **JereXD Multi-Account Pool** (`jere_xd1` + `jere_xd2` round-robin & failover otomatis).
   - **Normalizer Universal (`media-normalizer.ts`):** Setiap file unduhan wajib melewati pemeriksaan `ffprobe` — menolak halaman HTML/JSON korup, mengonversi foto `.webp` CDN ke `.jpg`, menyaring segmen DASH bisu `VP9`/`AV1` Meta (`isMetaDashOnlyTrackUrl`), serta menranskode otomatis video `VP9`/`AV1`/`HEVC` menjadi `H.264 (avc1, yuv420p) + AAC LC + faststart`.
   - File media `> 100 MB` otomatis dikirim sebagai Dokumen WA (tanpa layanan upload pihak ketiga).
3. **Sticker, Sound Sticker & View-Once (`src/services/media/`, `src/commands/media/`):**
   - **`.s` (default `full` tanpa crop)**, `.s crop` (1:1 tengah), `.s atas`, `.s bawah`.
   - **`.ssound` (default `full` tanpa crop)** & **`.ssoundc` (1:1 tengah):** WhatsApp Beta Sound Sticker (`field 134` + `StickerMessage.field 26` + EXIF Big-Endian TIFF `0x5741` `"sound-sha256"`), maks. **`10 detik`** (`<= 10.000 ms`), WebP `< 500.000` byte, urutan 2-langkah bebas bolak-balik, `libopus -application lowdelay`, pre-lead audio `85 ms`, dan penguncian durasi loop `ANMF` (`syncAnimatedLoopDurationMs`).
   - **`.toimg`** (statis → PNG, animasi → GIF, Sound Sticker → MP4 / `.toimg mp3`) & **`.rvo` / `.rvo dm`** (`ViewOnceCache` RAM).
4. **Moderasi Grup Whitelist (`src/commands/group/`, `src/core/hooks/passive-group-hooks.ts`):**
   - 15 command seimbang (`.groupinfo`, `.antilink`, `.welcome`, `.goodbye`, `.mute`, `.group`, `.hidetag`, `.tagall`, `.addmember`, `.kick`, `.linkgrup`, `.revokelink`, `.promote`, `.demote`, `.del`) + pengaturan per grup di `whitelisted_groups.settings_json`.
5. **AI Assistant & Utilitas Produktivitas (`src/services/ai/`, `src/services/scheduler/`, `src/commands/tools/`):**
   - `.ai` / `.aimodel` memakai `@google/genai` **Interactions API** + custom IPv4 keep-alive fetch (`ipv4-fetch.ts`).
   - `.remind` (SQLite `reminders` WIB `Asia/Jakarta`), `.calc` (parser *recursive-descent* murni tanpa `eval`), `.tr` (translator stateless).
6. **Observabilitas & Deployment ARM64 (`src/services/audit/`, `src/services/health/`, `deploy/`, `scripts/`):**
   - AAA Audit Log (`.logs`, `.logexport`, Auto Security Alert ke Owner), `.health` / `.health clean`, serta kit deploy HP Rooted ARM64 (`deploy/systemd/wa-bot.service`, `deploy/chroot/run-wabot.sh`, `scripts/update-bot.sh`, `docs/ARM64-DEPLOY.md`).

---

## 5. Jebakan Teknis Penting (Known Gotchas)
- **Baileys `proto.Message.prototype`:** Properti seperti `protocolMessage = null` dan `conversation = ""` ada di *prototype*. Jangan pernah memakai `"field" in msg`; selalu cek nilai nyata (`msg.protocolMessage != null`, `conversation.length > 0`, atau `Object.prototype.hasOwnProperty.call(...)`).
- **Gemini Interactions API (`@google/genai >= 3.5.0`):** Dilarang memakai API lawas `generateContent` / `chats.create`, parameter deprecated (`temperature`, `top_p`, `top_k`, `thinking_budget`), atau model deprecated (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`).
- **Penyimpanan ARM64 Android Root:** Pastikan `data/` (`bot.db`, `auth.db`) selalu di partisi `ext4`/`f2fs`, **bukan** `/sdcard` FUSE. Selalu streaming media ke `data/tmp/` dan hapus file temp di blok `finally`.
- **LRUCache `dispose` pada Draft 2-Langkah:** Tandai `draft.consumed = true` sebelum `draftStore.delete(...)` agar callback `dispose` tidak menghapus file sementara yang sedang diproses.

---

## 6. Batasan Keamanan & Anti-Ban (Zero-Trust)
- **Selalu:** Validasi input eksternal dengan `zod`; isolasi error per command agar tidak mematikan proses; pertahankan jejak RAM rendah (`<= 256 MB` heap untuk ARM64).
- **Tanya User Dulu:** Sebelum menambah dependensi npm baru, mengubah skema tabel SQLite yang bersifat *breaking*, atau mengubah perilaku command publik yang sudah mapan.
- **Dilarang Permanen:**
  - Commit `.env`, `data/` (`auth/`, `auth.db*`, `bot.db*`, `cookies/`, `tmp/`), atau mencetak API key/nomor asli ke log/output.
  - Menambahkan fitur `/broadcast` massal, `eval()`, `new Function()`, atau eksekusi shell bebas (`exec`) dari input chat.
  - Menampilkan sisa kapasitas disk/storage host pada `.info` (command `.info` dikunci khusus Owner & Whitelist).
  - Mengambil URL eksternal tanpa melewati `url-guard.ts` (proteksi anti-SSRF pada setiap hop redirect).
