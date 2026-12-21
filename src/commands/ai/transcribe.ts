import { z } from "zod";
import type { Command } from "../../core/types.js";
import { durationError, transcript, type Speech } from "../../services/ai/transcribe.js";
import { mediaKind, runLocalJob, withInput, type LocalMedia } from "../media/local-job.js";

export function createTranscribeCommand(service: LocalMedia, speech: Speech, prefix = "."): Command {
  return {
    name: "transcribe", category: "ai", permission: "whitelist", cooldownMs: 5000,
    description: "Transkripsi lokal VN, audio atau video sampai 5 menit. Bahasa awal Indonesia.",
    usage: "transcribe [id|en|auto] (balas media)",
    async run(ctx, _, raw) {
      const lang = z.enum(["id", "en", "auto"]).safeParse(raw.trim().toLowerCase() || "id");
      const media = ctx.media ?? ctx.quoted?.media;
      if (!lang.success || !media || !(media.kind === "audio" || mediaKind(media) === "video" ||
          (media.kind === "document" && /^audio\//i.test(media.mimetype)))) {
        await ctx.reply(`Balas VN, audio atau video dengan ${prefix}transcribe [id|en|auto].`);
        return;
      }
      if ((media.seconds ?? 0) > 300) { await ctx.reply(durationError); return; }
      await runLocalJob(ctx, service, "heavy", output => withInput(ctx, media, async file =>
        transcript(await speech(file, output("pcm"), lang.data), output)));
    },
  };
}
