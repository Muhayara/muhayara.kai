import { markCommandFailure, markCommandDenied, markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import {
  GEMINI_THINKING_LEVELS,
  SUPPORTED_GEMINI_MODELS,
  type AiService,
} from "../../services/ai/ai-service.js";

export function createAiModelCommand(ai: AiService, defaultPrefix: string = "."): Command {
  return {
    name: "aimodel",
    aliases: ["models", "setmodel"],
    category: "ai",
    description: "Lihat daftar model Gemini terbaru yang tersedia & ganti model aktif / thinking level (khusus Owner).",
    usage: "aimodel [nama_model | think <level>]",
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
          ? [
              "",
              `💡 *Owner:*`,
              `• Mode super kilat: \`${defaultPrefix}aimodel fast\` (\`gemini-3.5-flash-lite\` + \`minimal\`)`,
              `• Mode seimbang: \`${defaultPrefix}aimodel balanced\` (\`gemini-4-hydrogen\` + \`low\`)`,
              `• Ganti model: \`${defaultPrefix}aimodel <id_model>\` (mis. \`${defaultPrefix}aimodel gemini-3.8-flash\`)`,
              `• Atur penalaran: \`${defaultPrefix}aimodel think <${GEMINI_THINKING_LEVELS.join("|")}>\``,
            ].join("\n")
          : "";

        await ctx.reply(
          [
            "🧠 *DAFTAR MODEL AI GEMINI TERBARU*",
            `Status API Key: ${ai.isConfigured ? "✅ Siap digunakan" : "⚠️ Belum diisi di .env"}`,
            `Thinking aktif: \`${ai.getEffectiveThinkingLevel()}\` _(setelan: \`${ai.getThinkingLevel()}\`)_`,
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
        markCommandDenied();
        await ctx.reply("⛔ Hanya *Owner* yang dapat mengganti model atau thinking level AI bot.");
        return;
      }

      const lowerReq = requested.toLowerCase();
      if (lowerReq === "fast" || lowerReq === "cepat" || lowerReq === "kilat") {
        ai.setActiveModel("gemini-3.5-flash-lite", ctx.senderId, ctx.pushName);
        ai.setThinkingLevel("minimal", ctx.senderId, ctx.pushName);
        await ctx.reply(
          "⚡ *Mode AI Super Cepat Aktif!*\nModel: *`gemini-3.5-flash-lite`* _(think: `minimal`)_ — latensi paling rendah & paling hemat kuota.",
        );
        return;
      }

      if (lowerReq === "balanced" || lowerReq === "default" || lowerReq === "normal") {
        ai.setActiveModel("gemini-4-hydrogen", ctx.senderId, ctx.pushName);
        ai.setThinkingLevel("low", ctx.senderId, ctx.pushName);
        await ctx.reply(
          "✅ *Mode AI Seimbang Aktif!*\nModel: *`gemini-4-hydrogen`* _(think: `low`)_.",
        );
        return;
      }

      if (lowerReq === "think" || lowerReq === "thinking") {
        const targetLevel = (args[1] ?? "").trim();
        if (!targetLevel) {
          markInvalidInput();
          await ctx.reply(
            `Gunakan: \`${defaultPrefix}aimodel think <${GEMINI_THINKING_LEVELS.join("|")}>\``,
          );
          return;
        }
        try {
          const res = ai.setThinkingLevel(targetLevel, ctx.senderId, ctx.pushName);
          const adjustedNote =
            res.effectiveForActiveModel !== res.level
              ? `\n_Model \`${ai.getActiveModel()}\` menyesuaikan level menjadi \`${res.effectiveForActiveModel}\`._`
              : "";
          await ctx.reply(
            `✅ Level thinking AI diatur ke: *\`${res.level}\`* _(efektif pada \`${ai.getActiveModel()}\`: \`${res.effectiveForActiveModel}\`)_${adjustedNote}`,
          );
        } catch (err) {
          markCommandFailure(err);
          const msg = err instanceof Error ? err.message : String(err);
          await ctx.reply(`⚠️ ${msg}`);
        }
        return;
      }

      try {
        const updated = ai.setActiveModel(requested, ctx.senderId, ctx.pushName);
        const effectiveThink = ai.getEffectiveThinkingLevel(updated.model);
        const note = updated.substitutedFrom
          ? `\n_Catatan: Model lawas \`${updated.substitutedFrom}\` otomatis dialihkan ke \`${updated.model}\`._`
          : "";
        await ctx.reply(
          `✅ Model AI aktif berhasil diubah ke: *\`${updated.model}\`* _(think: \`${effectiveThink}\`)_${note}`,
        );
      } catch (err) {
        markCommandFailure(err);
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(
          `⚠️ ${msg}\nKetik \`${defaultPrefix}aimodel\` untuk melihat ID model yang valid.`,
        );
      }
    },
  };
}
