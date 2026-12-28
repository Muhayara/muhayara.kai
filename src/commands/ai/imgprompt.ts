import { markInvalidInput, markCommandFailure, preparationNotice } from "../../services/health/command-perf.js";
import { computeQueue } from "../../services/media/resources.js";
import type { Command } from "../../core/types.js";
import { analyze, type Analyzer } from "../../services/ai/analyze.js";
import { LocalMediaError, readPhoto } from "../../services/media/local-media.js";
import { mediaKind, runLocalJob, withInput, type LocalMedia } from "../media/local-job.js";

export function createImgPromptCommand(service: LocalMedia, ai: Analyzer, prefix = "."): Command {
  return {
    name: "imgprompt", category: "ai", permission: "whitelist", cooldownMs: 6000,
    description: "Kirim foto ke Gemini untuk membuat prompt bahasa Inggris tanpa riwayat .ai.",
    usage: "imgprompt (balas foto)",
    async run(ctx) {
      const media = ctx.media ?? ctx.quoted?.media;
      if (!media || mediaKind(media) !== "image") {
        markInvalidInput();
        await ctx.reply(`Balas foto dengan ${prefix}imgprompt. Foto akan dikirim ke Gemini.`);
        return;
      }
      if (!ai.isConfigured) { markCommandFailure("belum dikonfigurasi"); await ctx.reply("Gemini belum dikonfigurasi."); return; }
      await runLocalJob(ctx, service, "analysis", () => withInput(ctx, media, async file => {
        const { photo, info: meta } = await readPhoto(file);
        const render = () => photo.resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
          .flatten({ background: "white" }).jpeg({ quality: 85 }).toBuffer();
        const buffer = await (meta.width * meta.height > 2_000_000 ? computeQueue.add(render) : render());
        if (!await preparationNotice(() => ctx.reply("Foto dikirim ke Gemini untuk membuat prompt tanpa riwayat .ai.")))
          throw new LocalMediaError("Pemberitahuan gagal dikirim. Foto tidak diunggah.");
        return analyze(ai, "prompt", buffer.toString("base64"));
      }));
    },
  };
}
