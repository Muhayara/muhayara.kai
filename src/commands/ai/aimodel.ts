import type { Command } from "../../core/types.js";
import {
  SUPPORTED_GEMINI_MODELS,
  type AiService,
} from "../../services/ai/ai-service.js";

export function createAiModelCommand(ai: AiService, defaultPrefix: string = "."): Command {
  return {
    name: "aimodel",
    aliases: ["models", "setmodel"],
    category: "ai",
    description: "Lihat daftar model Gemini terbaru yang tersedia & ganti model aktif (khusus Owner).",
    usage: "aimodel [nama_model]",
    permission: "whitelist",
    cooldownMs: 1_500,
    async run(ctx, args) {
      const requested = (args[0] ?? "").trim();

      if (!requested || requested.toLowerCase() === "list") {
        const active = ai.getActiveModel();
        const catalogLines = SUPPORTED_GEMINI_MODELS.map((m) => {
          const marker = m.id === active ? "🟢 *[AKTIF]*" : "⚪";
          return `${marker} \`${m.id}\` _(${m.tier})_\n   ↳ ${m.summary}`;
        });

        const footer = ctx.isOwner
          ? `\n💡 *Owner:* Ganti model langsung dengan \`${defaultPrefix}aimodel <id_model>\`\nContoh: \`${defaultPrefix}aimodel gemini-4-argon\``
          : "";

        await ctx.reply(
          [
            "🧠 *DAFTAR MODEL AI GEMINI TERBARU*",
            `Status API Key: ${ai.isConfigured ? "✅ Siap digunakan" : "⚠️ Belum diisi di .env"}`,
            "",
            ...catalogLines,
            footer,
          ]
            .filter(Boolean)
            .join("\n"),
        );
        return;
      }

      if (!ctx.isOwner) {
        await ctx.reply("⛔ Hanya *Owner* yang dapat mengganti model AI aktif bot.");
        return;
      }

      try {
        const updated = ai.setActiveModel(requested, ctx.senderId, ctx.pushName);
        const note = updated.substitutedFrom
          ? `\nℹ️ _Catatan: Model lawas \`${updated.substitutedFrom}\` otomatis dialihkan ke \`${updated.model}\`._`
          : "";
        await ctx.reply(`✅ Model AI aktif berhasil diubah ke: *\`${updated.model}\`*${note}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(
          `⚠️ ${msg}\nKetik \`${defaultPrefix}aimodel\` untuk melihat ID model yang valid.`,
        );
      }
    },
  };
}
