import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import {
  DEFAULT_GROUP_WELCOME_TEXT,
  type BotDatabase,
} from "../../services/db/store.js";

export function createWelcomeCommand(
  store: BotDatabase,
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "welcome",
    category: "group",
    description: "Atur pesan sambutan otomatis saat anggota baru masuk grup.",
    usage: "welcome <on|off|set|reset> [teks sambutan]",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 2_000,
    async run(ctx, args, rawArgs) {
      const sub = (args[0] ?? "").trim().toLowerCase();
      const current = store.getGroupSettings(ctx.chatId);

      if (!sub) {
        await ctx.reply(
          [
            `👋 *Sambutan Anggota Baru:* *${current.welcome ? "ON ✅" : "OFF ⚪"}*`,
            "",
            "*Template Saat Ini:*",
            current.welcomeText,
            "",
            "*Cara Pengaturan:*",
            `• \`${defaultPrefix}welcome on\` — Aktifkan sambutan`,
            `• \`${defaultPrefix}welcome off\` — Matikan sambutan`,
            `• \`${defaultPrefix}welcome set Halo @user, selamat bergabung di @grup!\` — Ubah teks`,
            `• \`${defaultPrefix}welcome reset\` — Kembalikan teks bawaan`,
          ].join("\n"),
        );
        return;
      }

      if (sub === "on" || sub === "aktif" || sub === "off" || sub === "mati") {
        const enabled = sub === "on" || sub === "aktif";
        store.updateGroupSettings(ctx.chatId, { welcome: enabled });
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "GROUP_MOD",
          target: ctx.chatId,
          status: "ok",
          severity: "info",
          detail: { op: "set_welcome", enabled },
        });
        await ctx.reply(
          enabled
            ? "✅ *Sambutan anggota baru diaktifkan!*"
            : "⚪ *Sambutan anggota baru dinonaktifkan.*",
        );
        return;
      }

      if (sub === "reset") {
        store.updateGroupSettings(ctx.chatId, { welcomeText: DEFAULT_GROUP_WELCOME_TEXT });
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "GROUP_MOD",
          target: ctx.chatId,
          status: "ok",
          severity: "info",
          detail: { op: "reset_welcome_text" },
        });
        await ctx.reply("🔄 Template sambutan grup telah dikembalikan ke bawaan.");
        return;
      }

      if (sub === "set") {
        const customText = rawArgs.slice(args[0]!.length).trim();
        if (!customText) {
          markInvalidInput();
          await ctx.reply(
            `⚠️ Masukkan teks sambutan. Contoh:\n\`${defaultPrefix}welcome set Selamat datang @user di @grup! Jangan lupa baca deskripsi ya.\``,
          );
          return;
        }
        if (customText.length > 600) {
          markInvalidInput();
          await ctx.reply("⚠️ Teks sambutan maksimal 600 karakter.");
          return;
        }

        const updated = store.updateGroupSettings(ctx.chatId, {
          welcome: true,
          welcomeText: customText,
        });
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "GROUP_MOD",
          target: ctx.chatId,
          status: "ok",
          severity: "info",
          detail: { op: "set_welcome_text", length: customText.length },
        });
        await ctx.reply(
          [
            "✅ *Template sambutan berhasil disimpan & diaktifkan!*",
            "",
            "*Pratinjau Template:*",
            updated.welcomeText,
          ].join("\n"),
        );
        return;
      }

      markInvalidInput();
      await ctx.reply(
        `❓ Sub-perintah tidak dikenal. Gunakan \`${defaultPrefix}welcome <on|off|set|reset>\`.`,
      );
    },
  };
}
