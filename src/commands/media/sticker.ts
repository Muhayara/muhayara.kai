import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";
import type { StickerExifMetadata } from "../../services/media/webp-exif.js";

function parseCustomPackMeta(
  rawArgs: string,
  fallback: StickerExifMetadata,
): StickerExifMetadata {
  const cleaned = rawArgs.trim();
  if (!cleaned) return fallback;
  const parts = cleaned.split("|").map((p) => p.trim());
  const packName = (parts[0] || fallback.packName).slice(0, 48);
  const publisher = (parts[1] ?? fallback.publisher).slice(0, 48);
  return { packName, publisher };
}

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
    description: "Ubah foto, GIF, atau video pendek menjadi stiker WhatsApp (statis/animasi).",
    usage: "s [Nama Pack | Author]",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, _args, rawArgs) {
      const target = pickStickerSourceMedia(ctx.media, ctx.quoted?.media);
      if (!target) {
        await ctx.reply(
          [
            "🎨 *Sticker Maker*",
            `• Kirim foto/GIF/video pendek dengan caption \`${defaultPrefix}s\``,
            `• Atau *reply* foto/video dengan \`${defaultPrefix}s\``,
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
        const packMeta = parseCustomPackMeta(rawArgs, stickerService.defaultPackMeta);
        const forceAnimated =
          target.kind === "video" ||
          target.mimetype.includes("gif") ||
          target.mimetype.startsWith("video/");

        const generated = await stickerService.createSticker({
          actorId: ctx.senderId,
          inputPath: downloaded.filePath,
          forceAnimated,
          packMeta,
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
