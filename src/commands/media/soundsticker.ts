import { soundCancellation } from "../../services/media/input-kind.js";
import { accessRevoked, onAccessRevoked } from "../../services/group-access.js";
import { sendConfirmedSound } from "../../core/delivery.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import { markCommandFailure, markInvalidInput, markCommandDenied } from "../../services/health/command-perf.js";
import { draftKey } from "../../core/draft-key.js";
import { protectDraft, releaseDraft, waitForMediaPair } from "../../services/active-temp.js";
import fs from "node:fs";
import { LRUCache } from "lru-cache";
import type { BotContext, Command, InboundMediaDescriptor } from "../../core/types.js";
import {
  formatQueueWait,
  MEDIA_QUEUE_FULL_MESSAGE,
  MediaQueueFullError,
} from "../../services/media-job-queue.js";
import {
  extractStickerMediaOverrides,
  HARD_MAX_EXPLICIT_FPS,
  parseStickerCommandOptions,
  type MediaProbeSummary,
  type StickerCropMode,
  type StickerService,
} from "../../services/media/sticker-service.js";

export interface PendingSoundDraft {
  readonly storedKind: "visual" | "audio";
  readonly visualKind?: "sticker" | "image" | "video";
  readonly cropMode?: StickerCropMode;
  readonly maxDurationSec?: number;
  readonly maxBytes?: number;
  readonly maxFps?: number;
  readonly resolution?: number;
  readonly filePath: string;
  consumed?: boolean;
}

export class SoundStickerDraftStore {
  private readonly cache = new LRUCache<string, {
    draft: PendingSoundDraft; chat: string; bytes: number; detach: () => void;
  }>({
    max: 200, ttl: 300_000, ttlAutopurge: true,
    dispose: ({ draft, detach }) => {
      detach();
      if (draft.consumed) return;
      releaseDraft(draft.filePath);
      try { fs.rmSync(draft.filePath, { force: true }); } catch { /* retry on sweep */ }
    },
  });

  get size() { return this.cache.size; }
  get(key: string) { return this.cache.get(key)?.draft; }
  has(key: string) { return this.cache.has(key); }
  delete(key: string) { return this.cache.delete(key); }
  clear() { this.cache.clear(); }
  getRemainingTTL(key: string) { return this.cache.getRemainingTTL(key); }

  // Check before replacing the previous draft. Never evict another chat to make room.
  set(key: string, draft: PendingSoundDraft, options?: { ttl?: number; chat?: string }) {
    if (accessRevoked()) return false;
    const bytes = fs.statSync(draft.filePath, { throwIfNoEntry: false })?.size;
    if (bytes === undefined) return false;
    const chat = options?.chat ?? key;
    let total = bytes, local = bytes, count = 1;
    for (const [other, entry] of this.cache) {
      if (other === key) continue;
      total += entry.bytes;
      if (entry.chat === chat) { local += entry.bytes; count++; }
    }
    if (total > 120 * 1048576 || local > 60 * 1048576 || count > 50 ||
        (this.cache.size >= this.cache.max && !this.cache.has(key))) return false;
    const detach = onAccessRevoked(() => this.cache.delete(key));
    this.cache.set(key, { draft, chat, bytes, detach }, { ttl: options?.ttl });
    protectDraft(draft.filePath);
    return true;
  }
}

export function createSoundStickerDraftStore() { return new SoundStickerDraftStore(); }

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

async function replySoundStickerError(ctx: BotContext, err: unknown): Promise<void> {
  if (err instanceof JobCancelledError) throw err;
  markCommandFailure(err);
  if (err instanceof MediaQueueFullError) {
    await ctx.reply(err.message);
    return;
  }

  void ctx.react("❌").catch(() => {});
  const message = err instanceof Error ? err.message : String(err);
  await ctx.reply(`❌ *Sound Sticker:* ${message}`);
}

export interface BuildSoundStickerVariantParams {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description: string;
  readonly usage: string;
  readonly defaultCropMode: StickerCropMode;
  readonly stickerService: StickerService;
  readonly enabled: boolean;
  readonly defaultPrefix: string;
  readonly draftStore?: SoundStickerDraftStore;
}

