import { markInvalidInput, markCommandDenied } from "../../services/health/command-perf.js";
import type { Command, GroupSettingAction } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createGroupSettingCommand(
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "group",
    aliases: ["grup", "gc"],
    category: "group",
    description: "Buka/tutup akses kirim pesan grup atau kunci/buka edit info grup.",
    usage: "group <admin|semua|open|close|lock|unlock>",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 3_000,
    async run(ctx, args) {
      const sub = (args[0] ?? "").trim().toLowerCase();
      if (!sub) {
        await ctx.reply(
          [
            "⚙️ *Pengaturan Akses Grup*",
            `• \`${defaultPrefix}group semua\` — Izinkan semua anggota mengirim pesan (alias: open, buka)`,
            `• \`${defaultPrefix}group admin\` — Izinkan hanya admin mengirim pesan (alias: close, tutup)`,
            `• \`${defaultPrefix}group lock\` — Kunci edit info/deskripsi grup (hanya Admin)`,
            `• \`${defaultPrefix}group unlock\` — Izinkan semua anggota mengedit info grup`,
          ].join("\n"),
        );
        return;
      }

      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        markCommandDenied();
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk mengubah pengaturan grup.",
        );
        return;
      }

      let action: GroupSettingAction | null = null;
      let successMsg = "";

      if (sub === "open" || sub === "buka" || sub === "semua") {
        action = "not_announcement";
        successMsg = "🔓 *Grup dibuka!* Seluruh anggota kini dapat mengirim pesan.";
      } else if (sub === "close" || sub === "tutup" || sub === "admin") {
        action = "announcement";
        successMsg = "🔒 *Grup ditutup!* Sekarang hanya Admin Grup yang dapat mengirim pesan.";
      } else if (sub === "lock" || sub === "kunci") {
        action = "locked";
        successMsg = "🔐 *Info grup dikunci!* Hanya Admin Grup yang dapat mengubah nama/deskripsi grup.";
      } else if (sub === "unlock") {
        action = "unlocked";
        successMsg = "🔓 *Info grup dibuka!* Semua anggota dapat mengubah info grup.";
      }

      if (!action) {
        markInvalidInput();
        await ctx.reply(
          `❓ Argumen tidak dikenal. Gunakan \`${defaultPrefix}group <admin|semua|open|close|lock|unlock>\`.`,
        );
        return;
      }

      await ctx.group?.updateSettings(action);
      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "info",
        detail: { op: "group_setting", setting: action },
      });

      await ctx.reply(successMsg);
    },
  };
}
