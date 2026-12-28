import { markCommandFailure, markInvalidInput, markCommandLimited } from "../../services/health/command-perf.js";
import { onAccessRevoked, requireAccess } from "../../services/group-access.js";
import type { PdfApi } from "../../services/media/ilovepdf.js";
import { z } from "zod";
import { draftKey } from "../../core/draft-key.js";
import type { BotContext, DownloadedInboundMedia, InboundMediaDescriptor, OutboundMediaPayload } from "../../core/types.js";
import { protectDraft, releaseDraft } from "../../services/active-temp.js";
import { formatBytesCompact } from "../../services/health/health-service.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { downloadPdfInput, isPdf, PDF_BYTES, PDF_PAGES, processPdf } from "../../services/media/pdf.js";
import { mediaKind, runLocalJob, type LocalMedia } from "../media/local-job.js";

type Mode = "pdf" | "mergepdf";
type Item = { file: DownloadedInboundMedia; size: number; pages: number; pixels: number; label: string };
type Batch = { revision: AbortController; items: Item[]; timer?: NodeJS.Timeout; busy: boolean; detach?: () => void; revoked?: boolean };
const action = z.enum(["mulai", "tambah", "status", "selesai", "batal"]);
const idleMs = 5 * 60_000;

function summary(batch: Batch, cmd: string) {
  const lines = batch.items.map((item, i) => `${i + 1}. ${item.label} • ${item.pages} hlm`);
  const size = batch.items.reduce((sum, item) => sum + item.size, 0);
  return [
    `Draf ${cmd} • ${batch.items.length}/10 berkas • ${formatBytesCompact(size)}/30 MB`,
    ...lines, `Balas media dengan ${cmd} tambah. Gunakan ${cmd} selesai atau ${cmd} batal.`,
    "Opsi selesai api mengunggah semua berkas ke iLoveAPI dan memakai kredit.",
    batch.busy ? "Sedang diproses." : "Draf kedaluwarsa setelah 5 menit tanpa aktivitas.",
  ].join("\n");
}

function label(media: InboundMediaDescriptor, mode: Mode, n: number) {
  // Avoid links, bidi overrides, mentions and newlines in the order preview.
  return media.fileName?.replace(/[^\p{L}\p{N} _().-]/gu, "_").trim().slice(0, 60)
    || (mode === "pdf" ? "Foto " : "PDF ") + n;
}

async function makeDocument(mode: Mode, files: string[], filePath: string, api?: PdfApi): Promise<OutboundMediaPayload> {
  const pages = api ? await api(mode === "pdf" ? "imagepdf" : "merge", files, filePath)
    : (await processPdf(mode === "pdf" ? "create" : "merge", files, filePath)).pages;
  return {
    kind: "document", filePath, mimetype: "application/pdf",
    fileName: mode === "pdf" ? "foto.pdf" : "gabungan.pdf",
    caption: `${api ? "iLoveAPI • " : ""}${files.length} berkas • ${pages} halaman`,
  };
}

export class PdfBatches {
  private readonly drafts = new Map<string, Batch>();
  private storedBytes = 0;

  constructor(private readonly service: LocalMedia, private readonly prefix = ".", private readonly api?: PdfApi) {}

  capture(mode: Mode, ctx: BotContext, args: readonly string[]) {
    const action = args[0]?.toLowerCase();
    const key = mode + draftKey(ctx);
    const batch = this.drafts.get(key);
    if (action === "selesai") {
      return batch ? { signal: batch.revision.signal } : "Belum ada draf. Gunakan " + this.prefix + mode + " mulai.";
    }
    if (action === "tambah" || action === "mulai" || action === "batal" || (!action && mode === "mergepdf"))
      return { current: () => this.drafts.get(key) === batch };
  }

  private discard(key: string, batch: Batch) {
    clearTimeout(batch.timer);
    batch.revision.abort();
    batch.detach?.();
    if (this.drafts.get(key) === batch) this.drafts.delete(key);
    for (const item of batch.items.splice(0)) {
      this.storedBytes -= item.size;
      releaseDraft(item.file.filePath);
      try { item.file.cleanup(); } catch { /* Stale files are retried by the temp sweeper. */ }
    }
  }

