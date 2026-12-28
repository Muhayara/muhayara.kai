# Plan Bot WhatsApp dengan TypeScript (Baileys)

> **Arsip desain awal.** Gunakan [rencana aktif](../tasks/PLAN.md) untuk menentukan pekerjaan berikutnya, [arsitektur](../ARCHITECTURE.md) untuk implementasi saat ini dan [panduan deploy](../DEPLOY.md) untuk operasi Azure.

> Tanggal plan: 6 Desember 2026
> Library utama: `@whiskeysockets/baileys`
> Target: bot WhatsApp modular, cepat ditambah fitur, stabil untuk dijalankan 24/7.

---

## 1. Tujuan & Prinsip

**Tujuan**
- Bot WhatsApp dengan banyak fitur yang mudah ditambah (satu fitur = satu file).
- Stabil: reconnect otomatis, tidak crash karena error satu command.
- Aman dari sisi akun (minim risiko ban) dan aman dari sisi dependency.

**Prinsip desain**
1. **Event handler harus ringan.** Terima event, lempar ke antrean, selesai. Kerja berat tidak boleh memblokir.
2. **Modular.** Core (koneksi, router, middleware) terpisah dari fitur (commands).
3. **Bungkus library.** Semua pemanggilan Baileys lewat satu layer tipis milik kita, supaya breaking change cukup diperbaiki di satu tempat.
4. **Config dan secret di luar kode** (`.env`, divalidasi saat startup).
5. **Bangun bertahap.** Buktikan alur kirim-terima dulu, baru tambah fitur.

---

## 2. Keputusan Teknis

| Area | Pilihan | Alasan |
|---|---|---|
| Runtime | Node.js LTS (20+ atau 22) | Didukung Baileys, ekosistem lengkap |
| Bahasa | TypeScript (strict) | Type-safety, refactor aman |
| Package manager | `pnpm` | Cepat, lockfile ketat |
| Dev runner | `tsx` | Jalankan TS langsung saat development |
| Build | `tsup` atau `tsc` | Hasil JS untuk produksi |
| WA library | `@whiskeysockets/baileys` | Paling matang untuk WA Web multi-device |
| Logging | `pino` | Cepat, dipakai Baileys juga |
| Validasi config | `zod` | Env divalidasi saat startup |
| Database | SQLite (`better-sqlite3`) + `drizzle-orm` | Ringan, cukup untuk mayoritas bot; bisa pindah ke Postgres |
| Cache/antrean | `p-queue`, `lru-cache` (Redis opsional) | Batasi konkurensi dan cache ringan |
| Scheduler | `croner` atau `node-cron` | Reminder, tugas berkala |
| Media | `sharp` (gambar), `ffmpeg` via `fluent-ffmpeg`/spawn | Stiker, konversi |
| HTTP | `undici` / `fetch` bawaan | Panggil API eksternal |
| Test | `vitest` | Cepat, native TS |
| Lint/format | `eslint` + `prettier` | Konsistensi |
| Deploy | Docker + `docker compose` (atau `pm2`) | Reproducible, auto-restart |

---

## 3. Risiko & Hal yang Wajib Diketahui

### 3.1 Risiko ban akun
Baileys adalah client **tidak resmi**. Pemakaian client kustom bisa melanggar ToS WhatsApp/Meta dan berisiko akun dibatasi atau diblokir.

Mitigasi:
- **Pakai nomor khusus bot**, jangan nomor pribadi/utama.
- Jangan kirim pesan massal atau broadcast agresif.
- Beri jeda (dan variasi acak) antar pengiriman.
- Hindari menambah banyak orang ke grup secara otomatis.
- Jangan balas pesan dari nomor yang tidak dikenal secara massal.
- Pakai `sendPresenceUpdate('composing')` sebelum membalas agar perilaku lebih natural.

