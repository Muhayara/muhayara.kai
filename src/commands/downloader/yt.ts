import { JobCancelledError } from "../../services/command-jobs.js";
import { markCommandFailure } from "../../services/health/command-perf.js";
import { MEDIA_QUEUE_FULL_MESSAGE, MediaQueueFullError } from "../../services/media-job-queue.js";
import { draftKey } from "../../core/draft-key.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { normalizeYoutubeQualityArg } from "../../services/downloader/providers/youtube.js";
import { extractTargetUrls, runAndDeliverDownload, deliverFiles } from "./shared.js";

function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
}

function formatSizeEst(bytes: number | null, maxWhatsappMb: number): string {
  if (bytes === null || bytes <= 0) return "ukuran ~?";
  const mb = bytes / (1024 * 1024);
  if (mb > maxWhatsappMb) {
    return `~${mb.toFixed(1)} MB ⚠️ > batas ${maxWhatsappMb} MB`;
  }
  if (mb > 100) {
    return `~${mb.toFixed(1)} MB (Dokumen WA)`;
  }
  return `~${mb.toFixed(1)} MB`;
}

export function createYtCommand(
  downloader: DownloaderService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "yt",
    aliases: ["youtube"],
    category: "downloader",
    description: "Analisa & unduh video/MP3 YouTube dengan pilihan resolusi (360p-1080p / MP3).",
    usage: "yt [360|480|720|1080|mp3|<nomor_pilihan>] <link_youtube>",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, args, rawArgs) {
      const key = draftKey(ctx);
      const firstArg = args[0]?.trim().toLowerCase();

      // 1. User memilih nomor dari hasil analisa `.yt <link>` sebelumnya (contoh: `.yt 2` atau `.yt 0`)
      if (firstArg && /^\d+$/.test(firstArg) && args.length === 1) {
        const pending = downloader.getPendingYoutubeChoice(key);
        if (!pending) {
          await ctx.reply(
            `Tidak ada pilihan kualitas YouTube yang aktif (atau sudah lewat 10 menit). Kirim ulang \`${defaultPrefix}yt <link>\`.`,
          );
          return;
        }

        const choiceNum = Number(firstArg);
        if (choiceNum === 0) {
          downloader.clearPendingYoutubeChoice(key);
          await ctx.reply("🚫 Unduhan YouTube dibatalkan.");
          return;
        }

        const chosen = pending.options[choiceNum - 1];
        if (!chosen) {
          await ctx.reply(
            `⚠️ Pilihan nomor tidak valid. Ketik \`${defaultPrefix}yt 1\` s/d \`${defaultPrefix}yt ${pending.options.length}\`, atau \`${defaultPrefix}yt 0\` untuk batal.`,
          );
          return;
        }

        const saved = downloader.takeYoutubeVideo(key);
        if (saved) {
          try {
            if (!await deliverFiles(ctx, downloader, "yt", [saved.file])) return;
            await ctx.react("✅").catch(() => {});
          } finally {
            saved.cleanup();
          }
          return;
        }

        if (downloader.isQueueFull) {
          markCommandFailure();
          await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
          return;
        }
        downloader.clearPendingYoutubeChoice(key);
        await runAndDeliverDownload({
          ctx,
          downloader,
          platform: "yt",
          url: pending.url,
          quality: chosen.key,
          youtubePrefix: defaultPrefix,
        });
        return;
      }

      // 2. Cek apakah argumen pertama adalah kualitas langsung (misal `.yt 720 <link>` atau `.yt mp3 <link>`)
      const directQuality = normalizeYoutubeQualityArg(firstArg);
      const urls = extractTargetUrls(ctx, rawArgs);

      if (urls.length === 0) {
        await ctx.reply(
          [
            "🎬 *YouTube Downloader*",
            `• Pilih kualitas interaktif: \`${defaultPrefix}yt <link>\``,
            `• Langsung kualitas tertentu: \`${defaultPrefix}yt 720 <link>\` / \`${defaultPrefix}yt 1080 <link>\``,
            `• Langsung Audio MP3: \`${defaultPrefix}yt mp3 <link>\` atau \`${defaultPrefix}yta <link>\``,
          ].join("\n"),
        );
        return;
      }

      if (directQuality) {
        for (const url of urls) {
          const accepted = await runAndDeliverDownload({
            ctx,
            downloader,
            platform: "yt",
            url,
            quality: directQuality,
            youtubePrefix: defaultPrefix,
          });
          if (accepted === false) break;
        }
        return;
      }

      // 3. Tanpa argumen kualitas -> Analisa video & tampilkan daftar kualitas + perkiraan ukuran (seperti di muhayara_kai_bot)
      const targetUrl = urls[0];
      if (!targetUrl) return;

      void ctx.react("🔍").catch(() => {});
      try {
        const info = await downloader.analyzeYoutube(targetUrl, id =>
          ctx.reply(`Pencarian kualitas YouTube #${id} mengantre. Ketik \`${defaultPrefix}batal ${id}\` untuk membatalkan.`),
        );
        downloader.setPendingYoutubeChoice(key, {
          url: targetUrl,
          title: info.title,
          options: info.options.map((o) => ({ key: o.key, label: o.label })),
        });

        if ("unverified" in info) {
          await ctx.reply([
            "*YouTube* • Daftar kualitas belum bisa diperiksa.",
            "Pilih target untuk dicoba dengan bantuan penyedia cadangan. Ketersediaan belum pasti.",
            ...info.options.map((opt, idx) => `${idx + 1}. *${opt.label}*`),
            "0. Batal",
            "",
            `Ketik \`${defaultPrefix}yt 4\` untuk mencoba 1080p. Pilihan berlaku 10 menit.`,
          ].join("\n"));
          await ctx.react("📋").catch(() => {});
          return;
        }

        const optionLines = info.options.map(
          (opt, idx) =>
            `${idx + 1}. *${opt.label}* (${formatSizeEst(opt.estimatedBytes, downloader.maxWhatsappMb)})`,
        );

        const msg = [
          `🎬 *${info.title}*`,
          `👤 ${info.uploader} • ⏱️ ${formatClock(info.durationSec)}`,
          "",
          "*Pilih kualitas (berlaku 10 menit):*",
          ...optionLines,
          "0. Batal",
          "",
          `👉 Balas dengan mengetik \`${defaultPrefix}yt <angka>\` (contoh: \`${defaultPrefix}yt 1\`).`,
        ];

        await ctx.reply(msg.join("\n"));
        await ctx.react("✅").catch(() => {});
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure();
        void ctx.react("❌").catch(() => {});
        if (err instanceof MediaQueueFullError) {
          await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *YouTube:* ${msg}`);
      }
    },
  };
}
