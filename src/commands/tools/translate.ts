import { JobCancelledError } from "../../services/command-jobs.js";
import { markInvalidInput, markCommandFailure } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AiService } from "../../services/ai/ai-service.js";

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  id: "Indonesia",
  ind: "Indonesia",
  indo: "Indonesia",
  indonesia: "Indonesia",
  en: "Inggris (English)",
  eng: "Inggris (English)",
  inggris: "Inggris (English)",
  english: "Inggris (English)",
  ja: "Jepang (Japanese)",
  jp: "Jepang (Japanese)",
  jepang: "Jepang (Japanese)",
  ko: "Korea (Korean)",
  kr: "Korea (Korean)",
  korea: "Korea (Korean)",
  ar: "Arab (Arabic)",
  arab: "Arab (Arabic)",
  zh: "Mandarin (Chinese)",
  cn: "Mandarin (Chinese)",
  mandarin: "Mandarin (Chinese)",
  es: "Spanyol (Spanish)",
  fr: "Prancis (French)",
  de: "Jerman (German)",
  ru: "Rusia (Russian)",
  ms: "Melayu (Malay)",
  jv: "Jawa",
  jawa: "Jawa",
  su: "Sunda",
  sunda: "Sunda",
};

export function createTranslateCommand(aiService: AiService, defaultPrefix: string = "."): Command {
  return {
    name: "tr",
    aliases: ["translate", "terjemah"],
    category: "tools",
    description: "Terjemahkan teks atau pesan yang di-reply ke bahasa tujuan secara instan.",
    usage: "tr <kode/bahasa> <teks atau reply pesan>",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, args, rawArgs) {
      const firstToken = (args[0] ?? "").trim();
      if (!firstToken) {
        markInvalidInput();
        await ctx.reply(
          [
            "🌐 *Penerjemah Multibahasa Instan*",
            `• \`${defaultPrefix}tr id Hello, how are you today?\` — Terjemahkan ke Indonesia`,
            `• \`${defaultPrefix}tr en Selamat pagi semuanya\` — Terjemahkan ke Inggris`,
            `• Balas (reply) pesan asing dengan \`${defaultPrefix}tr id\` atau \`${defaultPrefix}tr ja\``,
            "Kode populer: `id`, `en`, `ja`, `ko`, `ar`, `zh`, `de`, `fr`, `es`, `jawa`, `sunda`.",
          ].join("\n"),
        );
        return;
      }

      const knownLang = LANGUAGE_ALIASES[firstToken.toLowerCase()];
      const restText = rawArgs.slice(firstToken.length).trim();
      const quotedText = ctx.quoted?.text?.trim() ?? "";

      let targetLang: string;
      let sourceText: string;

      if (restText) {
        targetLang = knownLang ?? firstToken;
        sourceText = restText;
      } else if (quotedText) {
        targetLang = knownLang ?? firstToken;
        sourceText = quotedText;
      } else {
        // Jika user mengetik `.tr Hello world` tanpa kode bahasa -> otomatis terjemahkan ke Bahasa Indonesia
        targetLang = "Indonesia";
        sourceText = rawArgs.trim();
      }

      if (!sourceText) {
        markInvalidInput();
        await ctx.reply(
          `⚠️ Masukkan teks atau *reply* pesan yang ingin diterjemahkan. Contoh: \`${defaultPrefix}tr id Good morning\``,
        );
        return;
      }

      void ctx.react("🌐").catch(() => {});
      try {
        const translated = await aiService.translateStateless({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          targetLanguage: targetLang,
          text: sourceText,
        });
        await ctx.reply(`🌐 *Terjemahan (${targetLang}):*\n${translated}`);
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        void ctx.react("❌").catch(() => {});
        await ctx.reply(`❌ *Translate:* ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