### 3.2 Versi Baileys sedang transisi
- Baileys v7 membawa **breaking changes** (termasuk soal LID). Baca panduan migrasi: https://whiskey.so/migrate-latest
- Tutorial lama (v6) banyak yang sudah tidak cocok.
- Ada jeda rilis cukup panjang sebelumnya. **Cek status rilis terbaru di GitHub** sebelum mulai, dan putuskan apakah memakai 7.0.0 final (jika sudah ada) atau RC terbaru.
- **Pin versi persis** di `package.json` (tanpa `^`), upgrade hanya setelah baca changelog.

### 3.3 Keamanan dependency
- Ada advisory keamanan CVE-2026-48063 di Baileys (Juni 2026). Pastikan memakai versi yang sudah memuat patch: **6.7.22 ke atas untuk v6, atau 7.0.0-rc12 ke atas untuk v7**.
- **Hanya install dari `@whiskeysockets/baileys`.** Banyak fork tidak resmi di npm, dan sudah ada paket fork yang terbukti berisi kode berbahaya. Jangan pakai fork yang tidak jelas asal-usulnya.
- Jalankan `pnpm audit` berkala dan commit lockfile.

### 3.4 Session
- Folder/DB auth berisi kredensial akun. Perlakukan seperti password: jangan commit ke git, backup terenkripsi, batasi izin file.
- `useMultiFileAuthState` cocok untuk awal, tetapi **tidak disarankan untuk produksi** (banyak file kecil, rawan korup). Rencanakan auth state di database (lihat Fase 5).

---

## 4. Arsitektur

```
WhatsApp
   ⇅
[Connection Manager]  ← Baileys socket, reconnect, auth state
   │  event: messages.upsert, group-participants.update, connection.update, ...
   ▼
[Event Intake]  ← ringan: filter dasar lalu masukkan ke antrean
   ▼
[Message Normalizer]  ← ubah pesan mentah Baileys jadi objek `Ctx` yang rapi
   ▼
[Middleware Chain]  ← ignore self/old, blacklist, anti-spam, cooldown, permission
   ▼
[Command Router]  ← prefix + nama/alias → handler
   ▼
[Command Handlers]  ← fitur (satu file per fitur)
   │          │             │
   ▼          ▼             ▼
[Services]  [Media Queue]  [Scheduler]
(DB, API)   (sharp/ffmpeg) (reminder/cron)
```

Alur pesan keluar juga lewat satu pintu (`Sender`) yang menerapkan rate limit dan jeda.

---

## 5. Struktur Folder

```
wabot/
├── package.json
├── tsconfig.json
├── .env.example
├── .gitignore
├── Dockerfile
├── docker-compose.yml
├── src/
│   ├── index.ts                 # entry point
│   ├── config/
│   │   └── env.ts               # validasi env (zod)
│   ├── core/
│   │   ├── connection.ts        # socket Baileys + reconnect
│   │   ├── auth/                # auth state (file → SQLite)
│   │   ├── normalizer.ts        # pesan mentah → Ctx
│   │   ├── router.ts            # parser prefix + dispatch
│   │   ├── registry.ts          # daftar command
│   │   ├── sender.ts            # kirim pesan (rate limit, typing)
│   │   ├── middleware/
│   │   │   ├── index.ts
│   │   │   ├── ignore.ts        # abaikan pesan lama/dari bot sendiri
│   │   │   ├── cooldown.ts
│   │   │   ├── permission.ts    # owner / admin grup
│   │   │   └── antispam.ts
│   │   └── types.ts             # Command, Ctx, Permission, dll.
│   ├── commands/
│   │   ├── general/             # help, ping, info
│   │   ├── group/               # tagall, kick, welcome, antilink
│   │   ├── media/               # sticker, toimg, downloader
│   │   ├── tools/               # kalkulator, translate, dll.
│   │   ├── game/                # level, xp, ekonomi
│   │   └── owner/               # broadcast terbatas, eval aman, reload
│   ├── services/
│   │   ├── db/                  # schema drizzle + query
│   │   ├── http.ts              # wrapper fetch (timeout, retry)
│   │   ├── cache.ts
│   │   └── scheduler.ts
│   ├── workers/
│   │   └── media-queue.ts       # antrean pekerjaan berat
│   └── utils/
│       ├── logger.ts
│       ├── jid.ts               # helper JID/LID
│       └── text.ts
├── data/                        # session, DB (di-.gitignore, volume Docker)
└── tests/
```

