import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";

export function createAntilinkCommand(
  store: BotDatabase,
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "antilink",
    category: "group",
    description: "Aktifkan/matikan penghapusan otomatis tautan grup & saluran WhatsApp.",
    usage: "antilink <on|off>",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 2_000,
    async run(ctx, args) {
      const sub = (args[0] ?? "").trim().toLowerCase();
      const current = store.getGroupSettings(ctx.chatId);
      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;

      if (!sub) {
        const lines = [
          `*Anti-Link Grup WhatsApp:* *${current.antilink ? "ON ✅" : "OFF ⚪"}*`,
          `Gunakan \`${defaultPrefix}antilink on\` atau \`${defaultPrefix}antilink off\`.`,
        ];
        if (!isBotAdmin) {
          lines.push(
            "⚠️ _Bot belum menjadi Admin Grup. Jadikan bot sebagai Admin agar dapat menghapus pesan tautan otomatis._",
          );
        }
        await ctx.reply(lines.join("\n"));
        return;
      }

      if (sub !== "on" && sub !== "off" && sub !== "aktif" && sub !== "mati") {
        markInvalidInput();
        await ctx.reply(`❓ Gunakan \`${defaultPrefix}antilink on\` atau \`${defaultPrefix}antilink off\`.`);
        return;
      }

      const enabled = sub === "on" || sub === "aktif";
      store.updateGroupSettings(ctx.chatId, { antilink: enabled });

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "info",
        detail: { op: "set_antilink", enabled },
      });

      const replyLines = [
        enabled
          ? "✅ *Anti-Link WhatsApp diaktifkan!* Tautan undangan grup/saluran WA dari anggota non-admin akan dihapus otomatis."
          : "⚪ *Anti-Link WhatsApp dinonaktifkan* untuk grup ini.",
      ];

      if (enabled && !isBotAdmin) {
        replyLines.push(
          "",
          "⚠️ *Tindakan Manual Diperlukan:* Jadikan bot sebagai *Admin Grup* melalui HP Anda agar penghapusan pesan berfungsi.",
        );
      }

      await ctx.reply(replyLines.join("\n"));
    },
  };
}
