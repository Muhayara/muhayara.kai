import { z } from "zod";
import { draftKey } from "../../core/draft-key.js";
import type { Command } from "../../core/types.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { requireAccess } from "../../services/group-access.js";
import { markCommandFailure } from "../../services/health/command-perf.js";
import { formatQueueWait, MediaQueueFullError } from "../../services/media-job-queue.js";
import { sendSingleDownloadedFile } from "./shared.js";

const code = z.string().regex(/^[0-9a-f]{10}$/);
const input = z.union([z.tuple([code]), z.tuple([code, z.string().regex(/^[1-9]\d{0,2}$/)])]);

export function createUlangCommand(dl: DownloaderService): Command {
  return {
    name: "ulang", category: "downloader", permission: "whitelist", cooldownMs: 2000,
    description: "Ulangi item album TikTok atau Instagram yang gagal di chat ini.",
    usage: "ulang <kode> [nomor]",
    async run(ctx, args) {
      const parsed = input.safeParse(args);
      if (!parsed.success) {
        await ctx.reply("Gunakan `.ulang <kode>` dari laporan album atau `.ulang <kode> 2` untuk nomor 2.");
        return;
      }
      const [id, index] = parsed.data;
      const claim = dl.retries.claim(draftKey(ctx), id, index ? Number(index) : undefined);
      if (!claim) {
        markCommandFailure();
        await ctx.reply("Tiket atau nomor item tidak tersedia untukmu di chat ini.");
        return;
      }
      const sent: number[] = [];
      let attempted = false;
      try {
        const result = await dl.retryAlbum(claim.platform, claim.sources, claim.current,
          (ahead, job) => ctx.reply(formatQueueWait(ahead, job)));
        attempted = true;
        try {
          for (const file of result.files) {
            requireAccess();
            if (!claim.current()) break;
            try {
              if (!await sendSingleDownloadedFile(ctx, file)) break;
              sent.push(file.sourceIndex!);
            } catch (err) {
              if (err instanceof JobCancelledError) throw err;
              break;
            }
          }
        } finally { await result.cleanup(); }
      } catch (err) {
        if (err instanceof JobCancelledError || err instanceof MediaQueueFullError) throw err;
        markCommandFailure();
        await ctx.reply("Gagal memproses ulang album.");
        return;
      } finally {
        const summary = claim.finish(attempted, sent.length);
        if (summary && summary.eligible && summary.confirmed === summary.total)
          dl.recordDelivery(ctx.senderId, claim.platform, summary.confirmed, summary.total, false);
      }
      const failed = claim.sources.map(s => s.sourceIndex).filter(i => !sent.includes(i));
      if (failed.length) markCommandFailure();
      await ctx.reply([
        `WhatsApp mengonfirmasi ${sent.length} dari ${claim.sources.length} item yang diulang.`,
        failed.length ? "Gagal atau belum terkonfirmasi • nomor " + failed.join(", ") + ". Periksa chat sebelum mencoba lagi." : "",
      ].filter(Boolean).join("\n"));
    },
  };
}
