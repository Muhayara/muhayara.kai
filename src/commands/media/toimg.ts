import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";

export function createToImgCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "toimg",
    aliases: ["topng"],
    category: "media",
    description: "Ubah stiker WhatsApp menjadi gambar PNG (dan ambil audio jika stiker bersuara).",
    usage: "toimg",
    permission: "whitelist",
    cooldownMs: 2_500,
    async run(ctx) {
      const quotedMedia = ctx.quoted?.media;
      if (!quotedMedia || quotedMedia.kind !== "sticker") {
        await ctx.reply(
          `🖼️ *Sticker to Image*\nSilakan *reply* sebuah stiker dengan perintah \`${defaultPrefix}toimg\`.`,
        );
        return;
      }

      if (!ctx.downloadMedia) {
        await ctx.reply("⚠️ Pengunduh media belum siap.");
        return;
      }

      await ctx.react("⏳").catch(() => {});
      const downloadedSticker = await ctx.downloadMedia(quotedMedia, 10 * 1024 * 1024);

      try {
        const png = await stickerService.convertStickerToPng({
          actorId: ctx.senderId,
          stickerPath: downloadedSticker.filePath,
        });

        try {
          await ctx.sendMedia({
            kind: "image",
            filePath: png.filePath,
            mimetype: "image/png",
            caption: png.wasAnimated
              ? "🖼️ Gambar diekstrak dari frame pertama stiker animasi."
              : undefined,
          });
        } finally {
          png.cleanup();
        }

        // Bonus: jika stiker yang di-reply adalah WA Beta Sound Sticker, ikut kirimkan audionya!
        if (quotedMedia.pairedAudioMessage) {
          const pairedAudioDescriptor: InboundMediaDescriptor = {
            kind: "audio",
            mimetype:
              typeof quotedMedia.pairedAudioMessage.mimetype === "string"
                ? quotedMedia.pairedAudioMessage.mimetype
                : "audio/ogg; codecs=opus",
            fileName: "sticker_sound.ogg",
            fileLengthBytes: null,
            seconds: quotedMedia.seconds,
            isAnimated: false,
            rawMediaMessage: quotedMedia.pairedAudioMessage,
          };

          const dlAudio = await ctx.downloadMedia(pairedAudioDescriptor, 5 * 1024 * 1024);
          try {
            await ctx.sendMedia({
              kind: "audio",
              filePath: dlAudio.filePath,
              mimetype: "audio/ogg; codecs=opus",
              ptt: false,
              fileName: "sticker_sound.ogg",
            });
          } finally {
            dlAudio.cleanup();
          }
        }

        await ctx.react("✅").catch(() => {});
      } catch (err) {
        await ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *Konversi Stiker Gagal:* ${msg}`);
      } finally {
        downloadedSticker.cleanup();
      }
    },
  };
}
