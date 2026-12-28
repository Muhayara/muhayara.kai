import { stat } from "node:fs/promises";
import { randomInt } from "node:crypto";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import type { Command } from "../../core/types.js";
import { draftKey } from "../../core/draft-key.js";
import { markCommandDenied, markInvalidInput } from "../../services/health/command-perf.js";
import { onAccessRevoked, requireAccess } from "../../services/group-access.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { isPdf } from "../../services/media/pdf.js";
import { box, fileDigest, redactFile, type Box, type Kind, type Report } from "../../services/media/redact.js";
import { isLidJid, isPnJid, normalizeUserJid } from "../../utils/jid.js";
import { mediaKind, runLocalJob, type LocalMedia } from "../media/local-job.js";

const labels = { email: "Email", identity: "Identitas", face: "Wajah", qr: "QR" };
type Draft = {
  kind: Kind; digest: string; scan: Report; detach: () => void;
  pending?: { code: string; boxes: Box[] };
};
const argsSchema = z.array(z.string().min(1).max(100)).max(150);
const describe = ([page, left, top, right, bottom]: Box) => "hal. " + page + " • " + left + "," + top + " → " + right + "," + bottom + "%";

function selection(words: string[], scan: Report): Box[] | undefined {
  const text = words.join(" ").trim();
  if (text === "semua") return scan.areas.map(([, ...b]) => b);
  if (/^\d{1,2}(?:\s*,\s*\d{1,2})*$/.test(text)) {
    const picks: Box[] = [];
    for (const i of new Set(text.split(",").map(Number))) {
      const row = scan.areas[i - 1];
      if (!row) return;
      picks.push(box.parse(row.slice(1)));
    }
    return picks;
  }
  const areas: Box[] = [];
  for (const group of text.split(";")) {
    const parts = group.trim().split(/\s+/);
    if (!parts.every(v => /^\d{1,3}$/.test(v))) return;
    if (parts.length === 4 && scan.pages === 1) parts.unshift("1");
    const parsed = box.safeParse(parts.map(Number));
    if (!parsed.success || parsed.data[0] > scan.pages || areas.length >= 24) return;
    areas.push(parsed.data);
  }
  return areas;
}

function counts(r: Report, kind: Kind) {
  const found = (n: number) => r.ocrSkipped && !n ? "belum pasti" : String(n);
  return [
    "GPS " + r.gps + " • Metadata " + r.metadata + " • Email " + found(r.email) + " • Indikasi identitas " + found(r.identity),
    "QR " + r.qr + " • Dugaan wajah " + r.face,
    ...(kind === "pdf" ? ["Halaman berteks " + r.textPages + "/" + r.pages + " • Anotasi " + r.comments + " • Lampiran " + r.attachments,
      "Isi anotasi, lampiran dan metadata foto tertanam tidak diperiksa."] : []),
    ...(r.signed ? ["⚠️ Ada tanda tangan digital atau kolom tanda tangan. Perubahan diblokir."] : []),
    ...(r.ocrSkipped ? ["⚠️ OCR lokal tidak tersedia atau gagal di " + r.ocrSkipped + " halaman."] : []),
    "Deteksi otomatis bisa melewatkan data. Periksa tampilan sendiri.",
  ].join("\n");
}

