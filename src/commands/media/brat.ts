import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import { makeBrat } from "../../services/media/brat.js";
import { runLocalJob, type LocalMedia } from "./local-job.js";

export function bratCommand(service: LocalMedia, prefix: string, animated: boolean): Command {
  const name = animated ? "bratvid" : "brat";
  return {
    name, category: "media", permission: "whitelist", cooldownMs: 2000,
    description: animated ? "Stiker teks animasi kata demi kata berlatar putih." : "Stiker teks hitam berlatar putih.",
    usage: name + " <teks> atau balas pesan teks",
    async run(ctx, _args, raw) {
      const text = raw.trim() || ctx.quoted?.text?.trim();
      if (!text) {
        markInvalidInput();
        await ctx.reply(`Gunakan ${prefix}${name} halo bro atau balas pesan teks.`);
        return;
      }
      await runLocalJob(ctx, service, animated ? "heavy" : "light", async output => {
        const filePath = output("webp");
        await makeBrat(text, animated, filePath, service.defaultPackMeta);
        return { kind: "sticker", filePath, isAnimated: animated };
      });
    },
  };
}

export function createBratCommand(service: LocalMedia, prefix = "."): Command {
  return bratCommand(service, prefix, false);
}