  private arm(key: string, batch: Batch) {
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => this.discard(key, batch), idleMs).unref();
  }

  private async append(batch: Batch, mode: Mode, ctx: BotContext, input: InboundMediaDescriptor) {
    if (batch.items.length >= 10) throw new LocalMediaError("Batas draf 10 berkas. Selesaikan draf ini dahulu.");
    const used = batch.items.reduce((sum, item) => sum + item.size, 0);
    const { file, size } = await downloadPdfInput(ctx, input, PDF_BYTES - used);
    try {
      const { pages, pixels } = await processPdf(mode === "pdf" ? "photo" : "inspect", [file.filePath]);
      requireAccess();
      if (batch.items.reduce((n, item) => n + item.pages, pages) > PDF_PAGES)
        throw new LocalMediaError("Draf melebihi 100 halaman. Berkas terakhir tidak ditambahkan.");
      if (batch.items.reduce((n, item) => n + item.pixels, pixels) > 100_000_000)
        throw new LocalMediaError("Draf melebihi 100 megapiksel. Berkas terakhir tidak ditambahkan.");
      if (this.storedBytes + size > 4 * PDF_BYTES)
        throw new LocalMediaError("Penyimpanan draf PDF penuh. Coba lagi setelah draf lain selesai.");
      batch.revision.abort();
      batch.revision = new AbortController();
      batch.items.push({ file, size, pages, pixels, label: label(input, mode, batch.items.length + 1) });
      this.storedBytes += size;
      protectDraft(file.filePath);
    } catch (error) {
      file.cleanup();
      throw error;
    }
  }

  async handle(mode: Mode, ctx: BotContext, raw: string) {
    const input = ctx.media ?? ctx.quoted?.media;
    const cmd = this.prefix + mode;
    const photo = mode === "pdf";
    const valid = input && (photo ? mediaKind(input) === "image" : isPdf(input));
    const hint = `Balas ${photo ? "foto" : "dokumen PDF"} dengan ${cmd} atau gunakan ${cmd} mulai untuk beberapa berkas.\n` +
      `Pilihan: ${cmd} mulai | tambah | status | selesai [api] | batal. Opsi api mengunggah file ke iLoveAPI.`;
    const text = raw.trim().toLowerCase().replace(/\s+/g, " ");
    const remote = text === "selesai api" || (photo && text === "api");
    const arg = remote ? (text === "api" ? "" : "selesai") : text;
    if (remote && !this.api) {
      markCommandFailure("belum dikonfigurasi");
      await ctx.reply("iLoveAPI belum dikonfigurasi. Gunakan perintah tanpa api.");
      return;
    }
    const api = remote ? this.api : undefined;
    if (photo && !arg && input && valid) {
      await runLocalJob(ctx, this.service, api ? "analysis" : "heavy", async output => {
        const { file } = await downloadPdfInput(ctx, input);
        try { return await makeDocument(mode, [file.filePath], output("pdf"), api); }
        finally { file.cleanup(); }
      });
      return;
    }
    const parsed = action.safeParse(!arg && !photo && valid ? "tambah" : arg);
    if (!parsed.success) { markInvalidInput(); await ctx.reply(hint); return; }
    const op = parsed.data;
    const key = mode + draftKey(ctx);
    const current = this.drafts.get(key);
    if (op === "status") {
      await ctx.reply(current ? summary(current, cmd) : `Belum ada draf. Gunakan ${cmd} mulai.`, { linkPreview: false });
      return;
    }
    if (current?.busy) { markCommandLimited(); await ctx.reply("Draf masih diproses. Tunggu sampai pekerjaan sebelumnya selesai."); return; }
    if (op === "mulai" && current) {
      markInvalidInput();
      await ctx.reply(`Draf masih aktif. Gunakan ${cmd} status atau ${cmd} batal.`);
      return;
    }
    if (op === "batal" || op === "selesai") {
      if (!current) { markInvalidInput(); await ctx.reply(`Belum ada draf. Gunakan ${cmd} mulai.`); return; }
      if (op === "batal") {
        this.discard(key, current);
        await ctx.reply("Draf dibatalkan dan berkas sementara dihapus.");
        return;
      }
      if (current.items.length < (photo ? 1 : 2)) {
        markInvalidInput();
        await ctx.reply(`Tambahkan minimal ${photo ? "1 foto" : "2 PDF"} dengan ${cmd} tambah.`);
        return;
      }
      current.busy = true;
      clearTimeout(current.timer);
      try {
        const files = current.items.map(x => x.file.filePath);
        const sent = await runLocalJob(ctx, this.service, api ? "analysis" : "heavy", output => {
          requireAccess();
          return makeDocument(mode, files, output("pdf"), api);
        });
        if (sent) this.discard(key, current);
      } finally {
        current.busy = false;
        if (current.revoked) this.discard(key, current);
        else if (this.drafts.get(key) === current) this.arm(key, current);
      }
      return;
    }
    if ((op === "tambah" || input) && !valid) { markInvalidInput(); await ctx.reply(hint); return; }
    if (!current && this.drafts.size >= 12) { markCommandLimited(); await ctx.reply("Draf PDF sedang penuh. Coba beberapa menit lagi."); return; }
    const batch: Batch = current ?? { items: [], revision: new AbortController(), busy: false };
    if (!current) batch.detach = onAccessRevoked(() => {
      if (batch.busy) {
        batch.revision.abort();
        batch.revoked = true;
        this.drafts.delete(key); // Free the slot now. The active worker releases files in finally.
      } else this.discard(key, batch);
    });
    this.drafts.set(key, batch);
    if (!input) {
      this.arm(key, batch);
      await ctx.reply(summary(batch, cmd), { linkPreview: false });
      return;
    }
    batch.busy = true;
    clearTimeout(batch.timer);
    try {
      await runLocalJob(ctx, this.service, "heavy", async () => {
        await this.append(batch, mode, ctx, input);
        return summary({ ...batch, busy: false }, cmd);
      });
    } finally {
      batch.busy = false;
      if (batch.revoked || (!current && !batch.items.length)) this.discard(key, batch);
      else this.arm(key, batch);
    }
  }
}
