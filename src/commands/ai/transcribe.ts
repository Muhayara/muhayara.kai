import { markInvalidInput, markCommandFailure, preparationNotice } from "../../services/health/command-perf.js";
import { z } from "zod";
import { DEFAULT_MAX_INBOUND_MEDIA_BYTES, type Command } from "../../core/types.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { durationError, speechSetup, transcript, type Speech } from "../../services/ai/transcribe.js";
import { mediaKind, runLocalJob, withInput, type LocalMedia } from "../media/local-job.js";

export function createTranscribeCommand(service: LocalMedia, speech: Speech | undefined, prefix = "."): Command {
  return {
    name: "transcribe", category: "ai", permission: "whitelist", cooldownMs: 5000,
    description: "Kirim suara dari VN, audio atau video ke Groq Whisper. Maksimal 5 menit, bahasa awal Indonesia.",
    usage: "transcribe [id|en|auto] (balas media)",
    async run(ctx, _, raw) {
      const lang = z.enum(["id", "en", "auto"]).safeParse(raw.trim().toLowerCase() || "id");
      const media = ctx.media ?? ctx.quoted?.media;
      if (!lang.success || !media || !(media.kind === "audio" || mediaKind(media) === "video" ||
          (media.kind === "document" && /^audio\//i.test(media.mimetype)))) {
        markInvalidInput();
        await ctx.reply(`Balas VN, audio atau video dengan ${prefix}transcribe [id|en|auto]. Hanya audio yang dikirim ke Groq Whisper.`);
        return;
      }
      if ((media.seconds ?? 0) > 300) { markInvalidInput(); await ctx.reply(durationError); return; }
      if ((media.fileLengthBytes ?? 0) > DEFAULT_MAX_INBOUND_MEDIA_BYTES) {
        markInvalidInput();
        await ctx.reply("Batas media 35 MB.");
        return;
      }
      if (!speech) { markCommandFailure("belum dikonfigurasi"); await ctx.reply(speechSetup); return; }
      await runLocalJob(ctx, service, "speech", async output => {
        speech.checkAvailability?.();
        const notice = preparationNotice(() => ctx.reply("Menyiapkan audio untuk transkripsi lewat Groq Whisper…")).catch(() => undefined);
        return withInput(ctx, media, async file => {
          if (!await notice) throw new LocalMediaError("Pemberitahuan gagal dikirim. Audio tidak diunggah.");
          return transcript(await speech(file, output("ogg"), lang.data), output);
        });
      });
    },
  };
}
