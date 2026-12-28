import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";

export function createMuteCommand(
  store: BotDatabase,
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "mute",
    aliases: ["botmute"],
    category: "group",
    description: "Senyapkan respons command bot untuk anggota biasa (Admin & Owner tetap aktif).",
    usage: "mute <on|off>",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 2_000,
    async run(ctx, args) {
      const sub = (args[0] ?? "").trim().toLowerCase();
      const current = store.getGroupSettings(ctx.chatId);

      if (!sub) {
        await ctx.reply(
          [
            `🔇 *Mode Mute Grup:* *${current.muted ? "ON (Hanya Admin & Owner)" : "OFF (Semua Anggota Aktif)"}*`,
            `Gunakan \`${defaultPrefix}mute on\` atau \`${defaultPrefix}mute off\`.`,
          ].join("\n"),
        );
        return;
      }

      if (sub !== "on" && sub !== "off" && sub !== "aktif" && sub !== "mati") {
        markInvalidInput();
        await ctx.reply(`❓ Gunakan \`${defaultPrefix}mute on\` atau \`${defaultPrefix}mute off\`.`);
        return;
      }

      const muted = sub === "on" || sub === "aktif";
      store.updateGroupSettings(ctx.chatId, { muted });

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "info",
        detail: { op: "set_mute", muted },
      });

      await ctx.reply(
        muted
          ? "🔇 *Mode Mute Grup aktif!* Bot kini mengabaikan perintah dari anggota biasa (Admin Grup & Owner tetap dapat memakai bot)."
          : "🔊 *Mode Mute Grup dimatikan!* Seluruh anggota grup ini dapat menggunakan perintah bot kembali.",
      );
    },
  };
}
