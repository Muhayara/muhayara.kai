# Task List: wa-bot

## Slice 1: Bot Hidup & Interaksi Chat Personal (DM Only)

- [x] Task 1.1: Inisialisasi konfigurasi project (`package.json`, `tsconfig*.json`, `.env.example`, `.gitignore`, `AGENTS.md`)
  - Acceptance: Konfigurasi ESM `NodeNext` strict siap dipakai tanpa dependency berat/tidak terpakai.
  - Verify: `pnpm install && pnpm typecheck`
- [x] Task 1.2: Buat unit test terlebih dahulu (TDD) untuk `env`, `store` (`:memory:`), `intake/normalizer` (DM-only, anti-loop, dedup), dan `router` (`ping`, `help`, `wl`)
  - Acceptance: Seluruh skenario DM personal vs penolakan grup tercakup oleh test.
  - Verify: `pnpm test`
- [x] Task 1.3: Implementasi `env.ts`, `logger.ts`, `jid.ts`, dan `services/db/store.ts` (`node:sqlite` WAL)
  - Acceptance: Validasi env ketat, resolusi PN/LID berfungsi, tabel `whitelisted_users` & `jid_mappings` termigrasi otomatis saat startup.
  - Verify: `pnpm test tests/config/env.test.ts tests/services/store.test.ts`
- [x] Task 1.4: Implementasi pipeline inti (`intake`, `normalizer`, `sender`, `registry`, `router`, `connection`) + command DM (`ping`, `help`, `info`, `whitelist`) + `index.ts`
  - Acceptance: Bot mengabaikan pesan grup saat `DM_ONLY=true`, merespons Owner & user whitelist di DM, menolak user asing secara senyap, serta mendukung QR & Pairing Code.
  - Verify: `pnpm typecheck && pnpm test && pnpm build`

### Checkpoint: Slice 1 Complete
- [x] `pnpm typecheck` lulus (0 error)
- [x] `pnpm test` lulus (semua unit/integrasi test hijau — 4 file, 11 test lulus)
- [x] `pnpm build` menghasilkan `dist/` bersih
- [ ] Uji manual DM personal (`!ping`, `!help`, `!info`, `!wl`) dengan nomor cadangan berhasil & tahan restart tanpa scan ulang

---

## Upcoming Slices (Deferred Until Slice 1 Verified)
- [ ] Slice 2: Dukungan Grup Whitelist & Moderasi Pasif (`antilink`, `muted`, `welcome`, admin commands)
- [ ] Slice 3: Media Queue & Sticker (`ffprobe` + `ffmpeg` `libwebp_anim`, RIFF EXIF, opt-in Sound Sticker)
- [ ] Slice 4: AI (`@google/genai`), Downloader (`yt-dlp` + RapidAPI), & Reminder (`croner`)
- [ ] Slice 5: `SqliteAuthProvider` (`data/auth.db`) & Deployment ARM64 Rooted Phone