---

## 6. Detail Komponen

### 6.1 Setup awal

```bash
mkdir wabot && cd wabot
pnpm init
pnpm add @whiskeysockets/baileys pino zod dotenv p-queue lru-cache croner better-sqlite3 drizzle-orm sharp qrcode-terminal
pnpm add -D typescript tsx tsup vitest @types/node @types/better-sqlite3 drizzle-kit eslint prettier pino-pretty
```

`tsconfig.json` (ringkas):

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "rootDir": "src"
  },
  "include": ["src"]
}
```

`.env.example`:

```
BOT_NAME=MyBot
PREFIXES=.,!,/
OWNER_NUMBERS=62812xxxxxxx
PAIRING_NUMBER=          # isi jika ingin login via pair code (tanpa QR)
LOG_LEVEL=info
DB_PATH=./data/bot.db
AUTH_DIR=./data/auth
```

### 6.2 Connection Manager (`core/connection.ts`)

Tugas:
- Membuat socket, mengatur logger, browser name, dan sync history.
- Menangani `connection.update`: tampilkan QR/pair code, reconnect bila bukan logout.
- Menyimpan kredensial pada `creds.update`.

Sketsa (sesuaikan dengan API versi yang Anda pakai, cek panduan migrasi v7):

```ts
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import type { Boom } from '@hapi/boom'
import { logger } from '../utils/logger.js'
import { env } from '../config/env.js'

export async function startSocket(onMessage: (m: any) => void) {
  const { state, saveCreds } = await useMultiFileAuthState(env.AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    // kurangi beban sync history jika tidak dibutuhkan
    shouldSyncHistoryMessage: () => false,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) logger.info('Scan QR yang ditampilkan / gunakan pair code')
    if (connection === 'open') logger.info('Terhubung ke WhatsApp')
    if (connection === 'close') {
      const code = (lastDisconnect?.error as Boom)?.output?.statusCode
      const loggedOut = code === DisconnectReason.loggedOut
      logger.warn({ code }, 'Koneksi terputus')
      if (!loggedOut) setTimeout(() => startSocket(onMessage), 3_000) // backoff di produksi
      else logger.error('Logged out: hapus session dan login ulang')
    }
  })

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return
    for (const m of messages) onMessage(m) // hanya teruskan, jangan kerja berat di sini
  })

  return sock
}
```

Catatan penting:
- Terapkan **exponential backoff** untuk reconnect dan batasi jumlah percobaan.
- Tangani kode disconnect khusus (restart required, connection replaced, bad session) dengan perlakuan berbeda.
- Pastikan hanya **satu instance** yang memakai session yang sama.
- Login lewat **pair code** (`sock.requestPairingCode(nomor)`) memudahkan di server tanpa terminal untuk QR. Cek ketersediaan dan syaratnya di dokumentasi versi yang dipakai.

### 6.3 Normalizer (`core/normalizer.ts`)

Ubah pesan mentah Baileys menjadi objek `Ctx` yang konsisten:

```ts
export interface Ctx {
  sock: WASocket
  raw: WAMessage
  chatId: string          // JID chat
  senderId: string        // JID pengirim (perhatikan LID di v7)
  isGroup: boolean
  isOwner: boolean
  isAdmin: boolean        // diisi lazy (cache metadata grup)
  text: string            // teks dari conversation/extendedText/caption
  quoted?: QuotedInfo
  mentions: string[]
  reply(text: string): Promise<void>
  react(emoji: string): Promise<void>
}
```

Hal yang harus ditangani:
- Berbagai tipe pesan: `conversation`, `extendedTextMessage`, `imageMessage.caption`, `videoMessage.caption`, pesan ephemeral/view-once yang terbungkus.
- Pesan yang di-quote (reply) dan media dari pesan yang di-quote.
- **LID vs JID** pada v7: buat helper di `utils/jid.ts` agar identitas pengguna konsisten (simpan ID kanonis di database).
- Cache metadata grup (`lru-cache` dengan TTL) supaya tidak memanggil `groupMetadata` berulang.

### 6.4 Command System (`core/types.ts`, `core/registry.ts`)

```ts
export type Permission = 'everyone' | 'admin' | 'owner'
export type Category = 'general' | 'group' | 'media' | 'tools' | 'game' | 'owner'

