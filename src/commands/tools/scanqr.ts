import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import { scanQr } from "../../services/media/qr.js";
import { mediaKind, runLocalJob, withInput, type LocalMedia } from "../media/local-job.js";

export function createScanQrCommand(service: LocalMedia, prefix = "."): Command {
  return {
    name: "scanqr", category: "tools", permission: "whitelist", cooldownMs: 2000,
    description: "Baca isi QR sebagai teks tanpa membuka tautan.", usage: "scanqr (balas gambar)",
    async run(ctx) {
      const media = ctx.media ?? ctx.quoted?.media;
      if (!media || mediaKind(media) !== "image") {
        markInvalidInput();
        await ctx.reply(`Balas gambar QR dengan ${prefix}scanqr.`);
        return;
      }
      await runLocalJob(ctx, service, "light", () => withInput(ctx, media, scanQr));
    },
  };
}
