import type { Command } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";
import { extractDigits } from "../../utils/jid.js";

function parseQcThemeAndText(rawArgs: string): {
  readonly theme: "dark" | "light";
  readonly text: string;
} {
  const trimmed = rawArgs.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const first = (tokens[0] ?? "").toLowerCase();

  if (first === "putih" || first === "light" || first === "terang") {
    return { theme: "light", text: trimmed.slice(tokens[0]!.length).trim() };
  }
  if (first === "gelap" || first === "dark" || first === "hitam") {
    return { theme: "dark", text: trimmed.slice(tokens[0]!.length).trim() };
  }
  return { theme: "dark", text: trimmed };
}

function formatFallbackSenderName(jid: string | null | undefined): string {
  const digits = extractDigits(jid ?? "");
  if (digits.length >= 8) {
    return `+${digits}`;
  }
  return "User";
}

export function createQcCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "qc",
    aliases: ["quote", "quotly", "bubble"],
    category: "media",
    description: "Buat stiker bubble chat WhatsApp lengkap dengan avatar & nama pengirim.",
    usage: "qc [putih|gelap] <teks> (atau reply pesan orang)",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, _args, rawArgs) {
      const { theme, text: argText } = parseQcThemeAndText(rawArgs);
      const quoted = ctx.quoted;
      const finalText = argText || quoted?.text?.trim() || "";

      if (!finalText) {
        await ctx.reply(
          [
            "💬 *Quote Chat Bubble Sticker (`.qc`)*",
            `• *Reply* pesan seseorang lalu ketik \`${defaultPrefix}qc\` (otomatis pakai avatar & nama pengirim)`,
            `• Langsung dari teks: \`${defaultPrefix}qc santai dulu bro\``,
            `• Tema putih (Light Mode): \`${defaultPrefix}qc putih halo semuanya\``,
          ].join("\n"),
        );
        return;
      }

      await ctx.react("⏳").catch(() => {});

      try {
        const useQuotedSender = Boolean(quoted?.senderId);
        const targetJid = useQuotedSender ? (quoted!.senderId ?? ctx.senderId) : ctx.senderId;

        let senderName = useQuotedSender
          ? (quoted!.senderName?.trim() || formatFallbackSenderName(quoted!.senderId))
          : ctx.pushName;

        // Jika pengirim reply adalah user yang sama dengan pengirim perintah, pakai pushName langsung
        if (
          useQuotedSender &&
          quoted!.senderId &&
          (quoted!.senderId === ctx.senderId ||
            (ctx.senderPn && quoted!.senderId === ctx.senderPn) ||
            (ctx.senderLid && quoted!.senderId === ctx.senderLid))
        ) {
          senderName = ctx.pushName;
        }

        const avatarUrl = ctx.getProfilePictureUrl
          ? await ctx.getProfilePictureUrl(targetJid).catch(() => null)
          : null;

        const generated = await stickerService.createQuoteChatSticker({
          actorId: ctx.senderId,
          senderName,
          text: finalText,
          avatarUrl,
          theme,
        });

        try {
          await ctx.sendMedia({
            kind: "sticker",
            filePath: generated.filePath,
            isAnimated: false,
          });
          await ctx.react("✅").catch(() => {});
        } finally {
          generated.cleanup();
        }
      } catch (err) {
        await ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *Quote Chat:* ${msg}`);
      }
    },
  };
}