export interface Command {
  name: string
  aliases?: string[]
  category: Category
  description: string
  usage?: string
  permission?: Permission
  groupOnly?: boolean
  cooldownMs?: number
  run(ctx: Ctx, args: string[]): Promise<void>
}
```

Registry:
- Memuat semua file di `src/commands/**` saat startup (auto-load via `import()` dinamis atau daftar manual).
- Membangun `Map<string, Command>` untuk nama dan alias, sehingga lookup O(1).
- Menolak nama/alias duplikat saat startup (fail fast).
- Command `help` dibuat otomatis dari registry (dikelompokkan per kategori).

Contoh command:

```ts
// src/commands/general/ping.ts
import type { Command } from '../../core/types.js'

const ping: Command = {
  name: 'ping',
  category: 'general',
  description: 'Cek apakah bot hidup',
  async run(ctx) {
    const start = Date.now()
    await ctx.reply('Pong!')
    await ctx.reply(`Latensi kirim: ${Date.now() - start} ms`)
  },
}
export default ping
```

### 6.5 Middleware Chain

Urutan yang disarankan:
1. **ignore**: abaikan pesan dari bot sendiri, pesan lama (timestamp sebelum bot start), status broadcast, pesan tanpa teks yang relevan.
2. **blacklist/banned**: cek tabel pengguna/grup terblokir.
3. **anti-spam**: batasi pesan per pengguna per jendela waktu; sanksi bertahap (abaikan sementara).
4. **parser**: deteksi prefix, pisahkan command dan argumen.
5. **permission**: `owner`, `admin`, `groupOnly`.
6. **cooldown**: per user per command.
7. **eksekusi** dibungkus `try/catch`; error dicatat dan pengguna diberi pesan singkat. Satu command gagal tidak boleh menjatuhkan proses.

### 6.6 Sender & Rate Limit (`core/sender.ts`)

Semua pesan keluar lewat sini:
- `p-queue` dengan `concurrency` rendah dan `interval/intervalCap` (misalnya maks beberapa pesan per detik secara global).
- Jeda acak kecil antar pesan, `composing` presence sebelum balasan teks panjang.
- Retry terbatas dengan backoff untuk error sementara.
- Pemecahan teks panjang menjadi beberapa pesan.

### 6.7 Database (`services/db`)

Mulai dengan SQLite + Drizzle. Skema awal:

| Tabel | Isi |
|---|---|
| `users` | id kanonis, nama, level, xp, saldo, banned, created_at |
| `groups` | id, setting (welcome, antilink, mute, dll. dalam JSON), banned |
| `command_stats` | nama command, jumlah pakai, terakhir dipakai |
| `reminders` | id, user, chat, pesan, waktu, status |
| `settings` | key-value untuk konfigurasi runtime |
| `auth_*` | (Fase 5) penyimpanan session Baileys |

Aturan:
- Migrasi lewat `drizzle-kit`.
- Aktifkan WAL mode SQLite.
- Akses database lewat modul `services/db`, bukan langsung dari command.

### 6.8 Media Queue (`workers/media-queue.ts`)

- Antrean terpisah untuk pekerjaan berat (stiker, konversi video, kompres).
- `p-queue` dengan `concurrency` kecil (misalnya 2) agar CPU tidak habis.
- `ffmpeg` dijalankan sebagai child process dengan **timeout** dan batas ukuran file.
- Bersihkan file sementara di `finally`.
- Validasi ukuran dan tipe media sebelum diproses.

### 6.9 Scheduler (`services/scheduler.ts`)

- Memuat reminder dari database saat startup dan menjadwalkannya ulang.
- Tugas berkala: bersihkan cache, rekap statistik, backup database.
- Pastikan job tidak tumpang tindih (flag "sedang berjalan").

### 6.10 Logging & Observability

- `pino` JSON log di produksi, `pino-pretty` saat development.
- Log tiap command: nama, durasi, sukses/gagal (tanpa isi pesan pribadi).
- Endpoint `/health` sederhana (opsional) untuk monitoring.
- Notifikasi ke owner (lewat WA atau webhook lain) saat bot logged out atau error beruntun.

---

## 7. Roadmap Bertahap

### Fase 0: Fondasi
**Checklist**
- [ ] Inisialisasi repo, TypeScript, eslint, prettier, `.gitignore` (abaikan `data/`, `.env`).
- [ ] Validasi env dengan `zod`.
- [ ] Logger `pino`.
- [ ] Koneksi Baileys: QR atau pair code, session tersimpan.
- [ ] Bot membalas `ping`.

**Selesai jika:** bot terhubung, restart proses tanpa scan ulang, dan membalas pesan.

### Fase 1: Core Framework
**Checklist**
- [ ] Normalizer pesan (teks, caption, quoted, mention).
- [ ] Router dengan prefix.
- [ ] Registry command + auto-load.
- [ ] Middleware: ignore, permission, cooldown.
- [ ] Command: `help` (otomatis), `ping`, `info`.
- [ ] Penanganan error per command.

**Selesai jika:** menambah command baru cukup dengan membuat satu file.

### Fase 2: Fitur Grup & Dasar
**Checklist**
- [ ] `tagall`, `hidetag`, info grup.
- [ ] Welcome/leave message (`group-participants.update`).
- [ ] Anti-link, mute grup (butuh bot jadi admin).
- [ ] Kick/promote/demote (khusus admin).
- [ ] Database pengguna dan grup (Drizzle + migrasi).

### Fase 3: Media
**Checklist**
- [ ] Unduh media dari pesan (dan dari pesan yang di-reply).
- [ ] Gambar → stiker (`sharp`).
- [ ] Video/GIF → stiker animasi (`ffmpeg`).
- [ ] Stiker → gambar.
- [ ] Media queue dengan batas konkurensi dan timeout.

### Fase 4: Integrasi & Fitur Lanjutan
**Checklist**
- [ ] Wrapper HTTP (timeout, retry, cache).
- [ ] Fitur berbasis API eksternal (cuaca, translate, downloader, AI, dll.).
- [ ] Reminder + scheduler.
- [ ] Sistem level/XP/ekonomi (jika dibutuhkan).
- [ ] Statistik penggunaan command.

### Fase 5: Hardening untuk Produksi
**Checklist**
- [ ] Pindahkan auth state dari file ke database (SQLite/Postgres), dengan penulisan atomik.
- [ ] Exponential backoff reconnect, deteksi loop reconnect.
- [ ] Graceful shutdown (`SIGTERM`: selesaikan antrean, tutup socket, simpan state).
- [ ] Rate limit global pengiriman dan anti-spam yang matang.
- [ ] Backup otomatis database dan session (terenkripsi).
- [ ] Dockerfile multi-stage + `docker compose` + restart policy.
- [ ] Test untuk parser, middleware, dan service penting.
- [ ] `pnpm audit` dan pin versi Baileys.

### Fase 6: Opsional
- [ ] Dashboard web (Fastify/Hono) untuk status, statistik, dan konfigurasi.
- [ ] Multi-session (beberapa nomor) dengan manajer sesi terpisah.
- [ ] Hot-reload command saat development.
- [ ] Sistem plugin eksternal.

---

## 8. Backlog Ide Fitur (per Kategori)

- **General:** help, ping, info bot, uptime, donate/about.
- **Grup:** tagall, hidetag, welcome, antilink, antispam grup, mute, kick, promote, demote, link grup, setting per grup.
- **Media:** sticker, toimg, sticker pack, kompres gambar, ekstrak audio, downloader (patuhi ToS sumber dan hukum hak cipta).
- **Tools:** kalkulator, konversi satuan, QR code, translate, cek cuaca, jadwal salat, pengingat.
- **Game/Ekonomi:** level, XP, saldo, daily reward, leaderboard, tebak-tebakan.
- **AI:** tanya-jawab lewat API LLM (batasi panjang, cooldown ketat, biaya dipantau).
- **Owner:** statistik, ban/unban pengguna, setting runtime, restart, broadcast terbatas dengan jeda panjang (hati-hati, berisiko ban).

---

## 9. Strategi Testing

- **Unit:** parser prefix/argumen, normalizer (pakai fixture pesan mentah), middleware (cooldown, permission), util JID/LID.
- **Integrasi:** mock objek `sock` untuk menguji command tanpa menyentuh WhatsApp.
- **Manual:** grup uji khusus + nomor uji. Jangan menguji massal di grup nyata.
- Simpan **fixture pesan mentah** dari berbagai tipe pesan untuk regresi saat upgrade Baileys.

---

## 10. Deployment

### Dockerfile (garis besar)

```dockerfile
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /app/dist ./dist
CMD ["node", "dist/index.js"]
```

### docker-compose (garis besar)

```yaml
services:
  bot:
    build: .
    restart: unless-stopped
    env_file: .env
    volumes:
      - ./data:/app/data
```

### Operasional
- Volume `data/` wajib persisten dan di-backup.
- Satu session = satu proses. Jangan jalankan dua instance dengan session yang sama.
- Pantau penggunaan memori; restart terjadwal bisa jadi pengaman tambahan.
- VPS kecil (1 vCPU, 1–2 GB RAM) cukup untuk satu bot dengan fitur media ringan.

---

## 11. Checklist Anti-Ban & Keamanan

- [ ] Nomor khusus bot, bukan nomor utama.
- [ ] Tidak ada broadcast massal; kalau perlu, jeda panjang dan jumlah kecil.
- [ ] Rate limit global dan per chat pada pengiriman.
- [ ] Cooldown dan anti-spam pada command.
- [ ] Jeda acak + presence `composing` sebelum membalas.
- [ ] Tidak auto-join grup dari link sembarang.
- [ ] Session dan `.env` tidak masuk git.
- [ ] Baileys dipin ke versi yang sudah memuat patch keamanan, dari paket resmi saja.
- [ ] Command `owner` hanya untuk nomor owner yang terverifikasi (cek ID kanonis, bukan teks yang bisa dipalsukan).
- [ ] Tidak ada command `eval` atau eksekusi shell yang terbuka ke pengguna biasa.
- [ ] Input pengguna divalidasi sebelum dipakai di `ffmpeg`, URL, atau path file.
- [ ] Batas ukuran dan durasi untuk semua media.

---

## 12. Langkah Pertama (Mulai dari Sini)

1. Cek rilis Baileys terbaru di GitHub dan baca panduan migrasi v7. Tentukan versi yang akan dipin.
2. Siapkan nomor WhatsApp khusus bot.
3. Jalankan setup proyek (bagian 6.1).
4. Selesaikan **Fase 0** dan **Fase 1** sampai menambah command baru terasa mudah.
5. Baru lanjut ke fitur sesuai prioritas Anda (grup, media, tools, game).

---

## 13. Referensi

- Baileys (GitHub): https://github.com/WhiskeySockets/Baileys
- Panduan migrasi v7: https://whiskey.so/migrate-latest
- Pino: https://getpino.io
- Drizzle ORM: https://orm.drizzle.team
- p-queue: https://github.com/sindresorhus/p-queue
