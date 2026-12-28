# Backlog, Ditunda & Blueprint Opsional (`tasks/backlog.md`)

> Berisi item yang sengaja ditunda atau ide opsional yang belum masuk rencana aktif.  
> Lihat [PLAN.md](PLAN.md) untuk rencana pengembangan aktif.

---

## ⏸️ Ditunda Sesuai Arahan User (Deferred)

### 1. Role Bertingkat & Kuota Download Dinamis
- **Alasan ditunda:** Pemakai bot saat ini masih sedikit (di bawah 50 orang / masih hitungan jari), sehingga proteksi `ACCESS_MODE=whitelist` + cooldown + anti-spam + AAA Audit Log sudah sangat mencukupi.

### 2. Audio dari postingan foto Instagram tanpa cookies
- Pencarian provider tambahan ditunda. Pada postingan `Dfp-YaXBX6y`, `.ig` menghasilkan satu JPEG karena provider yang diuji belum memberikan sumber audio.

### 3. Server HP Android Rooted ARM64 (Xiaomi)
- **Alasan ditangguhkan:** Proses *unlock bootloader* Xiaomi sulit, sehingga besar kemungkinan tidak dijalankan. Server produksi utama tetap **Azure VM**.

### Muhayara Radar

Mengubah sumber publik pilihan menjadi daftar kabar yang bisa ditelusuri. Sasaran awal grup Info AI. Gold tetap terpisah agar tidak tertahan proses ringkasan.

- **Sumber:** RSS resmi, catatan rilis, GitHub Releases. Sumber komunitas ditandai sebagai petunjuk sampai ada bukti primer. Hanya akses yang diizinkan.
- **Seleksi:** topik seperti API gratis, penutupan model, perubahan kuota, alat open source. Skor dari sumber, kebaruan, relevansi, urgensi. Perubahan Baileys dan layanan yang dipakai bot diprioritaskan.
- **Deduplikasi:** cocokkan URL, proyek, versi, dan jenis perubahan. Satu kartu per rilis dengan tautan primer. Perubahan syarat ditampilkan sebagai koreksi. Tanggal atau kuota tidak ditebak.
- **Alur:** `.radar masuk`, `.radar lihat R12`, `.radar kirim R12` (sekali, ke tujuan yang disetujui), `.radar bisu topik`. Cek izin grup, cegah duplikasi saat restart, mulai dari pratinjau.
- **Efisiensi:** cek perubahan HTTP, interval per sumber, jeda saat dibatasi, aturan dulu baru AI. Isi situs diperlakukan sebagai data, bukan perintah. Ukur jeda penemuan terpisah dari jeda persetujuan.
- **Eksperimen (Radar Dampak):** cocokkan pengumuman dengan dependensi dan command yang memakainya, tampilkan tes yang perlu diulang. Tanpa membaca kunci atau memperbarui kode otomatis.

Sebelum dilanjutkan, pilih sumber dan tentukan siapa yang boleh menyetujui publikasi. Pengiriman memerlukan konfirmasi dua langkah.

---

## 🌐 Blueprint Kandidat Opsional: Network Engineer Toolkit

Seluruh fitur dirancang **100% tanpa eksekusi shell bebas (`exec`)** (murni perhitungan bitwise TypeScript, modul `node:dns/promises`, `node:tls`, dan `fetch` terproteksi anti-SSRF):
1. **`.ipcalc <ip/prefix>` & `.vlsm <network/prefix> <daftar_host...>`** — Kalkulator CIDR & VLSM instan.
2. **`.dns <domain> [tipe]`** — Multi-record DNS (`A`, `AAAA`, `CNAME`, `MX`, `NS`, `TXT`, `SOA`, `PTR`) + perbandingan resolver.
3. **`.ssl <domain>`** — Inspeksi masa berlaku & SAN sertifikat TLS/SSL.
4. **`.headers <url>`** — Inspeksi HTTP response & *Security Headers* anti-SSRF.
5. **`.mac <alamat_mac>` & `.port <nomor>`** — OUI Vendor Lookup & kamus port TCP/UDP.