export function createRedactCommand(service: LocalMedia, prefix = "."): Command {
  const cmd = prefix + "redact";
  const sessions = new LRUCache<string, Draft>({ max: 64, ttl: 5 * 60_000, ttlAutopurge: true, dispose: d => d.detach() });
  const busy = new Set<string>();
  const manual = cmd + " pilih 1 10 20 90 40 = halaman 1, kiri 10%, atas 20%, kanan 90%, bawah 40%. " +
    "Ukur dari kiri atas. Pisahkan beberapa kotak dengan titik koma.";
  const help = [
    "Balas JPEG, PNG atau PDF di DM. Hanya salinan yang diterima bot diperiksa secara lokal.",
    cmd + " cek • jumlah temuan dan pilihan area",
    cmd + " metadata • hapus metadata utama saja, isi tetap terlihat",
    cmd + " pilih 1,2 • pilih nomor hasil cek. Gunakan semua untuk seluruh kotak yang terdaftar.",
    manual, cmd + " batal • hapus pilihan",
  ].join("\n");

  return {
    name: "redact", category: "tools", permission: "whitelist", cooldownMs: 1500,
    description: "Khusus DM. Periksa data pribadi, bersihkan metadata, atau tutup bagian JPEG, PNG dan PDF secara lokal.",
    usage: "redact cek | metadata | pilih | konfirmasi <kode> | batal",
    async run(ctx, args) {
      const peer = normalizeUserJid(ctx.chatId);
      const reply = (text: string) => ctx.reply(text, { linkPreview: false });
      const invalid = async (text: string) => { markInvalidInput(); await reply(text); };
      if (ctx.isGroup || ctx.raw.key?.fromMe ||
        !((isPnJid(peer) && peer === ctx.senderPn) || (isLidJid(peer) && peer === ctx.senderLid))) {
        markCommandDenied();
        await reply("Gunakan " + cmd + " di DM pribadi dengan bot.");
        return;
      }
      if (!argsSchema.safeParse(args).success) return invalid(help);
      const action = args[0]?.toLowerCase(), rest = args.slice(1).map(v => v.toLowerCase());
      if (!action || action === "bantuan") { await reply(help); return; }
      const key = draftKey(ctx);
      if (busy.has(key)) return invalid("Dokumen sebelumnya masih diproses. Tunggu sampai selesai.");
      if (action === "batal" && !rest.length) {
        sessions.delete(key);
        await reply("Pilihan dihapus.");
        return;
      }
      const media = ctx.media ?? ctx.quoted?.media;
      const pick = action === "pilih", confirm = action === "konfirmasi";
      if ((!pick && !confirm && (rest.length || !["cek", "metadata"].includes(action))) ||
        (confirm && (rest.length !== 1 || !/^\d{6}$/.test(rest[0]!)))) return invalid(help);
      if (ctx.viewOnceMedia || ctx.quoted?.viewOnceMedia || media?.rawMediaMessage?.viewOnce)
        return invalid("Media sekali lihat tidak didukung.");
      const previous = sessions.get(key);
      const choose = async (draft: Draft) => {
        draft.pending = undefined;
        if (draft.scan.signed) return invalid("Dokumen bertanda tangan digital tidak diubah.");
        const boxes = selection(rest, draft.scan);
        if (!boxes?.length) return invalid("Pilihan tidak valid. Pilih nomor hasil cek atau masukkan koordinat.\n" + manual);
        const code = String(randomInt(100000, 1000000));
        draft.pending = { code, boxes };
        await reply(["Area yang akan ditutup permanen pada salinan", ...boxes.map(describe),
          ...(draft.kind === "pdf" ? ["Semua halaman akan menjadi gambar. Teks, tautan, formulir dan lampiran asli hilang."] : []),
          "Periksa posisi lalu balas file asli yang sama dengan " + cmd + " konfirmasi " + code + ".",
          "Pilihan berlaku 5 menit sejak pemeriksaan. Batalkan dengan " + cmd + " batal."].join("\n"));
      };
      if (pick && !media && previous) {
        if (rest.length) return choose(previous);
        await reply(["Pilih nomor dari hasil cek dengan " + cmd + " pilih 1,2 atau masukkan posisi sendiri.", manual].join("\n"));
        return;
      }
      if (!media || !(isPdf(media) || mediaKind(media) === "image"))
        return invalid("Balas file asli dengan " + cmd + " cek.\n" + help);
      const kind: Kind = isPdf(media) ? "pdf" : "image";
      const pending = previous?.pending;
      if (confirm && (!pending || pending.code !== rest[0] || previous?.kind !== kind))
        return invalid("Konfirmasi tidak cocok atau kedaluwarsa. Periksa ulang dengan " + cmd + " cek.");
      if (confirm && previous) previous.pending = undefined;
      if (action === "cek" || pick) sessions.delete(key);
      busy.add(key);
      let selected: Draft | undefined;
      try {
        const sent = await runLocalJob(ctx, service, "heavy", async output => {
          const limit = 15 * 1024 * 1024;
          if ((media.fileLengthBytes ?? 0) > limit) throw new LocalMediaError("Gunakan file maksimal 15 MiB.");
          const file = await ctx.downloadMedia?.(media, limit).catch(() => undefined);
          if (!file) throw new LocalMediaError("File gagal diunduh. Periksa ketersediaan dan batas 15 MiB.");
          try {
            requireAccess();
            if ((await stat(file.filePath)).size > limit) throw new LocalMediaError("Gunakan file maksimal 15 MiB.");
            const digest = await fileDigest(file.filePath);
            if (confirm) {
              if (!previous || !pending || sessions.get(key) !== previous || digest !== previous.digest)
                throw new LocalMediaError("File berbeda atau pilihan kedaluwarsa. Ulangi cek dan pilih.");
              sessions.delete(key);
            }
            if (action === "metadata" || confirm) {
              const pdf = kind === "pdf";
              const filePath = output(pdf ? "pdf" : "png");
              const result = await redactFile(confirm ? "mask" : "metadata", kind, file.filePath, filePath, confirm ? pending!.boxes : []);
              requireAccess();
              const title = confirm ? "Kotak hitam diverifikasi pada salinan. Periksa ulang semua halaman." :
                (pdf ? "Info dan XMP PDF dihapus. Teks, gambar dan anotasi dapat tetap memuat data pribadi." :
                  "Metadata gambar dihapus. Isi gambar tetap terlihat.");
              return {
                kind: "document", filePath, fileName: pdf ? "salinan.pdf" : "salinan.png",
                mimetype: pdf ? "application/pdf" : "image/png", caption: [title,
                  ...(confirm && (result.email || result.identity || result.face || result.qr)
                    ? ["⚠️ Masih ada temuan di luar atau di tepi kotak. Periksa sebelum membagikan."] : []),
                  counts(result, kind)].join("\n")
              };
            }
            const scan = await redactFile("check", kind, file.filePath);
            requireAccess();
            const draft = { kind, digest, scan, detach: onAccessRevoked(() => sessions.delete(key)) };
            sessions.set(key, draft);
            if (pick && rest.length) selected = draft;
            return ["*Pemeriksaan salinan* • " + scan.pages + " halaman", counts(scan, kind),
            ...scan.areas.map(([name, ...b], i) => (i + 1) + ". " + labels[name] + " • " + describe(b)),
            ...(scan.signed || selected ? [] : [
              ...(scan.areas.length ? ["Pilih nomor dengan " + cmd + " pilih 1 atau " + cmd + " pilih semua (maksimal 24 kotak)."] : []),
              manual, "Pilihan berlaku 5 menit. Temuan tanpa kotak perlu ditutup manual.",
            ])].join("\n");
          } finally { file.cleanup(); }
        });
        if (sent && selected && sessions.get(key) === selected) {
          requireAccess();
          await choose(selected);
        }
      } finally { busy.delete(key); }
    },
  };
}
