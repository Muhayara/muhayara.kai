# Backlog, Ditunda & Blueprint Opsional (`tasks/backlog.md`)

> Berisi item yang sengaja ditunda atau ide opsional yang belum masuk rencana aktif.  
> Untuk rencana pengembangan aktif yang sudah dirangkum, lihat [`rencana-pengembangan-muhayara-kai.md`](rencana-pengembangan-muhayara-kai.md).

---

## ⏸️ Ditunda Sesuai Arahan User (Deferred)

### 1. Role Bertingkat & Kuota Download Dinamis
- **Alasan ditunda:** Pemakai bot saat ini masih sedikit (di bawah 50 orang / masih hitungan jari), sehingga proteksi `ACCESS_MODE=whitelist` + cooldown + anti-spam + AAA Audit Log sudah sangat mencukupi.

### 2. Audio dari postingan foto Instagram tanpa cookies
- Pencarian provider tambahan ditunda. Pada postingan `Dfp-YaXBX6y`, `.ig` menghasilkan satu JPEG karena provider yang diuji belum memberikan sumber audio.

### 3. Server HP Android Rooted ARM64 (Xiaomi)
- **Alasan ditangguhkan:** Proses *unlock bootloader* Xiaomi sulit, sehingga besar kemungkinan tidak dijalankan. Server produksi utama tetap **Azure VM**.

---

## 📚 Rencana Dokumentasi Proyek (Tahap Berikutnya)
- `ARCHITECTURE.md` — Peta aliran pesan, antrean, SQLite, 3 bot, dan integrasi eksternal.
- `PRD.md` — Spesifikasi produk, daftar command, dan batasan ruang lingkup.
- `DEPLOY.md` — Panduan deploy, update, backup, dan pemulihan di Azure VM (menggantikan referensi lama `ARM64-DEPLOY.md`).

---

## 🌐 Blueprint Kandidat Opsional: Network Engineer Toolkit

Seluruh fitur dirancang **100% tanpa eksekusi shell bebas (`exec`)** (murni perhitungan bitwise TypeScript, modul `node:dns/promises`, `node:tls`, dan `fetch` terproteksi anti-SSRF):
1. **`.ipcalc <ip/prefix>` & `.vlsm <network/prefix> <daftar_host...>`** — Kalkulator CIDR & VLSM instan.
2. **`.dns <domain> [tipe]`** — Multi-record DNS (`A`, `AAAA`, `CNAME`, `MX`, `NS`, `TXT`, `SOA`, `PTR`) + perbandingan resolver.
3. **`.ssl <domain>`** — Inspeksi masa berlaku & SAN sertifikat TLS/SSL.
4. **`.headers <url>`** — Inspeksi HTTP response & *Security Headers* anti-SSRF.
5. **`.mac <alamat_mac>` & `.port <nomor>`** — OUI Vendor Lookup & kamus port TCP/UDP.
