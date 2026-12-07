import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";

export function createPlayCommand(
  downloader: DownloaderService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "play",
    aliases: ["lagu", "musik", "song"],
    category: "downloader",
    description: "Cari dan unduh lagu MP3 secara instan cukup dengan mengetik judul atau nama penyanyi.",
    usage: "play <judul lagu / penyanyi>",
    permission: "whitelist",
    cooldownMs: 3_500,
    async run(ctx, _args, rawArgs) {
      const query = rawArgs.trim() || ctx.quoted?.text?.trim() || "";
      if (!query) {
        await ctx.reply(
          [
            "🎵 *Pencarian & Pengunduh Lagu Instan*",
            `Ketik \`${defaultPrefix}play <judul lagu>\` untuk mencari dan mengirim MP3 langsung ke chat.`,
            `Contoh: \`${defaultPrefix}play Sheila On 7 Dan\``,
          ].join("\n"),
        );
        return;
      }

      await ctx.react("⏳").catch(() => {});
      const outcome = await downloader.playSong({
        userId: ctx.senderId,
        query,
      });

      try {
        if (outcome.files.length === 0) {
          await ctx.react("❌").catch(() => {});
          await ctx.reply(`❌ *Play:* ${outcome.errors[0] ?? "Gagal mengunduh lagu."}`);
          return;
        }

        const primary = outcome.files[0]!;
        if (outcome.trackMeta) {
          const durPart = outcome.trackMeta.duration ? ` • ⏱️ ${outcome.trackMeta.duration}` : "";
          const artistPart = outcome.trackMeta.artist ? `\n👤 ${outcome.trackMeta.artist}${durPart}` : durPart;
          await ctx.reply(`🎶 *${outcome.trackMeta.title}*${artistPart}`);
        }

        await ctx.sendMedia({
          kind: "audio",
          filePath: primary.filePath,
          mimetype: "audio/mpeg",
          fileName: primary.fileName ?? "musik.mp3",
          ptt: false,
        });
        await ctx.react("🎵").catch(() => {});
      } finally {
        await outcome.cleanup();
      }
    },
  };
}
