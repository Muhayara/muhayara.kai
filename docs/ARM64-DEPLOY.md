# Panduan Deployment Server HP Rooted ARM64 & Workflow Sinkronisasi Git

Dokumen ini merangkum cara paling aman, ringan, dan praktis untuk menjalankan **Muhayara.Kai (`wa-bot`)** 24/7 di HP ARM64 yang sudah di-root (baik memakai **Native Linux ARM64** seperti postmarketOS/Ubuntu ARM64 maupun **Linux Chroot / Debian / Arch ARM64 di atas Android Custom ROM**), sekaligus cara mengedit kode dari PC tanpa pernah upload manual 2 kali.

---

## 1. Aturan Emas Penyimpanan di HP Rooted (Wajib!)

1. **Simpan repo di partisi `ext4` atau `f2fs` asli Linux** (misalnya `/home/kai/wa-bot`, `/opt/wa-bot`, atau `/data/linux-chroot/opt/wa-bot`).
   - **JANGAN PERNAH** menaruh folder `data/` (`bot.db` & `auth.db`) di `/sdcard` atau `/storage/emulated/0` karena layer FUSE/SDCardFS Android sering merusak file-locking SQLite WAL.
2. **Gunakan `AUTH_STORAGE=sqlite` di HP Server:**
   - Secara default di PC development, `AUTH_STORAGE=file` membaca `./data/auth/`.
   - Di memori flash HP (UFS / eMMC), ribuan penulisan file JSON kecil dari Signal ratcheting mempercepat keausan flash dan rawan korup saat mati mendadak.
   - Jalankan migrasi 1x tanpa perlu scan QR ulang:
     ```bash
     pnpm auth:migrate
     ```
   - Lalu ubah di `.env`:
     ```env
     AUTH_STORAGE=sqlite
     AUTH_DB_PATH=./data/auth.db
     ```

---

## 2. Cara Mengedit Kode Setelah Deploy (Tidak Perlu Upload 2x!)

Anda **TIDAK PERNAH** perlu meng-upload kode manual dua kali ke GitHub lalu ke HP. Gunakan **GitHub sebagai Single Source of Truth (Satu Pusat Kode)**:

### Alur A — Edit di PC (Antigravity) -> 1 Perintah Pull di HP (Paling Stabil & Direkomendasikan)
1. **Di PC:** Edit & tes fitur bersama Antigravity seperti biasa, lalu push 1x ke GitHub:
   ```bash
   git push
   ```
2. **Di HP Server (via SSH / Tailscale):** Cukup jalankan 1 skrip otomatis:
   ```bash
   ./scripts/update-bot.sh
   ```
   Skrip tersebut otomatis menjalankan `git pull --ff-only` -> `pnpm install --frozen-lockfile` -> `pnpm build` -> restart bot dengan `SIGTERM` bersih.
   *(File `.env`, sesi login `data/auth.db`, dan database `data/bot.db` masuk `.gitignore` sehingga 100% aman tidak tersentuh Git!)*

### Alur B — Edit Langsung di HP dari PC via Remote SSH + Tailscale
- Pasang **Tailscale** di PC dan di HP Server agar HP punya IP privat tetap dari jaringan mana pun (tanpa perlu port-forwarding router).
- Sambungkan **Antigravity / VS Code Remote - SSH** dari PC langsung ke folder `/opt/wa-bot` di HP. Anda mengedit di layar PC, tetapi file-nya langsung tersimpan di HP dan tinggal `git push` ke GitHub untuk backup!

---

## 3. Memindahkan Sesi WA dari PC ke HP Pertama Kali (Tanpa Scan QR Ulang!)

Saat eksperimen root HP Anda selesai dan siap dijadikan server 24/7:

1. **Matikan bot di PC terlebih dahulu** (`Ctrl+C`) agar tidak ada 2 mesin memakai sesi WA yang sama secara bersamaan (mencegah error `440 connectionReplaced`).
2. Di HP Server, clone repo dari GitHub:
   ```bash
   git clone <URL_REPO_GITHUB_ANDA> /opt/wa-bot
   cd /opt/wa-bot
   pnpm install --frozen-lockfile
   pnpm build
   ```
3. Salin `.env` dan folder `data/` dari PC ke HP **1 kali saja** via `rsync` / `scp`:
   ```bash
   # Jalankan dari terminal PC:
   scp .env user@ip-hp:/opt/wa-bot/.env
   rsync -avz ./data/ user@ip-hp:/opt/wa-bot/data/
   ```
4. Di HP Server, migrasikan auth ke SQLite WAL dan aktifkan `AUTH_STORAGE=sqlite` di `.env`:
   ```bash
   pnpm auth:migrate
   ```

---

## 4. Menjalankan 24/7 dengan Overhead RAM Minimal

Pastikan paket sistem tersedia di Linux ARM64 HP:
- Node.js `>= 22.13.0` (`pnpm`), `ffmpeg`, `yt-dlp`, `python3`

### Opsi 1: Native Linux ARM64 dengan `systemd`
Salin [wa-bot.service](file:///home/kai/projek/wa-bot/deploy/systemd/wa-bot.service):
```bash
sudo cp deploy/systemd/wa-bot.service /etc/systemd/system/wa-bot.service
sudo systemctl daemon-reload
sudo systemctl enable --now wa-bot
```

### Opsi 2: Android Rooted Linux Chroot (Tanpa `systemd`)
Jangan gunakan `pm2` (~80 MB RAM hanya untuk daemon). Gunakan supervisor POSIX ringan [run-wabot.sh](file:///home/kai/projek/wa-bot/deploy/chroot/run-wabot.sh) (~2 MB RAM, auto-restart & rotasi log 5 MB):
```bash
nohup ./deploy/chroot/run-wabot.sh >/dev/null 2>&1 &
```
*(Tips Android Root: kunci wakelock di skrip boot Magisk/KernelSU atau matikan battery optimization pada proses chroot/SSH, serta batasi charge baterai HP di 60%–80% memakai modul ACC / Advanced Charging Controller agar baterai tidak kembung saat dicolok 24/7!)*