export function buildSoundStickerCommandVariant(params: BuildSoundStickerVariantParams): Command {
  const {
    name,
    aliases,
    description,
    usage,
    defaultCropMode,
    stickerService,
    enabled,
    defaultPrefix,
  } = params;
  const drafts = params.draftStore ?? createSoundStickerDraftStore();

  return {
    name,
    aliases,
    category: "media",
    description,
    usage,
    permission: "whitelist",
    cooldownMs: 3_500,
    captureDraft(ctx) {
      if (!enabled || (ctx.media && ctx.quoted?.media)) return;
      const key = draftKey(ctx);
      const selected = drafts.get(key);
      return { current: () => drafts.get(key) === selected };
    },
    async run(ctx, args, rawArgs) {
      if (!enabled) {
        markCommandDenied();
        await ctx.reply("Fitur *Sound Sticker* sedang dinonaktifkan (`ENABLE_SOUND_STICKER=false`).");
        return;
      }

      const key = draftKey(ctx);
      const firstArg = (args[0] ?? "").toLowerCase();
      if (soundCancellation(name, firstArg)) {
        const prev = drafts.get(key);
        if (prev) {
          drafts.delete(key);
          await ctx.reply("Draft Stiker Sound berhasil dibatalkan.");
        } else {
          markInvalidInput();
          await ctx.reply("Tidak ada draft Stiker Sound yang aktif.");
        }
        return;
      }

      if (!ctx.downloadMedia || !ctx.sendSoundSticker) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply("⚠️ Modul pengiriman Sound Sticker belum siap.");
        return;
      }

      const save = async (draft: PendingSoundDraft) => {
        if (drafts.set(key, draft, { chat: ctx.chatId })) return true;
        fs.rmSync(draft.filePath, { force: true });
        markCommandFailure();
        if (!accessRevoked()) await ctx.reply("Draf tidak tersimpan. Batas 60 MiB per chat dan 120 MiB bersama. Selesaikan atau batalkan draf lain.");
        return false;
      };
      const onQueued = (jobsAhead: number, id?: string) => ctx.reply(formatQueueWait(jobsAhead, id));

      const direct = ctx.media ?? null;
      const quoted = ctx.quoted?.media ?? null;
      const { maxDurationSec, maxBytes, maxFps, resolution, cleanedRawArgs } =
        extractStickerMediaOverrides(rawArgs, {
          maxAllowedBytes: stickerService.maxSoundStickerBytes,
          maxAllowedFps: HARD_MAX_EXPLICIT_FPS,
          hardMaxSec: stickerService.maxSoundDurationSec,
        });
      const { cropMode, packMeta } = parseStickerCommandOptions(
        cleanedRawArgs,
        stickerService.defaultPackMeta,
        defaultCropMode,
      );

      // Jalur 1 (1 Langkah Langsung — Kedua Arah):
      // Arah A: Kirim Gambar/GIF/Video sambil reply Audio/VN
      // Arah B: Kirim Audio/Document-Audio sambil reply Stiker/Gambar/GIF/Video
      const directVisualQuotedAudio = isVisualLike(direct) && isAudioLike(quoted);
      const directAudioQuotedVisual = isAudioLike(direct) && isVisualLike(quoted);
      if (directVisualQuotedAudio || directAudioQuotedVisual) {
        if (stickerService.isQueueFull) {
          markCommandFailure(new MediaQueueFullError());
          await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
          return;
        }
        const visualTarget = (directVisualQuotedAudio ? direct : quoted)!;
        const audioTarget = (directVisualQuotedAudio ? quoted : direct)!;

        void ctx.react("⏳").catch(() => {});
        const [dlVis, dlAud] = await waitForMediaPair([
          ctx.downloadMedia(visualTarget, 25 * 1024 * 1024),
          ctx.downloadMedia(audioTarget, 15 * 1024 * 1024),
        ], (media) => media.cleanup());

        try {
          const built = await stickerService.createSoundStickerFromPair({
            onQueued,
            actorId: ctx.senderId,
            visualPath: dlVis.filePath,
            visualKind: toVisualKind(visualTarget),
            audioInputPath: dlAud.filePath,
            packMeta,
            cropMode,
            ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(maxFps !== undefined ? { maxFps } : {}),
            ...(resolution !== undefined ? { resolution } : {}),
          });
          try {
            await sendConfirmedSound(ctx, {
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
          await replySoundStickerError(ctx, err);
        } finally {
          dlVis.cleanup();
          dlAud.cleanup();
        }
        return;
      }

      const existingDraft = drafts.get(key);
      const pickedMedia = direct ?? quoted;

      if (existingDraft && pickedMedia) {
        const draftExpiresAt = performance.now() + drafts.getRemainingTTL(key);
        const restoreDraftOnFullQueue = (err: unknown): boolean => {
          const ttl = draftExpiresAt - performance.now();
          if (!(err instanceof MediaQueueFullError) || ttl <= 0 || drafts.has(key)) return false;
          existingDraft.consumed = false;
          return drafts.set(key, existingDraft, { ttl, chat: ctx.chatId });
        };

        if (existingDraft.storedKind === "visual" && isAudioLike(pickedMedia)) {
          if (!fs.existsSync(existingDraft.filePath)) {
            drafts.delete(key);
            markInvalidInput();
            await ctx.reply(
              `⚠️ File draf visual Langkah 1 sudah kedaluwarsa. Silakan kirim/reply ulang visual dengan \`${defaultPrefix}${name}\`.`,
            );
            return;
          }

          if (stickerService.isQueueFull) {
            markCommandFailure(new MediaQueueFullError());
            await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
            return;
          }

          existingDraft.consumed = true;
          drafts.delete(key);
          void ctx.react("⏳").catch(() => {});
          let dlAud: Awaited<ReturnType<NonNullable<typeof ctx.downloadMedia>>> | null = null;

          let restoredDraft = false;
          try {
            dlAud = await ctx.downloadMedia(pickedMedia, 15 * 1024 * 1024);
            const effectiveCrop =
              cleanedRawArgs.trim().length > 0 ? cropMode : (existingDraft.cropMode ?? defaultCropMode);
            const effectiveDuration = maxDurationSec ?? existingDraft.maxDurationSec;
            const effectiveBytes = maxBytes ?? existingDraft.maxBytes;
            const effectiveFps = maxFps ?? existingDraft.maxFps;
            const effectiveResolution = resolution ?? existingDraft.resolution;
            const built = await stickerService.createSoundStickerFromPair({
              onQueued,
              actorId: ctx.senderId,
              visualPath: existingDraft.filePath,
              visualKind: existingDraft.visualKind ?? "sticker",
              audioInputPath: dlAud.filePath,
              packMeta,
              cropMode: effectiveCrop,
              ...(effectiveDuration !== undefined ? { maxDurationSec: effectiveDuration } : {}),
              ...(effectiveBytes !== undefined ? { maxBytes: effectiveBytes } : {}),
              ...(effectiveFps !== undefined ? { maxFps: effectiveFps } : {}),
              ...(effectiveResolution !== undefined ? { resolution: effectiveResolution } : {}),
            });
            try {
              await sendConfirmedSound(ctx, {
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
            restoredDraft = restoreDraftOnFullQueue(err);
            await replySoundStickerError(ctx, err);
          } finally {
            if (!restoredDraft) {
              releaseDraft(existingDraft.filePath);
              fs.rmSync(existingDraft.filePath, { force: true });
            }
            dlAud?.cleanup();
          }
          return;
        }

        if (existingDraft.storedKind === "audio" && isVisualLike(pickedMedia)) {
          if (!fs.existsSync(existingDraft.filePath)) {
            drafts.delete(key);
            markInvalidInput();
            await ctx.reply(
              `⚠️ File draf audio Langkah 1 sudah kedaluwarsa. Silakan reply ulang audio/VN dengan \`${defaultPrefix}${name}\`.`,
            );
            return;
          }

          if (stickerService.isQueueFull) {
            markCommandFailure(new MediaQueueFullError());
            await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
            return;
          }

          existingDraft.consumed = true;
          drafts.delete(key);
          void ctx.react("⏳").catch(() => {});
          let dlVis: Awaited<ReturnType<NonNullable<typeof ctx.downloadMedia>>> | null = null;

          let restoredDraft = false;
          try {
            dlVis = await ctx.downloadMedia(pickedMedia, 25 * 1024 * 1024);
            const effectiveDuration = maxDurationSec ?? existingDraft.maxDurationSec;
            const effectiveBytes = maxBytes ?? existingDraft.maxBytes;
            const effectiveFps = maxFps ?? existingDraft.maxFps;
            const effectiveResolution = resolution ?? existingDraft.resolution;
            const built = await stickerService.createSoundStickerFromPair({
              onQueued,
              actorId: ctx.senderId,
              visualPath: dlVis.filePath,
              visualKind: toVisualKind(pickedMedia),
              audioInputPath: existingDraft.filePath,
              packMeta,
              cropMode,
              ...(effectiveDuration !== undefined ? { maxDurationSec: effectiveDuration } : {}),
              ...(effectiveBytes !== undefined ? { maxBytes: effectiveBytes } : {}),
              ...(effectiveFps !== undefined ? { maxFps: effectiveFps } : {}),
              ...(effectiveResolution !== undefined ? { resolution: effectiveResolution } : {}),
            });
            try {
              await sendConfirmedSound(ctx, {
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
            restoredDraft = restoreDraftOnFullQueue(err);
            await replySoundStickerError(ctx, err);
          } finally {
            if (!restoredDraft) {
              releaseDraft(existingDraft.filePath);
              fs.rmSync(existingDraft.filePath, { force: true });
            }
            dlVis?.cleanup();
          }
          return;
        }
      }

      // Jalur 2 (Video / GIF):
      // - Bila berupa GIF / Video tanpa suara (mute) ATAU user mengetik `.ssound simpan` / `draft`,
      //   simpan sebagai Langkah 1/2 (Visual Tersimpan) agar urutannya bebas (Visual dulu -> Audio belakangan)!
      // - Bila berupa Video yang sudah memiliki suara, langsung jadikan Sound Sticker 1 langkah.
      if (
        pickedMedia &&
        (pickedMedia.kind === "video" ||
          (pickedMedia.kind === "document" && pickedMedia.mimetype.startsWith("video/")))
      ) {
        const forceSaveVisualDraft = ["draft", "simpan", "visual"].includes(firstArg);
        const isGifFlag = Boolean(pickedMedia.rawMediaMessage?.gifPlayback);
        if (!forceSaveVisualDraft && !isGifFlag && stickerService.isQueueFull) {
          markCommandFailure(new MediaQueueFullError());
          await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
          return;
        }

        const dlVid = await ctx.downloadMedia(pickedMedia, 30 * 1024 * 1024);
        let videoProbe: MediaProbeSummary;
        try {
          // Even GIF playback and explicit drafts must contain a readable video.
          videoProbe = await stickerService.probeSoundVideo(dlVid.filePath, onQueued);
        } catch (err) {
          dlVid.cleanup();
          if (err instanceof JobCancelledError || err instanceof MediaQueueFullError) {
            await replySoundStickerError(ctx, err);
          } else {
            await replySoundStickerError(ctx, new Error("Video tidak dapat dibaca. Periksa file, format, dan resolusinya."));
          }
          return;
        }

        if (forceSaveVisualDraft || isGifFlag || !videoProbe.hasAudio) {
          if (!await save({
            storedKind: "visual",
            visualKind: "video",
            cropMode,
            ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(maxFps !== undefined ? { maxFps } : {}),
            resolution,
            filePath: dlVid.filePath,
          })) return;

          await ctx.reply(
            [
              "*Visual GIF / Video Tersimpan! (Langkah 1/2)*",
              `Sekarang kirim atau *reply* **Voice Note / Audio** dengan \`${defaultPrefix}${name}\` dalam 5 menit untuk menggabungkannya jadi Stiker Bersuara.`,
              `_(Ketik \`${defaultPrefix}${name} batal\` jika ingin membatalkan)_`,
            ].join("\n"),
          );
          return;
        }

        if (stickerService.isQueueFull) {
          dlVid.cleanup();
          markCommandFailure(new MediaQueueFullError());
          await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
          return;
        }

        void ctx.react("⏳").catch(() => {});
        try {
          const built = await stickerService.createSoundStickerFromVideo({
            onQueued,
            actorId: ctx.senderId,
            videoPath: dlVid.filePath,
            videoProbe,
            resolution,
            packMeta,
            cropMode,
            ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(maxFps !== undefined ? { maxFps } : {}),
          });
          try {
            await sendConfirmedSound(ctx, {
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
          await replySoundStickerError(ctx, err);
        } finally {
          dlVid.cleanup();
        }
        return;
      }

      // Jalur 3 (2 Langkah Urutan Bebas): Simpan Stiker/Gambar atau Audio ke draft 5 menit
      if (pickedMedia && isVisualLike(pickedMedia)) {
        const dlVis = await ctx.downloadMedia(pickedMedia, 15 * 1024 * 1024);

        if (!await save({
          storedKind: "visual",
          visualKind: toVisualKind(pickedMedia),
          cropMode,
          ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(maxFps !== undefined ? { maxFps } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
          filePath: dlVis.filePath,
        })) return;

        await ctx.reply(
          [
            "*Visual Stiker Tersimpan! (Langkah 1/2)*",
            `Sekarang kirim atau *reply* **Voice Note / Audio** dengan \`${defaultPrefix}${name}\` dalam 5 menit untuk menggabungkannya jadi Stiker Bersuara.`,
            `_(Ketik \`${defaultPrefix}${name} batal\` jika ingin membatalkan)_`,
          ].join("\n"),
        );
        return;
      }

      if (pickedMedia && isAudioLike(pickedMedia)) {
        const dlAud = await ctx.downloadMedia(pickedMedia, 15 * 1024 * 1024);

        if (!await save({
          storedKind: "audio",
          ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(maxFps !== undefined ? { maxFps } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
          filePath: dlAud.filePath,
        })) return;

        await ctx.reply(
          [
            "🎵 *Audio Tersimpan! (Langkah 1/2)*",
            `Sekarang kirim atau *reply* **Stiker / Gambar / Video / GIF** dengan \`${defaultPrefix}${name}\` dalam 5 menit untuk menjadikannya Stiker Bersuara.`,
            `_(Ketik \`${defaultPrefix}${name} batal\` jika ingin membatalkan)_`,
          ].join("\n"),
        );
        return;
      }

      const modeBadge =
        defaultCropMode === "center"
          ? "Auto Crop 1:1 Tengah"
          : "Utuh Tanpa Crop (Rasio Asli)";

      markInvalidInput();
      await ctx.reply(
        [
          `🔊 *WhatsApp Beta Sound Sticker — ${modeBadge}*`,
          "Pilih salah satu cara berikut:",
          `1️⃣ *Dari Video Bersuara (1 langkah):* Kirim/reply video bersuara dengan \`${defaultPrefix}${name}\``,
          `2️⃣ *2 Langkah Urutan Bebas:* Reply **Stiker / Gambar / GIF / Video** dulu lalu **Audio/VN** (atau **Audio/VN** dulu lalu **Visual**) dengan \`${defaultPrefix}${name}\``,
          `3️⃣ *Ganti Suara Video Bersuara:* Reply video bersuara dengan \`${defaultPrefix}${name} simpan\`, lalu kirim/reply audio barunya dengan \`${defaultPrefix}${name}\``,
          `💡 _Default maks 30s / 24fps (< 950 KB). Contoh: \`${defaultPrefix}sa 25s 60fps\` • Resolusi gambar statis: \`${defaultPrefix}sa 64p\`, \`${defaultPrefix}sa 144p\`, \`${defaultPrefix}sa hd\`_`,
        ].join("\n"),
      );
    },
  };
}

export function createSoundStickerCommand(
  stickerService: StickerService,
  enabled: boolean,
  defaultPrefix: string = ".",
  draftStore?: SoundStickerDraftStore,
): Command {
  return buildSoundStickerCommandVariant({
    name: "ssound",
    aliases: ["stikersound", "sa", "stickersound"],
    description:
      "Buat Stiker Bersuara utuh tanpa crop (maks 30s, < 950 KB, default 24fps) dari video atau stiker/foto + audio/VN.",
    usage: "ssound [64p|144p|256p|512p|hd] [30s] [60fps] [Nama Pack | Author]",
    defaultCropMode: "full",
    stickerService,
    enabled,
    defaultPrefix,
    draftStore,
  });
}
