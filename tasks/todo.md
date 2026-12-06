# Task List: wa-bot

## Slice 1: Bot Hidup & Interaksi Chat Personal (DM Only)
- [x] Task 1.1: Inisialisasi konfigurasi project (`package.json`, `tsconfig*.json`, `.env.example`, `.gitignore`, `AGENTS.md`)
- [x] Task 1.2: Unit test TDD (`env`, `store`, `intake/normalizer`, `router`)
- [x] Task 1.3: Implementasi `env.ts`, `logger.ts`, `jid.ts`, dan `services/db/store.ts` (`node:sqlite` WAL)
- [x] Task 1.4: Implementasi pipeline inti + command DM (`ping`, `help`, `info`, `whitelist`) + `index.ts`
- [x] Checkpoint Slice 1: Lulus `pnpm typecheck`, `pnpm test`, `pnpm build`, dan uji live DM WhatsApp.

---

## Slice 1.5: Upgrade `!info` (18 Poin) & Porting Multi-Platform Downloader (`muhayara_kai_bot`)
- [x] Task 1.5.1: Implementasi `system-info.ts` + pembaruan `!info` 18 poin (khusus Owner & Whitelist, tanpa info storage) + unit test [info.test.ts](tests/commands/info.test.ts)
- [x] Task 1.5.2: Ekstensi `Sender.sendMedia` (streaming `filePath` via `mediaQueue`) & variabel `.env` downloader
- [x] Task 1.5.3: Implementasi `DownloaderService` (Anti-SSRF DNS guard, Instagram 3-tier RapidAPI + Anycast CDN + `yt-dlp`, YouTube kualitas interaktif/MP3 tanpa Gofile + upload WA langsung > 50 MB, X FixTweet, Reddit JSON + DASH audio merge)
- [x] Task 1.5.4: Implementasi command modular (`.dl`, `.ig`, `.yt`, `.yta`, `.x`, `.reddit`, `.mystats`) + unit test [downloader.test.ts](tests/services/downloader.test.ts)
- [ ] Verifikasi CLI & Live WA: `pnpm typecheck && pnpm test && pnpm build` + tes `.info` & `.dl`/`.x`/`.yt`/`.ig`/`.reddit` di DM

---

## Upcoming Slices (Menunggu Persetujuan di `tasks/notes.md`)
- [ ] Slice 2: Dukungan Grup Whitelist & Moderasi Pasif (`antilink`, `muted`, `welcome`, admin commands)
- [ ] Porting Pilihan dari `muhayara_kai_bot`: `.lampu` (Smart Home Tuya/Bardi LAN), Audit Log AAA (`.logs`/`.logexport`), Role Quota & `.ban`/`.maintenance`, `.health`
- [ ] Slice 3: Media Queue & Sticker (`ffprobe` + `ffmpeg` `libwebp_anim`, RIFF EXIF)
- [ ] Slice 4: AI (`@google/genai`) & Reminder (`croner`)
- [ ] Slice 5: `SqliteAuthProvider` (`data/auth.db`) & Deployment ARM64 Rooted Phone
