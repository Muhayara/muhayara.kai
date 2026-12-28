import { sendConfirmed, sendConfirmedSound } from "../../core/delivery.js";
import { markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type {
  Command,
  DownloadedInboundMedia,
  InboundMediaDescriptor,
} from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";
import type { StickerExifMetadata } from "../../services/media/webp-exif.js";

function parseWatermarkMeta(
  rawArgs: string,
  fallback: StickerExifMetadata,
): StickerExifMetadata {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return {
      packName: fallback.packName,
      publisher: fallback.publisher,
    };
  }

  if (trimmed.includes("|")) {
    const [rawPack, ...restAuthor] = trimmed.split("|");
    const packName = (rawPack ?? "").trim() || fallback.packName;
    const publisher = restAuthor.join("|").trim() || fallback.publisher;
    return { packName, publisher };
  }

  return {
    packName: trimmed,
    publisher: fallback.publisher,
  };
}

export function createWmCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "wm",
    aliases: ["take", "swm", "steal"],
    category: "media",
    description:
      "Ganti nama pack & author stiker (statis, animasi, maupun Sound Sticker) tanpa mengurangi kualitas visual atau audio.",
    usage: "wm [Nama Pack | Author]",
    permission: "whitelist",
    cooldownMs: 2_000,
    async run(ctx, _args, rawArgs) {
      const quotedMedia = ctx.quoted?.media;
      if (!quotedMedia || quotedMedia.kind !== "sticker") {
        markInvalidInput();
        await ctx.reply(
          [
            "🏷️ *Ganti Identitas Stiker (Zero Quality Loss)*",
            `Silakan *reply* sebuah stiker (biasa, animasi, atau Sound Sticker) dengan:`,
            `• \`${defaultPrefix}wm\` — Pakai nama pack & author default bot`,
            `• \`${defaultPrefix}wm Nama Pack Baru\` — Ganti nama pack saja`,
            `• \`${defaultPrefix}wm Nama Pack | Nama Author\` — Ganti pack & author sekaligus`,
            `• \`${defaultPrefix}wm | Nama Author\` — Ganti author saja`,
          ].join("\n"),
        );
        return;
      }

      if (!ctx.downloadMedia) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply("⚠️ Pengunduh media belum siap.");
        return;
      }

      void ctx.react("⏳").catch(() => {});

      let downloadedSticker: DownloadedInboundMedia | null = null;
      let downloadedAudio: DownloadedInboundMedia | null = null;

      try {
        const stickerPromise = ctx.downloadMedia(quotedMedia, 10 * 1024 * 1024);

        let audioPromise: Promise<DownloadedInboundMedia | null> = Promise.resolve(null);
        if (quotedMedia.pairedAudioMessage) {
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

        const packMeta = parseWatermarkMeta(rawArgs, stickerService.defaultPackMeta);
        const rewritten = await stickerService.rewriteStickerMetadata({
          actorId: ctx.senderId,
          stickerPath: downloadedSticker!.filePath,
          packMeta,
        });

        try {
          if (downloadedAudio && ctx.sendSoundSticker) {
            await sendConfirmedSound(ctx, {
              stickerFilePath: rewritten.filePath,
              audioFilePath: downloadedAudio.filePath,
              audioSeconds: Math.max(1, Math.min(30, Math.round(quotedMedia.seconds ?? 5))),
              isAnimated: true,
            });
            await ctx.react("🔊").catch(() => {});
          } else if (rewritten.hasSoundSha256 && !downloadedAudio) {
            markCommandFailure();
            void ctx.react("❌").catch(() => {});
            await ctx.reply(
              "⚠️ Ini adalah *Sound Sticker*, tetapi audio aslinya tidak ikut terkirim pada pesan kutipan lama ini. Silakan kirim ulang stiker bersuara tersebut terlebih dulu lalu *reply* dengan `" +
                `${defaultPrefix}wm` +
                "` agar audionya tetap utuh.",
            );
          } else {
            await sendConfirmed(ctx, {
              kind: "sticker",
              filePath: rewritten.filePath,
              isAnimated: rewritten.isAnimated,
            });
            await ctx.react("✅").catch(() => {});
          }
        } finally {
          rewritten.cleanup();
        }
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        void ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *Watermark Stiker:* ${msg}`);
      } finally {
        downloadedSticker?.cleanup();
        downloadedAudio?.cleanup();
      }
    },
  };
}
