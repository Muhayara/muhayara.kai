import { changeParticipant } from "./participant.js";
import { markCommandDenied, markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createKickCommand(
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "kick",
    category: "group",
    description: "Keluarkan anggota dari grup (via @mention, reply pesan, atau nomor).",
    usage: "kick <@tag | reply pesan>",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 3_000,
    async run(ctx, args) {
      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        markCommandDenied();
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk mengeluarkan anggota.",
        );
        return;
      }

      const target = await ctx.group?.resolveTargetMember(args[0]);
      if (!target) {
        markInvalidInput();
        await ctx.reply(
          `Tag atau balas pesan anggota yang ingin dikeluarkan.\nContoh: \`${defaultPrefix}kick @member\``,
        );
        return;
      }

      if (target.isBotSelf) {
        markInvalidInput();
        await ctx.reply("⚠️ Bot tidak dapat mengeluarkan dirinya sendiri.");
        return;
      }

      if (target.isOwner) {
        markInvalidInput();
        await ctx.reply("⛔ Tidak dapat mengeluarkan Owner bot dari grup.");
        return;
      }

      if (target.isAdmin || target.isSuperAdmin) {
        markInvalidInput();
        await ctx.reply(
          `⛔ Tidak dapat mengeluarkan sesama Admin Grup. Gunakan \`${defaultPrefix}demote\` terlebih dahulu bila diperlukan.`,
        );
        return;
      }

      if (!await changeParticipant(ctx, audit, target.participantId, "remove")) return;

      const msg = `👢 ${target.mentionTag} telah dikeluarkan dari grup.`;
      if (ctx.replyWithMentions) {
        await ctx.replyWithMentions(msg, [target.participantId]);
      } else {
        await ctx.reply(msg);
      }
    },
  };
}
