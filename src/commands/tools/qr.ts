import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import { createQr } from "../../services/media/qr.js";
import { runLocalJob, type LocalMedia } from "../media/local-job.js";

export function createQrCommand(service: LocalMedia, prefix = "."): Command {
  return {
    name: "qr", category: "tools", permission: "whitelist", cooldownMs: 2000,
    description: "Buat QR dari teks atau tautan secara lokal.", usage: "qr <teks> atau balas pesan teks",
    async run(ctx, _args, raw) {
      const text = raw.trim() || ctx.quoted?.text?.trim();
      if (!text) {
        markInvalidInput();
        await ctx.reply(`Gunakan ${prefix}qr halo atau balas pesan teks.`);
        return;
      }
      await runLocalJob(ctx, service, "light", async output => {
        const filePath = output("png");
        await createQr(text, filePath);
        return { kind: "image", filePath, mimetype: "image/png" };
      });
    },
  };
}
