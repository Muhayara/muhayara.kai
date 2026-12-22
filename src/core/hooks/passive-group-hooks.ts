import type { Logger } from "pino";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";
import { normalizeUserJid } from "../../utils/jid.js";
import type { BotContext } from "../types.js";

const WA_INVITE_REGEX =
  /(?:https?:\/\/)?(?:chat\.whatsapp\.com\/[A-Za-z0-9]{10,}|(?:www\.)?whatsapp\.com\/channel\/[A-Za-z0-9]{10,})/i;

export function containsWhatsappInviteLink(text: string): string | null {
  if (!text) return null;
  const match = WA_INVITE_REGEX.exec(text);
  return match ? match[0] : null;
}

export function formatWelcomeMessage(
  template: string,
  params: {
    readonly mentionTags: readonly string[];
    readonly groupName: string;
  },
): string {
  const tagsJoined = params.mentionTags.join(", ");
  let rendered = template.replace(/@grup|@group/gi, params.groupName);

  if (/@user/i.test(rendered)) {
    rendered = rendered.replace(/@user/gi, tagsJoined);
  } else if (tagsJoined) {
    rendered = `${tagsJoined}\n${rendered}`;
  }

  return rendered.trim();
}

export interface PassiveGroupHooksParams {
  readonly ctx: BotContext;
  readonly store: BotDatabase;
  readonly audit?: AuditService;
  readonly logger?: Logger;
}

export async function runPassiveGroupHooks(
  params: PassiveGroupHooksParams,
): Promise<{ readonly halted: boolean }> {
  const { ctx, store, audit, logger } = params;

  if (!ctx.isGroup || !ctx.isWhitelistedGroup || ctx.isOwner) {
    return { halted: false };
  }

  const settings = store.getGroupSettings(ctx.chatId);

  if (settings.antilink && ctx.text) {
    const matchedInvite = containsWhatsappInviteLink(ctx.text);
    if (matchedInvite) {
      const isSenderAdmin = (await ctx.group?.isSenderAdmin()) ?? false;
      if (isSenderAdmin) {
        return { halted: false };
      }

      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        logger?.warn(
          { chatId: ctx.chatId, senderId: ctx.senderId },
          "Anti-Link mendeteksi tautan WA, tetapi bot belum dijadikan Admin Grup.",
        );
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "GROUP_MOD",
          target: ctx.chatId,
          status: "failed",
          severity: "warning",
          detail: { op: "antilink_delete", reason: "bot_not_admin" },
        });
        return { halted: true };
      }

      const rawParticipant =
        normalizeUserJid(ctx.raw.key?.participant) ?? ctx.senderLid ?? ctx.senderPn ?? ctx.senderId;

      const result = await ctx.group?.deleteMessage({
        id: ctx.msgId,
        remoteJid: ctx.chatId,
        fromMe: false,
        participant: ctx.raw.key?.participant ?? rawParticipant,
      }).catch(() => "unconfirmed" as const) ?? "unconfirmed";

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: result === "accepted" ? "ok" : "failed",
        severity: result === "accepted" ? "info" : "warning",
        detail: {
          op: "antilink_delete", result,
          linkType: /channel\//i.test(matchedInvite) ? "channel" : "group",
        },
      });

      const tagPart = rawParticipant.split("@")[0] ?? ctx.pushName;
      const warnText = `🚫 @${tagPart}, tautan undangan grup/saluran WhatsApp dilarang di grup ini _(Anti-Link Aktif)_.`;
      if (ctx.replyWithMentions) {
        await ctx.replyWithMentions(warnText, [rawParticipant], { quoted: false });
      } else {
        await ctx.reply(warnText);
      }

      return { halted: true };
    }
  }

  return { halted: false };
}
