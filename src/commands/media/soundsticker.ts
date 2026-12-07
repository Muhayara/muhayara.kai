import fs from "node:fs";
import { LRUCache } from "lru-cache";
import type { Command, InboundMediaDescriptor } from "../../core/types.js";
import {
  parseStickerCommandOptions,
  type StickerCropMode,
  type StickerService,
} from "../../services/media/sticker-service.js";

interface PendingSoundDraft {
  readonly storedKind: "visual" | "audio";
  readonly visualKind?: "sticker" | "image" | "video";
  readonly cropMode?: StickerCropMode;
  readonly filePath: string;
}

function isAudioLike(m?: InboundMediaDescriptor | null): m is InboundMediaDescriptor {
  if (!m) return false;
  return m.kind === "audio" || (m.kind === "document" && m.mimetype.startsWith("audio/"));
}

function isVisualLike(
  m?: InboundMediaDescriptor | null,
): m is InboundMediaDescriptor & { readonly kind: "sticker" | "image" | "video" | "document" } {
  if (!m) return false;
  if (m.kind === "sticker" || m.kind === "image" || m.kind === "video") return true;
  return (
    m.kind === "document" &&
    (m.mimetype.startsWith("image/") || m.mimetype.startsWith("video/"))
  );
}

function toVisualKind(m: InboundMediaDescriptor): "sticker" | "image" | "video" {
  if (m.kind === "sticker") return "sticker";
  if (m.kind === "video" || m.mimetype.startsWith("video/") || m.mimetype.includes("gif")) {
    return "video";
  }
  return "image";
}

