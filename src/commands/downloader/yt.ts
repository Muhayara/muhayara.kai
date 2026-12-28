import { safeErrorText } from "../../utils/logger.js";
import { downloadSignal, withGroupSignal } from "../../services/group-access.js";
import type { MediaCapacity } from "../../services/media-capacity.js";
import { JobCancelledError, replyGuard } from "../../services/command-jobs.js";
import { markInvalidInput, markCommandFailure } from "../../services/health/command-perf.js";
import { MEDIA_QUEUE_FULL_MESSAGE, MediaQueueFullError } from "../../services/media-job-queue.js";
import { draftKey } from "../../core/draft-key.js";
import { DeliveryError } from "../../core/delivery.js";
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
  capacity?: MediaCapacity,
): Command {
  return {
    name: "yt",
    aliases: ["youtube"],
    category: "downloader",
    description: "Analisa & unduh video/MP3 YouTube dengan pilihan resolusi (360p-1080p / MP3).",
    usage: "yt [360|480|720|1080|mp3|<nomor_pilihan>] <link_youtube>",
    permission: "whitelist",
    cooldownMs: 2_500,
    captureDraft(ctx, args) {
      if (args.length !== 1 || !/^[1-9]\d*$/.test(args[0]!)) return;
      const key = draftKey(ctx);
      const menu = downloader.getPendingYoutubeChoice(key);
      return { current: () => downloader.getPendingYoutubeChoice(key) === menu };
    },
    async run(ctx, args, rawArgs) {
      const key = draftKey(ctx);
      const firstArg = args[0]?.trim().toLowerCase();
      const transfer = (task: (current: () => boolean) => Promise<void>, keepMenu = false) =>
        downloader.withYoutubeRequest(key, (current, signal) => downloadSignal.run(withGroupSignal(signal), () =>
          capacity ? capacity.run(ctx, () => task(current)) : task(current)), keepMenu);
      const outdated = () => {
        markInvalidInput();
        return ctx.reply("Menu YouTube ini sudah tidak aktif. Gunakan menu terbaru di chat ini.");
      };

      // 1. User memilih nomor dari hasil analisa `.yt <link>` sebelumnya (contoh: `.yt 2` atau `.yt 0`)
      if (firstArg && /^\d+$/.test(firstArg) && args.length === 1) {
        const pending = downloader.getPendingYoutubeChoice(key);
        if (ctx.quoted?.stanzaId && ctx.quoted.stanzaId !== pending?.menuId) {
          await outdated();
          return;
        }
        const choiceNum = Number(firstArg);
        if (choiceNum === 0 && downloader.cancelYoutubeRequest(key)) {
          await ctx.reply("🚫 Pilihan YouTube dibatalkan.");
          return;
        }
        if (!pending) {
          markInvalidInput();
          await ctx.reply(
            `Tidak ada pilihan kualitas YouTube yang aktif (atau sudah lewat 10 menit). Kirim ulang \`${defaultPrefix}yt <link>\`.`,
          );
          return;
        }

        const chosen = pending.options[choiceNum - 1];
        if (!chosen) {
          markInvalidInput();
          await ctx.reply(
            `⚠️ Pilihan nomor tidak valid. Ketik \`${defaultPrefix}yt 1\` s/d \`${defaultPrefix}yt ${pending.options.length}\`, atau \`${defaultPrefix}yt 0\` untuk batal.`,
          );
          return;
        }

        await transfer(async current => {
          // Admission may have waited behind several uploads. Never consume a replacement menu.
          if (downloader.getPendingYoutubeChoice(key) !== pending) {
            await outdated();
            return;
          }
          const saved = downloader.takeYoutubeVideo(key);
          if (saved) {
            try {
              if (await deliverFiles(ctx, downloader, "yt", [saved.file])) await ctx.react("✅").catch(() => {});
            } finally {
              saved.cleanup();
            }
            return;
          }
          if (downloader.isQueueFull) {
            markCommandFailure(new MediaQueueFullError());
            await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
            return;
          }
          downloader.clearPendingYoutubeChoice(key);
          await runAndDeliverDownload({
            ctx, downloader, platform: "yt", url: pending.url, quality: chosen.key,
            youtubePrefix: defaultPrefix, youtubeCurrent: current,
          });
        }, true);
        return;
      }

      // 2. Cek apakah argumen pertama adalah kualitas langsung (misal `.yt 720 <link>` atau `.yt mp3 <link>`)
      const directQuality = normalizeYoutubeQualityArg(firstArg);
      const urls = extractTargetUrls(ctx, rawArgs);

      if (urls.length === 0) {
        markInvalidInput();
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
        await transfer(async current => {
          for (const url of urls) {
            const accepted = await runAndDeliverDownload({
              ctx, downloader, platform: "yt", url, quality: directQuality,
              youtubePrefix: defaultPrefix, youtubeCurrent: current,
            });
            if (accepted === false) break;
          }
        });
        return;
      }

      // 3. Tanpa argumen kualitas -> Analisa video & tampilkan daftar kualitas + perkiraan ukuran (seperti di muhayara_kai_bot)
      const targetUrl = urls[0];
      if (!targetUrl) return;

      await downloader.withYoutubeRequest(key, async (current, signal) => {
        void ctx.react("🔍").catch(() => {});
        try {
          const info = await downloader.analyzeYoutube(targetUrl, id =>
            current() && ctx.reply(`Pencarian kualitas YouTube #${id} mengantre. Ketik \`${defaultPrefix}batal ${id}\` untuk membatalkan.`),
            signal,
          );
          if (!current()) return markCommandFailure(new JobCancelledError());
          const lines = "unverified" in info ? [
            "*YouTube* • Daftar kualitas belum bisa diperiksa.",
            "Pilih target untuk dicoba dengan bantuan penyedia cadangan. Ketersediaan belum pasti.",
            ...info.options.map((opt, idx) => `${idx + 1}. *${opt.label}*`),
            "0. Batal",
            "",
            `Ketik \`${defaultPrefix}yt 4\` untuk mencoba 1080p. Pilihan berlaku 10 menit.`,
          ] : [
            `🎬 *${info.title}*`,
            `👤 ${info.uploader} • ⏱️ ${formatClock(info.durationSec)}`,
            "",
            "*Pilih kualitas (berlaku 10 menit):*",
            ...info.options.map((opt, idx) =>
              `${idx + 1}. *${opt.label}* (${formatSizeEst(opt.estimatedBytes, downloader.maxWhatsappMb)})`),
            "0. Batal",
            "",
            `👉 Balas dengan mengetik \`${defaultPrefix}yt <angka>\` (contoh: \`${defaultPrefix}yt 1\`).`,
          ];
          const menuId = await replyGuard.run(current, () => ctx.reply(lines.join("\n")));
          if (!current()) return markCommandFailure(new JobCancelledError());
          if (!menuId) return markCommandFailure(new DeliveryError("unconfirmed"));
          downloader.setPendingYoutubeChoice(key, {
            menuId, url: targetUrl, title: info.title,
            options: info.options.map(o => ({ key: o.key, label: o.label })),
          });
          await ctx.react("unverified" in info ? "📋" : "✅").catch(() => {});
        } catch (err) {
          if (err instanceof JobCancelledError) throw err;
          if (!current()) return markCommandFailure(new JobCancelledError());
          markCommandFailure(err);
          void ctx.react("❌").catch(() => {});
          const msg = safeErrorText(err);
          await ctx.reply(err instanceof MediaQueueFullError ? MEDIA_QUEUE_FULL_MESSAGE : `❌ *YouTube:* ${msg}`);
        }
      });
    },
  };
}
