import { sendConfirmed } from "../../core/delivery.js";
import { markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";

function pickMemeSourceMedia(
  direct?: InboundMediaDescriptor | null,
  quoted?: InboundMediaDescriptor | null,
): InboundMediaDescriptor | null {
  for (const candidate of [direct, quoted]) {
    if (!candidate) continue;
    if (candidate.kind === "sticker" || candidate.kind === "image") {
      return candidate;
    }
    if (candidate.kind === "document" && candidate.mimetype.startsWith("image/")) {
      return candidate;
    }
  }
  return null;
}

function parseMemeTexts(rawArgs: string): { readonly topText: string; readonly bottomText: string } {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { topText: "", bottomText: "" };
  }
  if (trimmed.includes("|")) {
    const [top, ...rest] = trimmed.split("|");
    return {
      topText: (top ?? "").trim(),
      bottomText: rest.join("|").trim(),
    };
  }
  // Tanpa pemisah '|', taruh teks di bagian bawah (gaya meme standar)
  return { topText: "", bottomText: trimmed };
}

export function createSmemeCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "smeme",
    aliases: ["stickermeme", "stikermeme", "meme"],
    category: "media",
    description: "Tambahkan teks meme atas/bawah pada stiker yang sudah jadi atau foto.",
    usage: "smeme <teks bawah> atau smeme <teks atas> | <teks bawah>",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, _args, rawArgs) {
      const target = pickMemeSourceMedia(ctx.media, ctx.quoted?.media);
      const { topText, bottomText } = parseMemeTexts(rawArgs);

      if (!target || (!topText && !bottomText)) {
        markInvalidInput();
        await ctx.reply(
          [
            "😂 *Sticker Meme (`.smeme`)*",
            "Bisa dipakai pada **stiker yang sudah jadi** maupun **foto/gambar**:",
            `• Teks bawah saja: *reply* stiker/foto lalu ketik \`${defaultPrefix}smeme lah kok gitu\``,
            `• Teks atas & bawah: \`${defaultPrefix}smeme pas deadline | baru ngerjain\``,
            `• Teks atas saja: \`${defaultPrefix}smeme teks atas |\``,
          ].join("\n"),
        );
        return;
      }

      if (!ctx.downloadMedia) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply("⚠️ Pengunduh media belum siap.");
        return;
      }

      void ctx.react("⏳").catch(() => {});
      const downloaded = await ctx.downloadMedia(target, 15 * 1024 * 1024);

      try {
        const generated = await stickerService.createMemeSticker({
          actorId: ctx.senderId,
          inputPath: downloaded.filePath,
          topText,
          bottomText,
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
        await ctx.reply(`❌ *Sticker Meme:* ${msg}`);
      } finally {
        downloaded.cleanup();
      }
    },
  };
}
