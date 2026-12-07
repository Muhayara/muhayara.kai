---
description: Aturan kerja utama, arsitektur, keamanan anti-ban, dan alur Git untuk proyek Muhayara.Kai (wa-bot).
---

# GEMINI.md — Panduan Kerja Agen (`Muhayara.Kai` / `wa-bot`)

## 1. Gaya Komunikasi & Alur Kerja Wajib
- **Bahasa:** Selalu gunakan **Bahasa Indonesia** yang ringkas, teknis, dan langsung ke inti.
- **Wajib Keterangan Commit di Setiap Perubahan:** Setiap kali melakukan perubahan atau penambahan file kode/konfigurasi, **wajib selalu sertakan saran pesan `git commit`** (format Conventional Commits beserta perintah `git status` / `git add` yang aman) di akhir respons.
- **Catatan Rencana (`tasks/notes.md`):** Simpan ide fitur yang ditunda (*deferred*) atau rencana fitur tahap berikutnya di `tasks/notes.md` sebelum dieksekusi ke kode.
- **Wajib Verifikasi Otomatis di Setiap Perubahan Kode:** Setelah setiap perbaikan, refactor, atau penambahan fitur, **WAJIB menjalankan seluruh rangkaian pemeriksaan berikut hingga 0 error** sebelum menyatakan selesai atau memberi saran commit (dan cantumkan hasil verifikasinya secara jujur di respons):
  1. `pnpm install` *(hanya bila `package.json` berubah)*
  2. `pnpm typecheck` (`tsc --noEmit` — pastikan 0 error tipe TypeScript)
  3. `pnpm test` (`vitest run` — pastikan seluruh test suite lulus tanpa gagal/skip)
  4. `pnpm build` (`tsc -p tsconfig.build.json` — pastikan hasil kompilasi `dist/` mutakhir)
  5. `git status` *(pastikan tidak ada file sensitif seperti `.env` atau `data/` yang ikut ter-stage)*
  - **Catatan:** Jika lingkungan terminal agen terblokir atau tidak bisa mengeksekusi perintah shell, wajib jelaskan secara transparan dan berikan perintah lengkap `pnpm typecheck && pnpm test && pnpm build` agar dijalankan user sebelum commit/restart bot.
- **Kolaborasi Human-in-the-Loop (Proaktif Beritahu Tindakan Manual User):** Apabila dalam pengembangan atau pengoperasian bot terdapat langkah yang **hanya bisa dilakukan oleh User (manusia)** dan tidak bisa dieksekusi langsung oleh agen AI (misalnya: Scan QR WhatsApp, mengangkat akun bot menjadi Admin Grup di HP, mengekspor file cookie browser seperti `ig_cookies.txt`, mengatur privasi Komunitas/Username di aplikasi WhatsApp resmi, membuat API Key eksternal, atau konfigurasi hardware/root di HP fisik), agen **WAJIB langsung memberitahu User secara jelas beserta langkah-langkah praktisnya** agar User dapat melakukannya dan perkembangan bot tidak pernah terhambat.

## 2. Arsitektur & Konvensi Kode Inti
- **1 Command = 1 File:** Setiap perintah wajib berada di file terpisah di bawah `src/commands/<kategori>/<nama>.ts` dan didaftarkan lewat `CommandRegistry` di `src/index.ts`.
- **ESM Ketat (`NodeNext`):** Semua relative import wajib memakai ekstensi `.js` (contoh: `import { parseEnv } from "./config/env.js"`).
- **Isolasi Socket WhatsApp:** Command hanya menerima `BotContext` bersih — dilarang mengekspos `WASocket` mentah ke layer command. Seluruh pengiriman teks, media, reaksi, dan `sendSoundSticker` wajib melewati antrean `Sender` (`p-queue`).
- **Dual Identity WA v7 (`PN` + `LID`):** Selalu dukung pencocokan identitas `@s.whatsapp.net` maupun `@lid` melalui `src/utils/jid.ts` dan tabel `jid_mappings` di `BotDatabase`.

## 3. Jebakan Teknis Penting (Known Gotchas)
- **Baileys `proto.Message.prototype`:** Pada instance hasil decode `protococktail`, properti skema seperti `protocolMessage = null` dan `conversation = ""` ada di *prototype*. Jangan pernah memakai `"field" in msg`; selalu periksa nilai nyata (`msg.protocolMessage != null`, `conversation.length > 0`, atau `Object.prototype.hasOwnProperty.call(...)`).
- **Gemini SDK Terbaru (`@google/genai` `>= 3.5.0`):**
  - Wajib gunakan **Interactions API** (`client.interactions.create`, `previous_interaction_id`, `interaction.output_text`).
  - Dilarang memakai API lawas `generateContent` / `chats.create` atau parameter deprecated (`temperature`, `top_p`, `top_k`, `thinking_budget`) maupun model deprecated (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`). Default model: `gemini-4-hydrogen`.
- **Target Deployment ARM64 Android Root (Chroot Linux):**
  - Gunakan `node:sqlite` bawaan Node `>= 22.13.0` (mode WAL di partisi `ext4`/`f2fs`, **bukan** `/sdcard` FUSE).
  - Selalu streaming media ke disk (`data/tmp/`) dan hapus di blok `finally` agar RAM perangkat tetap hemat.

## 4. Batasan Keamanan & Anti-Ban (Zero-Trust)
- **Siluman Saat Idle:** Pertahankan `markOnlineOnConnect: false` dan jangan mengirim presence/ping buatan sendiri saat tidak ada command masuk.
- **Privasi Metrik Host:** Command `.info` dikunci khusus Owner & Whitelist dan **dilarang** menampilkan sisa kapasitas disk/storage perangkat.
- **Anti-SSRF & Sanitasi Log:** Semua request URL eksternal wajib melewati `url-guard.ts` (blokir IP lokal/privat di setiap redirect); `audit_logs` hanya boleh mencatat hostname (tanpa path/query rahasia) dan wajib menyamarkan kredensial.
- **Fitur Terlarang Permanen:** Dilarang keras menambahkan fitur `/broadcast` massal (rawan ban Meta), `eval()` / `new Function()`, atau eksekusi shell bebas (`exec` dari chat).
- **Kerahasiaan Repo Publik:** Pastikan `.env`, `data/` (`auth/`, `bot.db*`, `cookies/`, `tmp/`), dan nomor telepon/API key asli tidak pernah ikut ter-commit ke Git.
