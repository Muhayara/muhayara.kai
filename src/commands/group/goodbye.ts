import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import {
  DEFAULT_GROUP_GOODBYE_TEXT,
  type BotDatabase,
} from "../../services/db/store.js";

export function createGoodbyeCommand(
  store: BotDatabase,
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "goodbye",
    aliases: ["left", "bye"],
    category: "group",
    description: "Atur pesan perpisahan otomatis saat anggota keluar atau dikeluarkan dari grup.",
    usage: "goodbye <on|off|set|reset> [teks perpisahan]",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 2_000,
    async run(ctx, args, rawArgs) {
      const sub = (args[0] ?? "").trim().toLowerCase();
      const current = store.getGroupSettings(ctx.chatId);

      if (!sub) {
        await ctx.reply(
          [
            `👋 *Pesan Perpisahan (Goodbye):* *${current.goodbye ? "ON ✅" : "OFF ⚪"}*`,
            "",
            "*Template Saat Ini:*",
            current.goodbyeText,
            "",
            "*Cara Pengaturan:*",
            `• \`${defaultPrefix}goodbye on\` — Aktifkan pesan perpisahan`,
            `• \`${defaultPrefix}goodbye off\` — Matikan pesan perpisahan`,
            `• \`${defaultPrefix}goodbye set Sampai jumpa @user dari @grup!\` — Ubah teks`,
            `• \`${defaultPrefix}goodbye reset\` — Kembalikan teks bawaan`,
          ].join("\n"),
        );
        return;
      }

      if (sub === "on" || sub === "aktif" || sub === "off" || sub === "mati") {
        const enabled = sub === "on" || sub === "aktif";
        store.updateGroupSettings(ctx.chatId, { goodbye: enabled });
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "GROUP_MOD",
          target: ctx.chatId,
          status: "ok",
          severity: "info",
          detail: { op: "set_goodbye", enabled },
        });
        await ctx.reply(
          enabled
            ? "✅ *Pesan perpisahan (Goodbye) diaktifkan!*"
            : "⚪ *Pesan perpisahan (Goodbye) dinonaktifkan.*",
        );
        return;
      }

      if (sub === "reset") {
        store.updateGroupSettings(ctx.chatId, { goodbyeText: DEFAULT_GROUP_GOODBYE_TEXT });
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "GROUP_MOD",
          target: ctx.chatId,
          status: "ok",
          severity: "info",
          detail: { op: "reset_goodbye_text" },
        });
        await ctx.reply("🔄 Template perpisahan grup telah dikembalikan ke bawaan.");
        return;
      }

      if (sub === "set") {
        const customText = rawArgs.slice(args[0]!.length).trim();
        if (!customText) {
          markInvalidInput();
          await ctx.reply(
            `⚠️ Masukkan teks perpisahan. Contoh:\n\`${defaultPrefix}goodbye set Selamat tinggal @user, sukses selalu dari keluarga @grup!\``,
          );
          return;
        }
        if (customText.length > 600) {
          markInvalidInput();
          await ctx.reply("⚠️ Teks perpisahan maksimal 600 karakter.");
          return;
        }

        const updated = store.updateGroupSettings(ctx.chatId, {
          goodbye: true,
          goodbyeText: customText,
        });
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "GROUP_MOD",
          target: ctx.chatId,
          status: "ok",
          severity: "info",
          detail: { op: "set_goodbye_text", length: customText.length },
        });
        await ctx.reply(
          [
            "✅ *Template perpisahan berhasil disimpan & diaktifkan!*",
            "",
            "*Pratinjau Template:*",
            updated.goodbyeText,
          ].join("\n"),
        );
        return;
      }

      markInvalidInput();
      await ctx.reply(
        `❓ Sub-perintah tidak dikenal. Gunakan \`${defaultPrefix}goodbye <on|off|set|reset>\`.`,
      );
    },
  };
}
