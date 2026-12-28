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

export function createHdCommand(
  downloader: DownloaderService,
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "hd",
    aliases: ["remini", "upscale", "jernih"],
    category: "media",
    description: "Tingkatkan ketajaman & resolusi foto/stiker menjadi Ultra HD via JereXD AI.",
    usage: "hd [2|4] (kirim/reply foto atau stiker)",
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
            "✨ *AI Ultra HD Photo Enhancer*",
            `Kirim atau *reply* foto/stiker dengan \`${defaultPrefix}hd\` (2x cepat) atau \`${defaultPrefix}hd 4\` (4x Super HD).`,
          ].join("\n"),
        );
        return;
      }

      const scale: "2" | "4" = args[0]?.trim() === "4" || args[0]?.trim().toLowerCase() === "4x" ? "4" : "2";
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

        const enhanced = await downloader.enhanceImageToHd({
          userId: ctx.senderId,
          inputFilePath: inputPath,
          scale,
        });

        try {
          await sendConfirmed(ctx, {
            kind: "image",
            filePath: enhanced.filePath,
            mimetype: "image/png",
            caption: `✨ *Ultra HD ${scale}x* _(${enhanced.engine})_`,
          });
          await ctx.react("✨").catch(() => {});
        } finally {
          enhanced.cleanup();
        }
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        void ctx.react("❌").catch(() => {});
        await ctx.reply(`❌ *AI HD:* ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        convertedPng?.cleanup();
        downloaded.cleanup();
      }
    },
  };
}