export function createSoundStickerCommand(
  stickerService: StickerService,
  enabled: boolean,
  defaultPrefix: string = ".",
): Command {
  const draftByUser = new LRUCache<string, PendingSoundDraft>({
    max: 200,
    ttl: 1000 * 60 * 5, // 5 menit
    dispose: (draft) => {
      fs.rmSync(draft.filePath, { force: true });
    },
  });

  return {
    name: "ssound",
    aliases: ["stikersound", "sa", "stickersound"],
    category: "media",
    description:
      "Buat Stiker Bersuara 1:1 (otomatis crop tengah, mendukung mode full/atas/bawah) dari video atau stiker + audio/VN.",
    usage: "ssound [full|atas|bawah] [Nama Pack | Author]",
    permission: "whitelist",
    cooldownMs: 3_500,
    async run(ctx, args, rawArgs) {
      if (!enabled) {
        await ctx.reply("⏸️ Fitur *Sound Sticker* sedang dinonaktifkan (`ENABLE_SOUND_STICKER=false`).");
        return;
      }

      if (!ctx.downloadMedia || !ctx.sendSoundSticker) {
        await ctx.reply("⚠️ Modul pengiriman Sound Sticker belum siap.");
        return;
      }

      const firstArg = (args[0] ?? "").toLowerCase();
      if (firstArg === "batal" || firstArg === "cancel" || firstArg === "reset") {
        const prev = draftByUser.get(ctx.senderId);
        if (prev) {
          fs.rmSync(prev.filePath, { force: true });
          draftByUser.delete(ctx.senderId);
          await ctx.reply("🗑️ Draft Stiker Sound berhasil dibatalkan.");
        } else {
          await ctx.reply("ℹ️ Tidak ada draft Stiker Sound yang aktif.");
        }
        return;
      }

      const direct = ctx.media ?? null;
      const quoted = ctx.quoted?.media ?? null;
      const { cropMode, packMeta } = parseStickerCommandOptions(
        rawArgs,
        stickerService.defaultPackMeta,
      );

      // Jalur 1 (1 Langkah): User mengirim Gambar/Video sambil me-reply Audio/VN (atau sebaliknya)
      if (isVisualLike(direct) && isAudioLike(quoted)) {
        await ctx.react("⏳").catch(() => {});
        const [dlVis, dlAud] = await Promise.all([
          ctx.downloadMedia(direct, 25 * 1024 * 1024),
          ctx.downloadMedia(quoted, 15 * 1024 * 1024),
        ]);

        try {
          const built = await stickerService.createSoundStickerFromPair({
            actorId: ctx.senderId,
            visualPath: dlVis.filePath,
            visualKind: toVisualKind(direct),
            audioInputPath: dlAud.filePath,
            packMeta,
            cropMode,
          });
          try {
            await ctx.sendSoundSticker({
              stickerFilePath: built.stickerFilePath,
              audioFilePath: built.audioFilePath,
              audioSeconds: built.audioSeconds,
              isAnimated: built.isAnimated,
            });
            await ctx.react("🔊").catch(() => {});
          } finally {
            built.cleanup();
          }
        } catch (err) {
          await ctx.react("❌").catch(() => {});
          await ctx.reply(`❌ *Sound Sticker:* ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          dlVis.cleanup();
          dlAud.cleanup();
        }
        return;
      }

      // Cek apakah ada draft langkah 1 yang sudah disimpan sebelumnya untuk user ini
      const existingDraft = draftByUser.get(ctx.senderId);
      const pickedMedia = direct ?? quoted;

      if (existingDraft && pickedMedia) {
        // User sebelumnya sudah simpan VISUAL, sekarang mengirim/reply AUDIO -> langsung gabungkan!
        if (existingDraft.storedKind === "visual" && isAudioLike(pickedMedia)) {
          draftByUser.delete(ctx.senderId);
          await ctx.react("⏳").catch(() => {});
          const dlAud = await ctx.downloadMedia(pickedMedia, 15 * 1024 * 1024);

          try {
            const effectiveCrop =
              rawArgs.trim().length > 0 ? cropMode : (existingDraft.cropMode ?? "center");
            const built = await stickerService.createSoundStickerFromPair({
              actorId: ctx.senderId,
              visualPath: existingDraft.filePath,
              visualKind: existingDraft.visualKind ?? "sticker",
              audioInputPath: dlAud.filePath,
              packMeta,
              cropMode: effectiveCrop,
            });
            try {
              await ctx.sendSoundSticker({
                stickerFilePath: built.stickerFilePath,
                audioFilePath: built.audioFilePath,
                audioSeconds: built.audioSeconds,
                isAnimated: built.isAnimated,
              });
              await ctx.react("🔊").catch(() => {});
            } finally {
              built.cleanup();
            }
          } catch (err) {
            await ctx.react("❌").catch(() => {});
            await ctx.reply(`❌ *Sound Sticker:* ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            fs.rmSync(existingDraft.filePath, { force: true });
            dlAud.cleanup();
          }
          return;
        }

        // User sebelumnya sudah simpan AUDIO, sekarang mengirim/reply STIKER/GAMBAR -> langsung gabungkan!
        if (existingDraft.storedKind === "audio" && isVisualLike(pickedMedia)) {
          draftByUser.delete(ctx.senderId);
          await ctx.react("⏳").catch(() => {});
          const dlVis = await ctx.downloadMedia(pickedMedia, 25 * 1024 * 1024);

          try {
            const built = await stickerService.createSoundStickerFromPair({
              actorId: ctx.senderId,
              visualPath: dlVis.filePath,
              visualKind: toVisualKind(pickedMedia),
              audioInputPath: existingDraft.filePath,
              packMeta,
              cropMode,
            });
            try {
              await ctx.sendSoundSticker({
                stickerFilePath: built.stickerFilePath,
                audioFilePath: built.audioFilePath,
                audioSeconds: built.audioSeconds,
                isAnimated: built.isAnimated,
              });
              await ctx.react("🔊").catch(() => {});
            } finally {
              built.cleanup();
            }
          } catch (err) {
            await ctx.react("❌").catch(() => {});
            await ctx.reply(`❌ *Sound Sticker:* ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            fs.rmSync(existingDraft.filePath, { force: true });
            dlVis.cleanup();
          }
          return;
        }
      }

      // Jalur 2 (1 Langkah dari Video Bersuara): kirim/reply video pendek dengan `.ssound`
      if (
        pickedMedia &&
        (pickedMedia.kind === "video" ||
          (pickedMedia.kind === "document" && pickedMedia.mimetype.startsWith("video/")))
      ) {
        await ctx.react("⏳").catch(() => {});
        const dlVid = await ctx.downloadMedia(pickedMedia, 30 * 1024 * 1024);
        try {
          const built = await stickerService.createSoundStickerFromVideo({
            actorId: ctx.senderId,
            videoPath: dlVid.filePath,
            packMeta,
            cropMode,
          });
          try {
            await ctx.sendSoundSticker({
              stickerFilePath: built.stickerFilePath,
              audioFilePath: built.audioFilePath,
              audioSeconds: built.audioSeconds,
              isAnimated: built.isAnimated,
            });
            await ctx.react("🔊").catch(() => {});
          } finally {
            built.cleanup();
          }
        } catch (err) {
          await ctx.react("❌").catch(() => {});
          await ctx.reply(`❌ *Sound Sticker:* ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          dlVid.cleanup();
        }
        return;
      }

      // Jalur 3 (2 Langkah Mudah): Simpan Stiker/Gambar atau Audio ke draft 5 menit
      if (pickedMedia && (pickedMedia.kind === "sticker" || pickedMedia.kind === "image")) {
        const dlVis = await ctx.downloadMedia(pickedMedia, 15 * 1024 * 1024);
        const prev = draftByUser.get(ctx.senderId);
        if (prev) fs.rmSync(prev.filePath, { force: true });

        draftByUser.set(ctx.senderId, {
          storedKind: "visual",
          visualKind: toVisualKind(pickedMedia),
          cropMode,
          filePath: dlVis.filePath,
        });

        await ctx.reply(
          [
            "🎨 *Visual Stiker Tersimpan! (Langkah 1/2)*",
            `Sekarang *reply* sebuah **Voice Note / Audio** dengan \`${defaultPrefix}ssound\` dalam 5 menit untuk menggabungkannya jadi Stiker Bersuara.`,
            `_(Ketik \`${defaultPrefix}ssound batal\` jika ingin membatalkan)_`,
          ].join("\n"),
        );
        return;
      }

      if (pickedMedia && isAudioLike(pickedMedia)) {
        const dlAud = await ctx.downloadMedia(pickedMedia, 15 * 1024 * 1024);
        const prev = draftByUser.get(ctx.senderId);
        if (prev) fs.rmSync(prev.filePath, { force: true });

        draftByUser.set(ctx.senderId, {
          storedKind: "audio",
          filePath: dlAud.filePath,
        });

        await ctx.reply(
          [
            "🎵 *Audio Tersimpan! (Langkah 1/2)*",
            `Sekarang kirim atau *reply* **Stiker / Gambar** dengan \`${defaultPrefix}ssound\` dalam 5 menit untuk menjadikannya Stiker Bersuara.`,
            `_(Ketik \`${defaultPrefix}ssound batal\` jika ingin membatalkan)_`,
          ].join("\n"),
        );
        return;
      }

      await ctx.reply(
        [
          "🔊 *WhatsApp Beta Sound Sticker (Auto Crop 1:1 Tengah)*",
          "Pilih salah satu cara paling mudah berikut:",
          `1️⃣ *Dari Video Bersuara (1 langkah):* Kirim/reply video (9:16 / 16:9 otomatis di-crop 1:1 tengah) dengan \`${defaultPrefix}ssound\``,
          `2️⃣ *Gambar + VN sekaligus (1 langkah):* Reply sebuah Audio/VN sambil mengirim foto ber-caption \`${defaultPrefix}ssound\``,
          `3️⃣ *Stiker + Audio terpisah (2 langkah):* Reply stiker/foto dengan \`${defaultPrefix}ssound\`, lalu reply audio/VN dengan \`${defaultPrefix}ssound\``,
          `💡 _Tambahkan \`full\`, \`atas\`, atau \`bawah\` jika ingin ubah posisi crop (contoh: \`${defaultPrefix}ssound full\`)._`,
        ].join("\n"),
      );
    },
  };
}
