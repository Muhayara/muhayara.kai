import { markInvalidInput, markCommandFailure, preparationNotice } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import { videoUrl, youtubeText } from "../../services/ai/youtube-text.js";
import { speechSetup, transcript, type Speech } from "../../services/ai/transcribe.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { runLocalJob, type LocalMedia } from "../media/local-job.js";
import { analyze, type Analyzer } from "../../services/ai/analyze.js";

export function createYtSummaryCommand(service: LocalMedia, ai: Analyzer, speech: Speech | undefined,
  prefix = ".", fetchText = youtubeText): Command {
  return {
    name: "ytsummary", category: "ai", permission: "whitelist", cooldownMs: 6000,
    description: "Ringkas subtitle publik menggunakan Gemini. Opsi transcript tanpa Gemini, audio dikirim ke Groq Whisper.",
    usage: "ytsummary [transcript] [audio] <URL YouTube>",
    async run(ctx, args) {
      const options = [...args];
      const plain = options[0]?.toLowerCase() === "transcript";
      if (plain) options.shift();
      const audio = options[0]?.toLowerCase() === "audio";
      if (audio) options.shift();
      const url = options.length === 1 && videoUrl(options[0]!);
      if (!url) { markInvalidInput(); await ctx.reply(`Gunakan ${prefix}ytsummary [transcript] [audio] <URL video YouTube>.`); return; }
      if (!plain && !ai.isConfigured) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply(`Gemini belum dikonfigurasi. Gunakan ${prefix}ytsummary transcript <URL>.`);
        return;
      }
      if (audio && !speech) { markCommandFailure("belum dikonfigurasi"); await ctx.reply(speechSetup); return; }
      await runLocalJob(ctx, service, audio ? "speech" : "analysis", async output => {
        let text: string;
        if (audio && speech) {
          speech.checkAvailability?.();
          if (!await preparationNotice(() => ctx.reply("Audio YouTube akan dikirim ke Groq Whisper untuk transkripsi.")))
            throw new LocalMediaError("Pemberitahuan gagal dikirim. Audio tidak diunggah.");
          const file = output("audio");
          await fetchText(url, file);
          text = await speech(file, output("ogg"), "auto");
        } else {
          text = await fetchText(url, undefined);
        }
        if (!text) {
          markCommandFailure("empty_result");
          return `Subtitle tidak tersedia. Untuk video maksimal 5 menit, kirim audio ke Groq dengan ${prefix}ytsummary ${plain ? "transcript " : ""}audio ${url}`;
        }
        if (plain) return transcript(text, output);
        if (text.length > 24000) throw new LocalMediaError(`Teks terlalu panjang untuk diringkas. Gunakan ${prefix}ytsummary transcript <URL>.`);
        return analyze(ai, "summary", text);
      });
    },
  };
}
