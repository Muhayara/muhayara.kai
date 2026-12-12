import type { Command } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";

function parseQcArgs(rawArgs: string): {
  readonly theme: "dark" | "light";
  readonly overrideName: string | null;
  readonly text: string;
} {
  const trimmed = rawArgs.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const first = (tokens[0] ?? "").toLowerCase();

  let theme: "dark" | "light" = "dark";
  let rest = trimmed;

  if (first === "putih" || first === "light" || first === "terang") {
    theme = "light";
    rest = trimmed.slice(tokens[0]!.length).trim();
  } else if (first === "gelap" || first === "dark" || first === "hitam") {
    theme = "dark";
    rest = trimmed.slice(tokens[0]!.length).trim();
  }

  const pipeIdx = rest.indexOf("|");
  if (pipeIdx > 0) {
    const candidateName = rest.slice(0, pipeIdx).trim();
    const textPart = rest.slice(pipeIdx + 1).trim();
    if (candidateName.length > 0 && candidateName.length <= 40) {
      return { theme, overrideName: candidateName, text: textPart };
    }
  }

  return { theme, overrideName: null, text: rest };
}

const JID_DOMAIN_PATTERN = /@(?:s\.whatsapp\.net|lid|g\.us|broadcast|newsletter)\b/i;

function isNumericOnly(value: string): boolean {
  return /^\+?\d{7,}$/.test(value.trim().replace(/[\s-]/g, ""));
}

/**
 * Pastikan nama yang ditampilkan pada bubble `.qc` tidak pernah membocorkan nomor HP atau JID/LID,
 * sambil tetap mengizinkan `@username` WhatsApp.
 */
function sanitizeDisplayName(value: string | null | undefined): string {
  const clean = (value ?? "").trim();
  if (!clean || isNumericOnly(clean) || JID_DOMAIN_PATTERN.test(clean)) {
    return "Pengguna";
  }
  return clean;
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
    usage: "qc [putih|gelap] [Nama |] <teks> (atau reply pesan orang)",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, _args, rawArgs) {
      const { theme, overrideName, text: argText } = parseQcArgs(rawArgs);
      const quoted = ctx.quoted;
      const finalText = argText || quoted?.text?.trim() || "";

      if (!finalText) {
        await ctx.reply(
          [
            "💬 *Quote Chat Bubble Sticker (`.qc`)*",
            `• *Reply* pesan seseorang lalu ketik \`${defaultPrefix}qc\` (otomatis pakai avatar & nama profil pengirim)`,
            `• Ganti nama tampilan saat reply: \`${defaultPrefix}qc Nama Kustom |\``,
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

        let senderName: string;
        if (overrideName) {
          senderName = overrideName;
        } else if (
          useQuotedSender &&
          quoted!.senderId &&
          (quoted!.senderId === ctx.senderId ||
            (ctx.senderPn && quoted!.senderId === ctx.senderPn) ||
            (ctx.senderLid && quoted!.senderId === ctx.senderLid))
        ) {
          // Pengirim pesan yang di-reply adalah pengirim perintah itu sendiri
          senderName = sanitizeDisplayName(ctx.pushName);
        } else if (useQuotedSender) {
          const liveResolved = ctx.resolveDisplayName
            ? await ctx.resolveDisplayName(targetJid, ctx.chatId).catch(() => null)
            : null;
          senderName = sanitizeDisplayName(liveResolved ?? quoted!.senderName);
        } else {
          senderName = sanitizeDisplayName(ctx.pushName);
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
