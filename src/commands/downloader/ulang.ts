import { DeliveryError } from "../../core/delivery.js";
import type { RetryResult } from "../../services/downloader/album-retries.js";
import { z } from "zod";
import { draftKey } from "../../core/draft-key.js";
import type { Command } from "../../core/types.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { requireAccess } from "../../services/group-access.js";
import { currentTrace, markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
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
        markInvalidInput();
        await ctx.reply("Gunakan `.ulang <kode>` dari laporan album atau `.ulang <kode> 2` untuk nomor 2.");
        return;
      }
      const [id, index] = parsed.data;
      const claim = dl.retries.claim(draftKey(ctx), id, index ? Number(index) : undefined);
      if (!claim) {
        markInvalidInput();
        await ctx.reply("Tiket atau nomor item tidak tersedia untukmu di chat ini.");
        return;
      }
      const results = new Map<number, RetryResult>();
      let remaining: number[] = [];
      let full = false;
      try {
        const result = await dl.retryAlbum(claim.platform, claim.sources, claim.current,
          (ahead, job) => ctx.reply(formatQueueWait(ahead, job)));
        try {
          const ready = new Set(result.files.map(file => file.sourceIndex));
          for (const source of claim.sources) {
            if (!ready.has(source.sourceIndex)) results.set(source.sourceIndex, "download");
          }
          for (const file of result.files) {
            requireAccess();
            if (!claim.current()) break;
            const number = file.sourceIndex!;
            try {
              if (await sendSingleDownloadedFile(ctx, file)) results.set(number, "sent");
              else { results.set(number, "uncertain"); break; }
            } catch (err) {
              if (err instanceof JobCancelledError) throw err;
              if (err instanceof MediaQueueFullError) full = true;
              else results.set(number, err instanceof DeliveryError && err.status === "rejected" ? "rejected" : "uncertain");
              break;
            }
          }
        } finally { await result.cleanup(); }
      } catch (err) {
        if (err instanceof JobCancelledError || err instanceof MediaQueueFullError) throw err;
        markCommandFailure(err);
        await ctx.reply("Gagal memproses ulang album.");
        return;
      } finally {
        const summary = claim.finish(results);
        remaining = summary?.remaining ?? [];
        if (summary && summary.eligible && summary.confirmed === summary.total)
          dl.recordDelivery(ctx.senderId, claim.platform, summary.confirmed, summary.total, false);
      }
      const numbers = (status?: RetryResult) => claim.sources.map(s => s.sourceIndex)
        .filter(i => results.get(i) === status);
      const sent = numbers("sent").length;
      if (sent !== claim.sources.length) {
        const trace = currentTrace();
        if (trace) {
          trace.confirmed = sent;
          trace.expected = claim.sources.length;
        }
        markCommandFailure(full ? new MediaQueueFullError() : numbers("uncertain").length
          ? new DeliveryError("unconfirmed") : numbers("rejected").length ? new DeliveryError("rejected") : undefined);
      }
      const lines = [`WhatsApp mengonfirmasi ${sent} dari ${claim.sources.length} item yang diulang.`];
      const detail = (label: string, ids: number[]) => {
        if (ids.length) lines.push(label + " • nomor " + ids.join(", "));
      };
      detail("Gagal diunduh atau diproses", numbers("download"));
      detail("Ditolak WhatsApp", numbers("rejected"));
      detail("Belum dikonfirmasi WhatsApp, periksa chat", numbers("uncertain"));
      detail(full ? "Antrean penuh, belum dikirim" : "Belum dikirim", numbers());
      if (remaining.length) lines.push(`Masih tersedia ${remaining.join(", ")} • ${dl.prefix}ulang ${id} (masa berlaku tetap).`);
      await ctx.reply(lines.join("\n"));
    },
  };
}
