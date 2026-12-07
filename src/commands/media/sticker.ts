import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import {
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
      "Ubah foto, GIF, atau video menjadi stiker WhatsApp 1:1 (otomatis crop tengah, mendukung mode full/atas/bawah).",
    usage: "s [full|atas|bawah] [Nama Pack | Author]",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, _args, rawArgs) {
      const target = pickStickerSourceMedia(ctx.media, ctx.quoted?.media);
      if (!target) {
        await ctx.reply(
          [
            "🎨 *Sticker Maker (Auto Crop 1:1 Tengah)*",
            `• Kirim/reply foto atau video (9:16 / 16:9 otomatis di-crop 1:1 tengah): \`${defaultPrefix}s\``,
            `• Mode tanpa crop (utuh + padding): \`${defaultPrefix}s full\``,
            `• Mode crop bagian atas/bawah: \`${defaultPrefix}s atas\` atau \`${defaultPrefix}s bawah\``,
            `• Kustom nama pack: \`${defaultPrefix}s Pack Keren | Kai\``,
          ].join("\n"),
        );
        return;
      }

      if (!ctx.downloadMedia) {
        await ctx.reply("⚠️ Pengunduh media belum siap.");
        return;
      }

      await ctx.react("⏳").catch(() => {});
      const downloaded = await ctx.downloadMedia(target, 25 * 1024 * 1024);

      try {
        const { cropMode, packMeta } = parseStickerCommandOptions(
          rawArgs,
          stickerService.defaultPackMeta,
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
        });

        try {
          await ctx.sendMedia({
            kind: "sticker",
            filePath: generated.filePath,
            isAnimated: generated.isAnimated,
          });
          await ctx.react("✅").catch(() => {});
        } finally {
          generated.cleanup();
        }
      } catch (err) {
        await ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *Sticker Maker:* ${msg}`);
      } finally {
        downloaded.cleanup();
      }
    },
  };
}
