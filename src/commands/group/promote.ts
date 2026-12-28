import { changeParticipant } from "./participant.js";
import { markCommandDenied, markInvalidInput } from "../../services/health/command-perf.js";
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
        markCommandDenied();
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk mengangkat Admin baru.",
        );
        return;
      }

      const target = await ctx.group?.resolveTargetMember(args[0]);
      if (!target) {
        markInvalidInput();
        await ctx.reply(
          `Tag atau balas pesan anggota yang ingin dijadikan Admin Grup.\nContoh: \`${defaultPrefix}promote @member\``,
        );
        return;
      }

      if (target.isAdmin) {
        markInvalidInput();
        await ctx.reply("Anggota tersebut sudah berstatus *Admin Grup*.");
        return;
      }

      if (!await changeParticipant(ctx, audit, target.participantId, "promote")) return;

      const msg = `👑 ${target.mentionTag} kini resmi menjadi *Admin Grup*.`;
      if (ctx.replyWithMentions) {
        await ctx.replyWithMentions(msg, [target.participantId]);
      } else {
        await ctx.reply(msg);
      }
    },
  };
}
