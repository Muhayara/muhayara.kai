import type { Command } from "../../core/types.js";

export const pingCommand: Command = {
  name: "ping",
  aliases: ["p"],
  category: "general",
  description: "Cek kecepatan respons bot di chat personal.",
  usage: "ping",
  permission: "whitelist",
  cooldownMs: 1_500,
  async run(ctx) {
    const receivedAt = ctx.receivedAtMonotonicMs;
    const timing = receivedAt === undefined
      ? ""
      : ` (proses lokal sebelum balas: ${(performance.now() - receivedAt).toFixed(1)} ms)`;
    await ctx.reply(`🏓 Pong!${timing}`);
  },
};

export default pingCommand;
