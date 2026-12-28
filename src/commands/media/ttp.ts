import { sendConfirmed } from "../../core/delivery.js";
import { markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type { Command } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";

export function createTtpCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "ttp",
    aliases: ["textsticker", "stikerteks"],
    category: "media",
    description: "Buat stiker teks transparan (putih tebal ber-outline hitam) dari teks.",
    usage: "ttp <teks>",
    permission: "whitelist",
    cooldownMs: 2_000,
    async run(ctx, _args, rawArgs) {
      const text = rawArgs.trim() || ctx.quoted?.text?.trim() || "";
      if (!text) {
        markInvalidInput();
        await ctx.reply(
          [
            "🔤 *Text-to-Sticker Transparan (`.ttp`)*",
            `• Contoh: \`${defaultPrefix}ttp halo semuanya\``,
            `• Atau *reply* pesan teks seseorang lalu ketik \`${defaultPrefix}ttp\``,
          ].join("\n"),
        );
        return;
      }

      void ctx.react("⏳").catch(() => {});

      try {
        const generated = await stickerService.createTextSticker({
          actorId: ctx.senderId,
          text,
        });

        try {
          await sendConfirmed(ctx, {
            kind: "sticker",
            filePath: generated.filePath,
            isAnimated: false,
          });
          await ctx.react("✅").catch(() => {});
        } finally {
          generated.cleanup();
        }
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        void ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *Stiker Teks:* ${msg}`);
      }
    },
  };
}
