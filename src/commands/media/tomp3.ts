import { sendConfirmed } from "../../core/delivery.js";
import { markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";

function resolveAudioExtractDescriptor(
  direct?: InboundMediaDescriptor | null,
  quoted?: InboundMediaDescriptor | null,
): InboundMediaDescriptor | null {
  for (const candidate of [direct, quoted]) {
    if (!candidate) continue;
    if (candidate.kind === "video" || candidate.kind === "audio") {
      return candidate;
    }
    if (
      candidate.kind === "document" &&
      (candidate.mimetype.startsWith("video/") || candidate.mimetype.startsWith("audio/"))
    ) {
      return candidate;
    }
    if (candidate.kind === "sticker" && candidate.pairedAudioMessage) {
      return {
        kind: "audio",
        mimetype:
          typeof candidate.pairedAudioMessage.mimetype === "string"
            ? candidate.pairedAudioMessage.mimetype
            : "audio/ogg; codecs=opus",
        fileName: "sticker_sound.ogg",
        fileLengthBytes: null,
        seconds: candidate.seconds,
        isAnimated: false,
        rawMediaMessage: candidate.pairedAudioMessage,
      };
    }
  }
  return null;
}

export function createToMp3Command(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "tomp3",
    aliases: ["toaudio", "mp3"],
    category: "media",
    description: "Ekstrak/ubah video, Voice Note, audio, atau Sound Sticker menjadi file MP3.",
    usage: "tomp3 (kirim atau reply video/VN/audio/stiker bersuara)",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx) {
      const target = resolveAudioExtractDescriptor(ctx.media, ctx.quoted?.media);
      if (!target) {
        markInvalidInput();
        await ctx.reply(
          [
            "🎵 *Konversi ke MP3 (`.tomp3`)*",
            `Kirim atau *reply* **Video, Voice Note, Audio, atau Sound Sticker** dengan \`${defaultPrefix}tomp3\` untuk mengubahnya jadi file MP3.`,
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
      const downloaded = await ctx.downloadMedia(target, 60 * 1024 * 1024);

      try {
        const converted = await stickerService.convertMediaToMp3({
          actorId: ctx.senderId,
          inputPath: downloaded.filePath,
        });

        try {
          await sendConfirmed(ctx, {
            kind: "audio",
            filePath: converted.filePath,
            mimetype: "audio/mpeg",
            ptt: false,
            fileName: "audio.mp3",
          });
          await ctx.react("✅").catch(() => {});
        } finally {
          converted.cleanup();
        }
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        markCommandFailure(err);
        void ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.reply(`❌ *Konversi MP3:* ${msg}`);
      } finally {
        downloaded.cleanup();
      }
    },
  };
}
