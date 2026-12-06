# Implementation Plan: wa-bot

## Overview
Membangun bot WhatsApp modular berbasis TypeScript + `@whiskeysockets/baileys` v7 secara bertahap (vertical slices), dimulai dari **Slice 1 (Fondasi & Chat Personal / DM Only)** di Arch Linux dengan target produksi akhir di HP Android root (Linux ARM64).

## Architecture Decisions
- **Built-in `node:sqlite` (`>=22.13.0`):** Nol kompilasi C++ (`node-gyp`) di Linux x64 maupun ARM64.
- **DM-Only First (`DM_ONLY=true` pada Slice 1):** Semua event grup (`@g.us`), broadcast, dan channel diabaikan di lapisan `Event Intake` sampai Slice 1 benar-benar stabil.
- **Zero Raw Socket Exposure:** `BotContext` hanya menyediakan method aman (`reply`, `react`) melalui `Sender` ber-rate-limit yang mengambil socket aktif dari `ConnectionManager`.
- **Dual PN + LID Identity:** Mendukung penuh skema identitas Baileys v7 (`@s.whatsapp.net` + `@lid`).

## Slice Roadmap
1. **Slice 1 (Aktif):** Bot hidup, QR / Pairing Code, reconnect aman, SQLite whitelist + JID/LID mapping, dan interaksi **Chat Personal (DM)** (`ping`, `help`, `info`, `wl`).
2. **Slice 2:** Dukungan Grup terpilih (whitelist grup, `tagall`/`hidetag`, `welcome`, `antilink`, `mute`).
3. **Slice 3:** Media Queue (`ffprobe` + `ffmpeg` `libwebp_anim` stiker & plugin opsional Sound Sticker).
4. **Slice 4:** AI (`@google/genai` per-chat lock) + Downloader (`yt-dlp` + adapter RapidAPI ber-validasi Zod) + Scheduler (`croner` reminder).
5. **Slice 5:** Hardening ARM64 (`SqliteAuthProvider` di `data/auth.db`, supervisor ringan chroot/systemd).
