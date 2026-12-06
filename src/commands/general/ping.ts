import type { BotContext, Command } from "../../core/types.js";

function extractMsgTimestampMs(rawTs: BotContext["raw"]["messageTimestamp"]): number | null {
  if (rawTs == null) return null;
  if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
    return rawTs > 1e12 ? rawTs : rawTs * 1000;
  }
  if (typeof rawTs === "string") {
    const parsed = Number(rawTs);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed > 1e12 ? parsed : parsed * 1000;
    }
    return null;
  }
  if (typeof rawTs === "object") {
    if (typeof rawTs.toNumber === "function") {
      const num = rawTs.toNumber();
      return Number.isFinite(num) && num > 0 ? (num > 1e12 ? num : num * 1000) : null;
    }
    if (typeof rawTs.low === "number") {
      const high = typeof rawTs.high === "number" ? rawTs.high : 0;
      const combined = high * 4_294_967_296 + (rawTs.low >>> 0);
      return combined > 0 ? (combined > 1e12 ? combined : combined * 1000) : null;
    }
  }
  return null;
}

export const pingCommand: Command = {
  name: "ping",
  aliases: ["p"],
  category: "general",
  description: "Cek kecepatan respons bot di chat personal.",
  usage: "ping",
  permission: "whitelist",
  cooldownMs: 1_500,
  async run(ctx) {
    const now = Date.now();
    const inboundTs = extractMsgTimestampMs(ctx.raw.messageTimestamp);
    const deltaMs = inboundTs !== null ? Math.max(1, now - inboundTs) : 1;
    await ctx.reply(`🏓 Pong! (${deltaMs} ms)`);
  },
};

export default pingCommand;
