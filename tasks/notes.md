# Catatan Rencana Perubahan (`wa-bot`)

> **Aturan:** File ini menyimpan seluruh rencana perubahan atau ide fitur baru sebelum dieksekusi ke kode. Eksekusi hanya dilakukan setelah user meninjau dan menyetujui item di bawah ini.

---

## 1. Pembaruan Command `!info` (`src/commands/general/info.ts`)
- **Status:** `LOCKED / SIAP DIEKSEKUSI SAAT DISETUJUI (18 Poin Bawaan Node.js — Tanpa Library Tambahan)`
- **Akses Perintah:** Khusus **Owner** dan **nomor terpilih (Whitelist)** saja (`ctx.isOwner || ctx.isWhitelisted`), tidak terbuka untuk umum.
- **Dilarang Ditampilkan:** Sisa Storage / Disk.
- **Daftar 18 Item Pilihan User:**
  1. Nama Bot & Prefix Aktif
  2. Mode Chat & Akses
  3. Uptime Bot & Uptime Perangkat *(confirmed: tampil dua-duanya)*
  4. Status Koneksi WhatsApp (terhubung/tidak, JID bot, jumlah reconnect)
  5. Jumlah Command Terdaftar
  6. Statistik Pemakaian Command (Top 5 perintah terpopuler dari SQLite `command_stats`)
  7. Jumlah User (Owner + Whitelist) & Mapping JID (`jid_mappings`)
  8. Versi Runtime (Node.js, platform, arsitektur)
  9. RAM Proses Bot (`RSS`, `Heap`) & RAM Perangkat *(digabung rapi dengan item 16 agar tidak dobel)*
  10. Pemakaian CPU Proses Bot (`process.cpuUsage()`)
  11. Event Loop Lag (`perf_hooks.monitorEventLoopDelay()`)
  12. PID Proses (`process.pid`)
  13. Hostname Perangkat (`os.hostname()`)
  14. OS & Kernel Linux (`/etc/os-release` + `os.release()`)
  15. CPU Perangkat (model, core, MHz, load average)
  16. RAM Perangkat (total, terpakai, sisa, persentase)
  17. Status Baterai (`/sys/class/power_supply/`)
  18. Identitas Pemanggil (`pushName`, role Owner/Whitelist, tipe JID PN/LID)

---

## 2. Catatan Arsitektur / Ide Lain (Belum Dieksekusi)
- **Command Loader (`src/index.ts` vs `src/core/registry.ts`):** Pertimbangan apakah tetap registrasi eksplisit di `src/index.ts` atau diubah ke *full auto-load* dari folder `src/commands/`.
- **Slice 2 (Berikutnya setelah Slice 1 selesai dipoles):** Dukungan Grup Whitelist & moderasi pasif (`antilink`, `muted`, `welcome`, admin commands).
