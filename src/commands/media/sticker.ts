import { sendConfirmed } from "../../core/delivery.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import { markInvalidInput, markCommandFailure } from "../../services/health/command-perf.js";
import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import {
  extractStickerMediaOverrides,
  HARD_MAX_EXPLICIT_FPS,
  MAX_STICKER_DURATION_SEC,
  parseStickerCommandOptions,
  type StickerService,
} from "../../services/media/sticker-service.js";

function pickStickerSourceMedia(
  direct?: InboundMediaDescriptor | null,
  quoted?: InboundMediaDescriptor | null,
): InboundMediaDescriptor | null {
  for (const candidate of [direct, quoted]) {
    if (!candidate) continue;
    if (candidate.kind === "image" || candidate.kind === "video") {
      return candidate;
    }
    if (
      candidate.kind === "document" &&
      (candidate.mimetype.startsWith("image/") || candidate.mimetype.startsWith("video/"))
    ) {
      return candidate;
    }
  }
  return null;
}

export function createStickerCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "s",
    aliases: ["sticker", "stiker"],
    category: "media",
    description:
      "Ubah foto, GIF, atau video menjadi stiker WhatsApp utuh tanpa crop (tambahkan 'crop', 'atas', atau 'bawah' jika ingin di-crop 1:1).",
    usage: "s [crop|atas|bawah|full] [64p|144p|256p|512p|hd] [50s] [10fps] [Nama Pack | Author]",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, _args, rawArgs) {
      const target = pickStickerSourceMedia(ctx.media, ctx.quoted?.media);
      if (!target) {
        markInvalidInput();
        await ctx.reply(
          [
            "*Sticker Maker (Default Utuh / Full Tanpa Crop)*",
            `• Kirim/reply foto, GIF, atau video (utuh tanpa crop): \`${defaultPrefix}s\``,
            `• Mode crop 1:1 tengah: \`${defaultPrefix}s crop\``,
            `• Mode crop bagian atas/bawah: \`${defaultPrefix}s atas\` atau \`${defaultPrefix}s bawah\``,
            `• Opsi resolusi gambar statis: \`${defaultPrefix}s 64p\` (burik), \`${defaultPrefix}s 144p\`, \`${defaultPrefix}s 256p\`, \`${defaultPrefix}s hd\``,
            `• Kustom nama pack: \`${defaultPrefix}s Pack Keren | Kai\` atau \`${defaultPrefix}s crop Pack Keren | Kai\``,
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
      const downloaded = await ctx.downloadMedia(target, 25 * 1024 * 1024);

      try {
        const { maxDurationSec, maxBytes, maxFps, resolution, cleanedRawArgs } =
          extractStickerMediaOverrides(rawArgs, {
            maxAllowedBytes: stickerService.maxSoundStickerBytes,
            maxAllowedFps: HARD_MAX_EXPLICIT_FPS,
            hardMaxSec: MAX_STICKER_DURATION_SEC,
          });
        const { cropMode, packMeta } = parseStickerCommandOptions(
          cleanedRawArgs,
          stickerService.defaultPackMeta,
          "full",
        );
        const forceAnimated =
          target.kind === "video" ||
          target.mimetype.includes("gif") ||
          target.mimetype.startsWith("video/");

        const generated = await stickerService.createSticker({
          actorId: ctx.senderId,
          inputPath: downloaded.filePath,
          forceAnimated,
          packMeta,
          cropMode,
          ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(maxFps !== undefined ? { maxFps } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
        });

        try {
          await sendConfirmed(ctx, {
            kind: "sticker",
            filePath: generated.filePath,
            isAnimated: generated.isAnimated,
          });
          await ctx.react("✅").catch(() => {});
        } finally {
          generated.cleanup();
        }
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        void ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *Sticker Maker:* ${msg}`);
      } finally {
        downloaded.cleanup();
      }
    },
  };
}
