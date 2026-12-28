import { JobCancelledError } from "../../services/command-jobs.js";
import { markInvalidInput, currentTrace, markCommandFailure } from "../../services/health/command-perf.js";
import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import { AiResetError, type AiService } from "../../services/ai/ai-service.js";

function pickVisionMedia(
  direct?: InboundMediaDescriptor | null,
  quoted?: InboundMediaDescriptor | null,
): InboundMediaDescriptor | null {
  for (const m of [direct, quoted]) {
    if (!m) continue;
    if (m.kind === "image") return m;
    if (m.kind === "sticker" && !m.isAnimated) return m;
    if (m.kind === "document" && m.mimetype.startsWith("image/")) return m;
  }
  return null;
}

export function createAiCommand(ai: AiService, defaultPrefix: string = "."): Command {
  return {
    name: "ai",
    aliases: ["tanya", "ask", "gemini"],
    category: "ai",
    description: "Asisten AI cerdas & Vision (analisa gambar/foto, tanya jawab berlanjut, rangkum pesan).",
    usage: "ai <pertanyaan | reset>",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, args, rawArgs) {
      const sub = (args[0] ?? "").trim().toLowerCase();

      if (sub === "reset" || sub === "clear" || sub === "baru") {
        const cleared = ai.resetSession(ctx.chatId);
        await ctx.reply(
          cleared
            ? "🧹 Memori percakapan AI di ruang chat ini sudah di-reset."
            : "Belum ada sesi percakapan AI aktif di ruang chat ini.",
        );
        return;
      }

      const visionMedia = pickVisionMedia(ctx.media, ctx.quoted?.media);
      const cleanedPrompt = rawArgs.trim();

      if (!cleanedPrompt && !visionMedia) {
        markInvalidInput();
        await ctx.reply(
          [
            `*AI Assistant & Vision (${ai.getActiveModel()} • think: ${ai.getEffectiveThinkingLevel()})*`,
            `• Tanya teks: \`${defaultPrefix}ai jelaskan bedanya VLAN dan Subnetting\``,
            `• Analisa foto/gambar: kirim atau *reply* foto dengan \`${defaultPrefix}ai apa isi gambar ini?\``,
            `• Rangkum/terjemah: *reply* pesan teks dengan \`${defaultPrefix}ai rangkum poin pentingnya\``,
            `• Reset konteks chat: \`${defaultPrefix}ai reset\``,
            `• Lihat/ganti model: \`${defaultPrefix}aimodel\``,
          ].join("\n"),
        );
        return;
      }

      if (!ai.isConfigured) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply(
          "⚠️ *AI Assistant Belum Aktif*\n`GEMINI_API_KEY` belum diisi di file `.env`. Dapatkan API key gratis/berbayar di https://aistudio.google.com/apikey lalu isi ke `.env`.",
        );
        return;
      }

      const finalPrompt =
        cleanedPrompt || "Jelaskan secara ringkas, akurat, dan jelas isi gambar ini dalam bahasa Indonesia.";

      void ctx.react("🧠").catch(() => {});

      try {
        const res = await ai.ask({
          chatId: ctx.chatId,
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          prompt: finalPrompt,
          quotedText: ctx.quoted?.text ?? null,
          downloadImage: visionMedia ? async () => {
            if (!ctx.downloadMedia) throw new Error("Pengunduh gambar belum siap.");
            return ctx.downloadMedia(visionMedia, 12 * 1024 * 1024);
          } : undefined,
          imageMimeType: visionMedia?.mimetype ?? null,
        });

        await ctx.reply(res.answer);
        await ctx.react("✅").catch(() => {});
      } catch (err) {
        if (err instanceof AiResetError) {
          const trace = currentTrace();
          if (trace) trace.outcome = "cancelled";
          markCommandFailure();
          return;
        }
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        void ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *AI Error:* ${msg}`);
      }
    },
  };
}
