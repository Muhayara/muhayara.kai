import { writeFile } from "node:fs/promises";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { draftKey } from "../../core/draft-key.js";
import type { Command } from "../../core/types.js";
import { analyze, type Analyzer } from "../../services/ai/analyze.js";
import { editReceipt, parseReceipt, receiptText, reconcile, splitBill, type Receipt } from "../../services/ai/receipt.js";
import { onAccessRevoked, requireAccess } from "../../services/group-access.js";
import { markCommandDenied, markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import { LocalMediaError, readPhoto } from "../../services/media/local-media.js";
import { computeQueue } from "../../services/media/resources.js";
import { isLidJid, isPnJid, normalizeUserJid } from "../../utils/jid.js";
import { mediaKind, runLocalJob, withInput, type LocalMedia } from "../media/local-job.js";

const input = z.array(z.string().min(1).max(60)).max(30);
type Draft = { receipt: Receipt; detach: () => void };

async function preparePhoto(file: string) {
  const { photo } = await readPhoto(file);
  const jpeg = await photo.resize({ width: 1600, height: 2400, fit: "inside", withoutEnlargement: true })
    .flatten({ background:"white" }).jpeg({ quality:90 }).toBuffer();
  if (jpeg.length > 3 * 1024 * 1024) throw new LocalMediaError("Foto terlalu besar. Potong area di luar struk.");
  return jpeg;
}

export function createReceiptCommand(service: LocalMedia, ai: Analyzer, prefix = "."): Command {
  const drafts = new LRUCache<string,Draft>({
    max: 64, ttl: 10 * 60_000, ttlAutopurge:true, dispose: d=>d.detach(),
  });
  const busy = new Set<string>();
  const cmd = prefix+"receipt";
  const instructions = "Balas foto satu struk rupiah dengan "+cmd+" api untuk mengirimnya ke Gemini. "+
    "Tutupi data pribadi dan pembayaran sebelum mengirim. Maksimal 30 baris barang. Foto sementara di bot dihapus setelah diproses.";
  const examples = [
    cmd+" koreksi total 45000 (atau diskon, pajak, layanan, toko, tanggal YYYY-MM-DD)",
    cmd+" item 1 2 30000 Kopi (baris 1, dua unit, total baris Rp30.000, nama opsional)",
    cmd+" tambah 1 15000 Teh • "+cmd+" hapus 2",
    cmd+" lihat • "+cmd+" bagi 3 • "+cmd+" simpan • "+cmd+" batal",
  ].join("\n");
  const preview = (r: Receipt) => receiptText(r)+"\n\nDraf 10 menit. "+cmd+" bantuan untuk koreksi.\n"+
    cmd+" bagi 3 • "+cmd+" simpan (.txt) • "+cmd+" batal";
  return {
    name:"receipt", category:"tools", permission:"whitelist", cooldownMs:1500,
    description:"Khusus DM. Opsi api mengirim foto struk rupiah ke Gemini. Tutupi data pribadi lebih dulu.",
    usage:"receipt api (balas foto) | bantuan | lihat | koreksi | item | tambah | hapus | bagi | simpan | batal",
    captureDraft(ctx,args) {
      if (ctx.isGroup || args[0]?.toLowerCase() !== "simpan") return;
      const key = draftKey(ctx);
      const selected = drafts.peek(key)?.receipt;
      return { current: () => drafts.peek(key)?.receipt === selected };
    },
    async run(ctx,args) {
      const peer = normalizeUserJid(ctx.chatId);
      const reply = (s:string) => ctx.reply(s,{linkPreview:false});
      const invalid = async (s:string) => { markInvalidInput(); await reply(s); };
      if (ctx.isGroup || ctx.raw.key?.fromMe ||
          !((isPnJid(peer) && peer===ctx.senderPn) || (isLidJid(peer) && peer===ctx.senderLid))) {
        markCommandDenied();
        await reply("Struk hanya bisa diproses di DM pribadi dengan bot.");
        return;
      }
      const key = draftKey(ctx);
      if (!input.safeParse(args).success) return invalid("Format salah. Gunakan "+cmd+" bantuan.");
      const [action,...rest] = args.map((word,i) => i===0 || (i===1 && args[0]?.toLowerCase()==="koreksi") ? word.toLowerCase() : word);
      if (!action || action==="bantuan") {
        await reply(instructions+"\n\n"+examples);
        return;
      }
      if (busy.has(key)) return invalid("Strukmu masih diproses. Tunggu hasilnya sebelum melanjutkan.");
      if (action==="api" && !rest.length) {
        const media = ctx.media ?? ctx.quoted?.media;
        if (!media || mediaKind(media)!=="image" || ctx.viewOnceMedia || ctx.quoted?.viewOnceMedia ||
            media.rawMediaMessage?.viewOnce) return invalid(instructions);
        if (!ai.isConfigured) {
          markCommandFailure("belum dikonfigurasi");
          await reply("Gemini belum dikonfigurasi. Hubungi Owner.");
          return;
        }
        busy.add(key);
        // A failed scan must never leave the previous receipt ready to save.
        drafts.delete(key);
        try {
          await runLocalJob(ctx,service,"analysis",async () => {
            const photo = await withInput(ctx,media,file=>computeQueue.add(()=>preparePhoto(file)));
            requireAccess();
            const receipt = parseReceipt(await analyze(ai,"receipt",photo.toString("base64")));
            requireAccess();
            drafts.set(key,{receipt,detach:onAccessRevoked(()=>drafts.delete(key))});
            return preview(receipt);
          });
        } finally { busy.delete(key); }
        return;
      }
      if (action==="api") return invalid(instructions);
      const draft = drafts.get(key);
      if (!draft) return invalid("Draf kosong atau kedaluwarsa. "+instructions);
      const r = draft.receipt;
      if (action==="batal" && !rest.length) {
        drafts.delete(key);
        await reply("Draf struk dihapus.");
      } else if (action==="lihat" && !rest.length) {
        await reply(preview(r));
      } else if (action==="simpan" || action==="bagi") {
        const people = Number(rest[0]);
        if (action==="bagi" ? rest.length!==1 || !/^\d{1,3}$/.test(rest[0]!) || people<2 || people>100 : rest.length)
          return invalid("Gunakan "+cmd+" bagi 2 sampai 100 orang atau "+cmd+" simpan.");
        if (reconcile(r)!==0) return invalid("Rincian belum lengkap atau total belum cocok.\n"+preview(r));
        if (action==="bagi") {
          await reply(splitBill(r.total!,people));
          return;
        }
        busy.add(key);
        try {
          await runLocalJob(ctx,service,"light",async output=>{
            requireAccess();
            if (drafts.get(key)!==draft) throw new LocalMediaError("Draf kedaluwarsa.");
            const filePath = output("txt");
            await writeFile(filePath,receiptText(r)+"\n",{mode:0o600,flag:"wx"});
            return {kind:"document",fileName:"ringkasan-struk.txt",filePath,mimetype:"text/plain"};
          });
        } finally { busy.delete(key); }
      } else {
        const next = editReceipt(r,[action,...rest]);
        if (!next) return invalid("Koreksi tidak valid. Pakai rupiah bulat, maksimal 30 item.\n"+examples);
        draft.receipt = next;
        await reply(preview(next));
      }
    },
  };
}
