import { sendConfirmed } from "../../core/delivery.js";
import { markCommandFailure, markInvalidInput, markCommandDenied } from "../../services/health/command-perf.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type { BotContext, Command } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";

function parseThemePrefix(rawArgs: string): {
  readonly theme: "dark" | "light";
  readonly rest: string;
} {
  const trimmed = rawArgs.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const first = (tokens[0] ?? "").toLowerCase();

  if (first === "putih" || first === "light" || first === "terang") {
    return { theme: "light", rest: trimmed.slice(tokens[0]!.length).trim() };
  }
  if (first === "gelap" || first === "dark" || first === "hitam") {
    return { theme: "dark", rest: trimmed.slice(tokens[0]!.length).trim() };
  }
  return { theme: "dark", rest: trimmed };
}

function parseQcArgs(
  rawArgs: string,
  hasQuotedText: boolean,
): {
  readonly theme: "dark" | "light";
  readonly overrideName: string | null;
  readonly text: string;
} {
  const { theme, rest } = parseThemePrefix(rawArgs);

  const pipeIdx = rest.indexOf("|");
  if (pipeIdx > 0) {
    const candidateName = rest.slice(0, pipeIdx).trim();
    const textPart = rest.slice(pipeIdx + 1).trim();
    if (candidateName.length > 0 && candidateName.length <= 64) {
      return { theme, overrideName: candidateName, text: textPart };
    }
  }

  // Saat me-reply pesan yang berisi teks, argumen langsung di `.qc <Nama>` mengubah NAMA tampilan
  // sambil mempertahankan isi pesan dan foto profil orang yang di-reply.
  // Untuk menimpa isi pesan tanpa mengubah nama/foto, gunakan perintah `.qct` / `.qctimpa`.
  if (hasQuotedText && rest.length > 0) {
    return { theme, overrideName: rest.slice(0, 64), text: "" };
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

const OWNER_PROTECTED_MESSAGE =
  "🔒 Pesan milik owner dilindungi dan tidak dapat ditimpa.";

async function isQuotedOwnerMessage(ctx: BotContext): Promise<boolean> {
  const quoted = ctx.quoted;
  if (!quoted) return false;
  if (quoted.isOwner) return true;
  if (quoted.senderId && ctx.isOwnerJid) {
    return await ctx.isOwnerJid(quoted.senderId, ctx.chatId).catch(() => false);
  }
  return false;
}

async function resolveTargetSenderAndRenderQc(params: {
  readonly ctx: BotContext;
  readonly stickerService: StickerService;
  readonly theme: "dark" | "light";
  readonly overrideName: string | null;
  readonly finalText: string;
  readonly errorLabel: string;
}): Promise<void> {
  const { ctx, stickerService, theme, overrideName, finalText, errorLabel } = params;
  const quoted = ctx.quoted;

  void ctx.react("⏳").catch(() => {});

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
    await ctx.reply(`❌ *${errorLabel}:* ${msg}`);
  }
}

export function createQcCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "qc",
    aliases: ["quote", "quotly", "bubble"],
    category: "media",
    description:
      "Buat stiker bubble chat WhatsApp. Saat reply + teks, teks mengganti nama; pakai .qct untuk menimpa isi pesan.",
    usage: "qc [putih|gelap] [Nama] (saat reply) atau qc [putih|gelap] [Nama |] <teks>",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, _args, rawArgs) {
      const quotedText = ctx.quoted?.text?.trim() ?? "";
      const { theme, overrideName, text: argText } = parseQcArgs(rawArgs, quotedText.length > 0);
      const finalText = argText || quotedText;

      if (!finalText) {
        markInvalidInput();
        await ctx.reply(
          [
            "💬 *Quote Chat Bubble Sticker (`.qc`)*",
            `• *Reply* pesan seseorang lalu ketik \`${defaultPrefix}qc\` (otomatis pakai avatar, nama profil & isi pesan)`,
            `• *Reply* + ganti nama saja: \`${defaultPrefix}qc Kai\` (atau \`${defaultPrefix}qc putih Kai\`)`,
            `• *Reply* + ganti isi pesan saja (nama & foto tetap): \`${defaultPrefix}qct pesan baru\` / \`${defaultPrefix}qctimpa pesan baru\``,
            `• *Reply* + ganti nama & pesan sekaligus: \`${defaultPrefix}qc Kai | pesan baru\``,
            `• Langsung tanpa reply: \`${defaultPrefix}qc santai dulu bro\``,
          ].join("\n"),
        );
        return;
      }

      // Cegah bypass menimpa pesan milik owner melalui `.qc Nama | pesan baru`
      if (ctx.quoted && argText.length > 0 && (await isQuotedOwnerMessage(ctx))) {
        markCommandDenied();
        await ctx.react("🚫").catch(() => {});
        await ctx.reply(OWNER_PROTECTED_MESSAGE);
        return;
      }

      await resolveTargetSenderAndRenderQc({
        ctx,
        stickerService,
        theme,
        overrideName,
        finalText,
        errorLabel: "Quote Chat",
      });
    },
  };
}

export function createQcTimpaCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "qct",
    aliases: ["qctimpa", "qctext", "qcteks"],
    category: "media",
    description:
      "Reply pesan seseorang untuk membuat stiker bubble chat dengan isi pesan baru tanpa mengubah foto & nama pengirim.",
    usage: "qct [putih|gelap] <pesan baru> (reply pesan seseorang)",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx, _args, rawArgs) {
      const { theme, rest: replacementText } = parseThemePrefix(rawArgs);

      if (!ctx.quoted || !replacementText) {
        markInvalidInput();
        await ctx.reply(
          [
            "💬 *Quote Chat Timpa Pesan (`.qct` / `.qctimpa`)*",
            `• *Reply* pesan seseorang lalu ketik \`${defaultPrefix}qct pesan pengganti\` (foto profil & nama tetap asli, hanya isi pesannya berubah)`,
            `• Tema putih (Light Mode): \`${defaultPrefix}qct putih pesan pengganti\``,
            `• Ingin ganti nama saja saat reply? Pakai \`${defaultPrefix}qc Nama Baru\``,
          ].join("\n"),
        );
        return;
      }

      if (await isQuotedOwnerMessage(ctx)) {
        markCommandDenied();
        await ctx.react("🚫").catch(() => {});
        await ctx.reply(OWNER_PROTECTED_MESSAGE);
        return;
      }

      await resolveTargetSenderAndRenderQc({
        ctx,
        stickerService,
        theme,
        overrideName: null,
        finalText: replacementText,
        errorLabel: "Quote Chat Timpa",
      });
    },
  };
}
