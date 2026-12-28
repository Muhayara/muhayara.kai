import { sendConfirmed } from "../../core/delivery.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import { markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import type {
  Command,
  DownloadedInboundMedia,
  InboundMediaDescriptor,
} from "../../core/types.js";
import { formatQueueWait, MEDIA_QUEUE_FULL_MESSAGE, MediaQueueFullError } from "../../services/media-job-queue.js";
import type { StickerReverseMode, StickerService } from "../../services/media/sticker-service.js";

function parseReverseMode(triggerOrArg: string, rawText: string): StickerReverseMode {
  const arg = triggerOrArg.trim().toLowerCase();
  const cmdWord = rawText.trim().split(/\s+/)[0]?.toLowerCase() ?? "";

  if (arg === "mp3" || arg === "audio" || cmdWord.endsWith("tomp3")) {
    return "mp3";
  }
  if (arg === "png" || arg === "img" || cmdWord.endsWith("topng")) {
    return "png";
  }
  if (arg === "webm") return "webm";
  if (arg === "gif" || cmdWord.endsWith("togif")) {
    return "gif";
  }
  if (arg === "vid" || arg === "video" || arg === "mp4" || cmdWord.endsWith("tovid")) {
    return "video";
  }
  return "auto";
}

export function createToImgCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "toimg",
    aliases: ["topng", "togif", "tovid"],
    category: "media",
    description:
      "Ubah stiker ke media asli: stiker biasa → PNG, stiker animasi → GIF, stiker bersuara → Video / MP3.",
    usage: "toimg [mp3 | video | gif | png | webm]",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, args) {
      const quotedMedia = ctx.quoted?.media;
      if (!quotedMedia || quotedMedia.kind !== "sticker") {
        markInvalidInput();
        await ctx.reply(
          [
            "*Konversi Stiker ke Gambar / GIF / Video / MP3*",
            `Silakan *reply* sebuah stiker dengan:`,
            `• \`${defaultPrefix}toimg\` — Otomatis: PNG (statis), GIF (animasi), atau video MP4 bersuara`,
            `• \`${defaultPrefix}toimg mp3\` (atau \`${defaultPrefix}tomp3\`) — Ekstrak suara stiker audio menjadi file MP3`,
            `• \`${defaultPrefix}toimg webm\` — Dokumen WebM untuk mempertahankan transparansi stiker bersuara`,
            `• \`${defaultPrefix}toimg png\` — Ambil gambar statis PNG`,
          ].join("\n"),
        );
        return;
      }

      if (!ctx.downloadMedia) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply("⚠️ Pengunduh media belum siap.");
        return;
      }

      const mode = parseReverseMode(args[0] ?? "", ctx.text);
      if (mode === "mp3" && !quotedMedia.pairedAudioMessage) {
        markInvalidInput();
        await ctx.reply("⚠️ Stiker yang di-reply tidak memiliki suara (bukan Sound Sticker).");
        return;
      }

      if (stickerService.isQueueFull) {
        markCommandFailure(new MediaQueueFullError());
        await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
        return;
      }

      void ctx.react("⏳").catch(() => {});

      let downloadedSticker: DownloadedInboundMedia | null = null;
      let downloadedAudio: DownloadedInboundMedia | null = null;

      try {
        const stickerPromise: Promise<DownloadedInboundMedia | null> =
          mode !== "mp3"
            ? ctx.downloadMedia(quotedMedia, 10 * 1024 * 1024)
            : Promise.resolve(null);

        let audioPromise: Promise<DownloadedInboundMedia | null> = Promise.resolve(null);
        if (quotedMedia.pairedAudioMessage && mode !== "png") {
          const pairedAudioDescriptor: InboundMediaDescriptor = {
            kind: "audio",
            mimetype:
              typeof quotedMedia.pairedAudioMessage.mimetype === "string"
                ? quotedMedia.pairedAudioMessage.mimetype
                : "audio/ogg; codecs=opus",
            fileName: "sticker_sound.ogg",
            fileLengthBytes: null,
            seconds: quotedMedia.seconds,
            isAnimated: false,
            rawMediaMessage: quotedMedia.pairedAudioMessage,
          };
          audioPromise = ctx.downloadMedia(pairedAudioDescriptor, 8 * 1024 * 1024);
        }

        const [stickerSettled, audioSettled] = await Promise.allSettled([
          stickerPromise,
          audioPromise,
        ]);

        if (stickerSettled.status === "fulfilled") {
          downloadedSticker = stickerSettled.value;
        }
        if (audioSettled.status === "fulfilled") {
          downloadedAudio = audioSettled.value;
        }
        if (stickerSettled.status === "rejected") {
          throw stickerSettled.reason;
        }
        if (audioSettled.status === "rejected") {
          throw audioSettled.reason;
        }

        const converted = await stickerService.convertStickerMedia({
          actorId: ctx.senderId,
          stickerPath: downloadedSticker ? downloadedSticker.filePath : "",
          audioPath: downloadedAudio ? downloadedAudio.filePath : null,
          mode,
          onQueued: (jobsAhead, id) => ctx.reply(formatQueueWait(jobsAhead, id)),
        });

        try {
          if (converted.kind === "png") {
            await sendConfirmed(ctx, {
              kind: "image",
              filePath: converted.filePath,
              mimetype: "image/png",
            });
          } else if (converted.kind === "gif") {
            await sendConfirmed(ctx, {
              kind: "video",
              filePath: converted.filePath,
              mimetype: "video/mp4",
              gifPlayback: true,
            });
          } else if (converted.kind === "webm") {
            await sendConfirmed(ctx, {
              kind: "document",
              filePath: converted.filePath,
              fileName: "sound-sticker.webm",
              mimetype: "video/webm",
              caption: `🔊 Audio dan transparansi dipertahankan. Reply dokumen ini dengan \`${defaultPrefix}sac\` untuk membuat stiker suara.`,
            });
          } else if (converted.kind === "video") {
            await sendConfirmed(ctx, {
              kind: "video",
              filePath: converted.filePath,
              mimetype: "video/mp4",
              caption: quotedMedia.pairedAudioMessage
                ? `🔊 Reply video ini dengan \`${defaultPrefix}sac\` untuk membuat stiker suara. Gunakan \`${defaultPrefix}toimg webm\` pada stiker asli untuk mempertahankan transparansi.`
                : undefined,
            });
          } else if (converted.kind === "mp3") {
            await sendConfirmed(ctx, {
              kind: "audio",
              filePath: converted.filePath,
              mimetype: "audio/mpeg",
              ptt: false,
              fileName: "sticker_sound.mp3",
            });
          }
        } finally {
          converted.cleanup();
        }

        await ctx.react("✅").catch(() => {});
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        if (err instanceof MediaQueueFullError) {
          await ctx.reply(err.message);
          return;
        }
        void ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *Konversi Stiker Gagal:* ${msg}`);
      } finally {
        downloadedSticker?.cleanup();
        downloadedAudio?.cleanup();
      }
    },
  };
}
