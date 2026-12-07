import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createPromoteCommand(
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "promote",
    category: "group",
    description: "Jadikan anggota sebagai Admin Grup (via @mention atau reply pesan).",
    usage: "promote <@tag | reply pesan>",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 3_000,
    async run(ctx, args) {
      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk mengangkat Admin baru.",
        );
        return;
      }

      const target = await ctx.group?.resolveTargetMember(args[0]);
      if (!target) {
        await ctx.reply(
          `ℹ️ Tag atau balas pesan anggota yang ingin dijadikan Admin Grup.\nContoh: \`${defaultPrefix}promote @member\``,
        );
        return;
      }

      if (target.isAdmin) {
        await ctx.reply("ℹ️ Anggota tersebut sudah berstatus *Admin Grup*.");
        return;
      }

      await ctx.group?.updateParticipants([target.participantId], "promote");

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "info",
        detail: {
          op: "promote",
          member: target.pn ?? target.participantId,
        },
      });

      const msg = `👑 ${target.mentionTag} kini resmi menjadi *Admin Grup*.`;
      if (ctx.replyWithMentions) {
        await ctx.replyWithMentions(msg, [target.participantId]);
      } else {
        await ctx.reply(msg);
      }
    },
  };
}
