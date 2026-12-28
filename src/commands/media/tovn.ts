import { sendConfirmed } from "../../core/delivery.js";
import { markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";

function resolveVoiceNoteSource(
  direct?: InboundMediaDescriptor | null,
  quoted?: InboundMediaDescriptor | null,
): InboundMediaDescriptor | null {
  for (const candidate of [direct, quoted]) {
    if (!candidate) continue;
    if (candidate.kind === "audio" || candidate.kind === "video") {
      return candidate;
    }
    if (
      candidate.kind === "document" &&
      (candidate.mimetype.startsWith("audio/") || candidate.mimetype.startsWith("video/"))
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

export function createToVnCommand(
  stickerService: StickerService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "tovn",
    aliases: ["toptt", "vn"],
    category: "media",
    description: "Ubah audio, video, atau Sound Sticker menjadi Voice Note (PTT) WhatsApp.",
    usage: "tovn (kirim atau reply audio/video/stiker bersuara)",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx) {
      const target = resolveVoiceNoteSource(ctx.media, ctx.quoted?.media);
      if (!target) {
        markInvalidInput();
        await ctx.reply(
          [
            "🎙️ *Konversi ke Voice Note (`.tovn`)*",
            `Kirim atau *reply* **Audio, Video, atau Sound Sticker** dengan \`${defaultPrefix}tovn\` untuk mengirimnya sebagai Voice Note (PTT).`,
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
        const converted = await stickerService.convertMediaToVoiceNote({
          actorId: ctx.senderId,
          inputPath: downloaded.filePath,
        });

        try {
          await sendConfirmed(ctx, {
            kind: "audio",
            filePath: converted.filePath,
            mimetype: "audio/ogg; codecs=opus",
            ptt: true,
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
        await ctx.reply(`❌ *Konversi Voice Note:* ${msg}`);
      } finally {
        downloaded.cleanup();
      }
    },
  };
}
