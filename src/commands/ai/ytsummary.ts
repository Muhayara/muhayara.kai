import type { Command } from "../../core/types.js";
import { videoUrl, youtubeText } from "../../services/ai/youtube-text.js";
import { transcript, type Speech } from "../../services/ai/transcribe.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { runLocalJob, type LocalMedia } from "../media/local-job.js";
import { analyze, type Analyzer } from "../../services/ai/analyze.js";

export function createYtSummaryCommand(service: LocalMedia, ai: Analyzer, speech: Speech,
  prefix = ".", fetchText = youtubeText): Command {
  return {
    name: "ytsummary", category: "ai", permission: "whitelist", cooldownMs: 6000,
    description: "Ringkas subtitle publik menggunakan Gemini. Opsi transcript tanpa Gemini, audio memakai Whisper lokal.",
    usage: "ytsummary [transcript] [audio] <URL YouTube>",
    async run(ctx, args) {
      const options = [...args];
      const plain = options[0]?.toLowerCase() === "transcript";
      if (plain) options.shift();
      const audio = options[0]?.toLowerCase() === "audio";
      if (audio) options.shift();
      const url = options.length === 1 && videoUrl(options[0]!);
      if (!url) { await ctx.reply(`Gunakan ${prefix}ytsummary [transcript] [audio] <URL video YouTube>.`); return; }
      if (!plain && !ai.isConfigured) {
        await ctx.reply(`Gemini belum dikonfigurasi. Gunakan ${prefix}ytsummary transcript <URL>.`);
        return;
      }
      await runLocalJob(ctx, service, audio ? "heavy" : "analysis", async output => {
        const file = audio ? output("audio") : undefined;
        const captions = await fetchText(url, file);
        const text = file ? await speech(file, output("pcm"), "auto") : captions;
        if (!text) return `Subtitle tidak tersedia. Untuk video maksimal 5 menit gunakan ${prefix}ytsummary ${plain ? "transcript " : ""}audio ${url}`;
        if (plain) return transcript(text, output);
        if (text.length > 24000) throw new LocalMediaError(`Teks terlalu panjang untuk diringkas. Gunakan ${prefix}ytsummary transcript <URL>.`);
        return analyze(ai, "summary", text);
      });
    },
  };
}
