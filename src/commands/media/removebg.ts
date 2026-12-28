import { sendConfirmed } from "../../core/delivery.js";
import { markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import type { StickerService } from "../../services/media/sticker-service.js";

function pickImageOrSticker(
  direct?: InboundMediaDescriptor | null,
  quoted?: InboundMediaDescriptor | null,
): InboundMediaDescriptor | null {
  for (const m of [direct, quoted]) {
    if (!m) continue;
    if (m.kind === "image" || m.kind === "sticker") return m;
    if (m.kind === "document" && m.mimetype.startsWith("image/")) return m;
  }
  return null;
}

export function createRemoveBgCommand(
  downloader: DownloaderService,
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "removebg",
    aliases: ["nobg", "hapusbg"],
    category: "media",
    description: "Hapus latar belakang foto jadi PNG transparan atau langsung jadi Stiker transparan.",
    usage: "removebg [s|stiker] (kirim/reply foto)",
    permission: "whitelist",
    cooldownMs: 5_000,
    async run(ctx, args) {
      if (!ctx.downloadMedia) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply("⚠️ Modul unduh media belum tersedia.");
        return;
      }

      const target = pickImageOrSticker(ctx.media, ctx.quoted?.media);
      if (!target) {
        markInvalidInput();
        await ctx.reply(
          [
            "✂️ *AI Penghapus Background Otomatis*",
            `• \`${defaultPrefix}removebg\` — Kirim/reply foto untuk menjadikannya berkas **PNG Transparan**`,
            `• \`${defaultPrefix}removebg s\` — Hapus background lalu langsung jadikan **Stiker WA Transparan**`,
          ].join("\n"),
        );
        return;
      }

      const sub = (args[0] ?? "").trim().toLowerCase();
      const asSticker = sub === "s" || sub === "stiker" || sub === "sticker";

      void ctx.react("⏳").catch(() => {});
      const downloaded = await ctx.downloadMedia(target, 15 * 1024 * 1024);
      let convertedPng: { readonly filePath: string; cleanup(): void } | null = null;

      try {
        let inputPath = downloaded.filePath;
        if (target.kind === "sticker") {
          convertedPng = await stickerService.convertStickerToPng({
            actorId: ctx.senderId,
            stickerPath: downloaded.filePath,
          });
          inputPath = convertedPng.filePath;
        }

        const nobg = await downloader.removeImageBackground({
          userId: ctx.senderId,
          inputFilePath: inputPath,
        });

        try {
          if (asSticker) {
            const sticker = await stickerService.createSticker({
              actorId: ctx.senderId,
              inputPath: nobg.filePath,
              cropMode: "full",
            });
            try {
              await sendConfirmed(ctx, {
                kind: "sticker",
                filePath: sticker.filePath,
                isAnimated: false,
              });
            } finally {
              sticker.cleanup();
            }
          } else {
            await sendConfirmed(ctx, {
              kind: "document",
              filePath: nobg.filePath,
              fileName: "transparent_nobg.png",
              mimetype: "image/png",
              caption: "✂️ *PNG Transparan (Tanpa Background)*",
            });
          }
          await ctx.react("✂️").catch(() => {});
        } finally {
          nobg.cleanup();
        }
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        void ctx.react("❌").catch(() => {});
        await ctx.reply(`❌ *RemoveBG:* ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        convertedPng?.cleanup();
        downloaded.cleanup();
      }
    },
  };
}
