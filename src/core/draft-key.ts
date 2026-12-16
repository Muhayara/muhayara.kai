import type { BotContext } from "./types.js";

// Normalizer resolves senderId to PN when a LID mapping is available.
// Keep the peer for outgoing DMs, where the sender is the bot itself.
export function draftKey(ctx: BotContext): string {
  const chat = !ctx.isGroup && ctx.senderLid && ctx.chatId === ctx.senderLid
    ? ctx.senderId
    : ctx.chatId;
  return JSON.stringify([chat, ctx.senderId]);
}
