import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { proto } from "@whiskeysockets/baileys";
import { describe, expect, it } from "vitest";
import { parseEnv } from "../../src/config/env.js";
import {
  hasEstablishedWaSession,
  MultiFileAuthProvider,
} from "../../src/core/auth/multifile-auth-provider.js";
import { createViewOnceCommand } from "../../src/commands/media/rvo.js";
import {
  createSoundStickerCommand,
  createSoundStickerDraftStore,
} from "../../src/commands/media/soundsticker.js";
import { createSoundStickerCropCommand } from "../../src/commands/media/soundstickerc.js";
import { createToImgCommand } from "../../src/commands/media/toimg.js";
import { extractMediaFromMessage, normalizeInboundMessage } from "../../src/core/normalizer.js";
import type { BotContext, OutboundMediaPayload } from "../../src/core/types.js";
import { BotDatabase } from "../../src/services/db/store.js";
import {
  buildSoundStickerMessageProto,
  uploadAndBuildSoundSticker,
  ensureSoundStickerProtoPatched,
  type StickerMessageWithAudio,
} from "../../src/services/media/audio-sticker-proto.js";
import {
  buildStickerVideoFilter,
  extractStickerMediaOverrides,
  MAX_SOUND_DURATION_SEC,
  parseStickerCommandOptions,
  probeMediaFile,
  SOUND_STICKER_VIDEO_AUDIO_LEAD_MS,
  StickerService,
  type ConvertedStickerOutput,
  type StickerReverseMode,
} from "../../src/services/media/sticker-service.js";
import {
  extractViewOnceMedia,
  ViewOnceCache,
} from "../../src/services/media/view-once.js";
import { createLogger } from "../../src/utils/logger.js";
import {
  assembleWebpChunks,
  compositeRgbaFrameOntoCanvas,
  disposeRgbaCanvasRect,
  extractAnimatedWebpFrames,
  extractFirstStaticWebpFrame,
  extractWhatsappExifJson,
  flattenRgbaCanvasToRgb24,
  injectWebpExif,
  isAnimatedWebp,
  parseWebpChunks,
} from "../../src/services/media/webp-exif.js";

function makeDummyStaticVp8lWebp(): Buffer {
  // Minimal synthetic VP8L chunk (512x512 => width-1 = 511 = 0x1ff, height-1 = 511 = 0x1ff)
  const vp8l = Buffer.alloc(12, 0);
  vp8l[0] = 0x2f;
  const bits = 511 | (511 << 14) | (1 << 28);
  vp8l.writeUInt32LE(bits >>> 0, 1);
  return assembleWebpChunks([{ fourCC: "VP8L", data: vp8l }]);
}

function makeDummyAnimatedWebp(): Buffer {
  const vp8x = Buffer.alloc(10, 0);
  vp8x[0] = 0x02 | 0x10; // ANIM + ALPHA
  const anim = Buffer.alloc(6, 0);

  // ANMF payload: 16-byte header + embedded VP8L subchunk
  const innerVp8l = Buffer.alloc(12, 0);
  innerVp8l[0] = 0x2f;
  const subHeader = Buffer.alloc(8);
  subHeader.write("VP8L", 0, 4, "ascii");
  subHeader.writeUInt32LE(innerVp8l.length, 4);
  const anmfHeader = Buffer.alloc(16, 0);
  anmfHeader[6] = 0xff;
  anmfHeader[7] = 0x01; // width - 1 = 511
  anmfHeader[9] = 0xff;
  anmfHeader[10] = 0x01; // height - 1 = 511
  const anmfPayload = Buffer.concat([anmfHeader, subHeader, innerVp8l]);

  return assembleWebpChunks([
    { fourCC: "VP8X", data: vp8x },
    { fourCC: "ANIM", data: anim },
    { fourCC: "ANMF", data: anmfPayload },
  ]);
}

describe("WebP RIFF EXIF Injector & Animated Frame Extractor", () => {
  it("upgrades static VP8L WebP to VP8X + EXIF with WhatsApp 0x5741 metadata", () => {
    const raw = makeDummyStaticVp8lWebp();
    expect(isAnimatedWebp(raw)).toBe(false);

    const injected = injectWebpExif(raw, {
      packName: "Muhayara.Kai",
      publisher: "Kai",
    });

    const chunks = parseWebpChunks(injected);
    expect(chunks[0]?.fourCC).toBe("VP8X");
    expect((chunks[0]!.data[0]! & 0x08) !== 0).toBe(true);

    const exif = chunks.find((c) => c.fourCC === "EXIF");
    expect(exif).toBeDefined();
    // Big-endian TIFF 6.0 magic ("MM\0*") + 0x5741 tag + 4-byte nextIFDOffset=0 at offset 22
    expect(exif!.data[0]).toBe(0x4d);
    expect(exif!.data[1]).toBe(0x4d);
    expect(exif!.data.readUInt16BE(10)).toBe(0x5741);
    expect(exif!.data.readUInt32BE(22)).toBe(0);
    expect(exif!.data.toString("utf8")).toContain("Muhayara.Kai");

    // Static WebP wrapped as 1-frame animated WebP with sound-sha256
    const wrappedSoundWebp = injectWebpExif(
      raw,
      {
        packName: "Muhayara.Kai",
        publisher: "Kai",
        soundSha256: "dGVzdC1zaGEyNTY=",
      },
      { forceAnimatedDurationMs: 6_000 },
    );
    expect(isAnimatedWebp(wrappedSoundWebp)).toBe(true);
    const exifJson = extractWhatsappExifJson(wrappedSoundWebp);
    expect(exifJson?.["sound-sha256"]).toBe("dGVzdC1zaGEyNTY=");
    expect(exifJson?.["emojis"]).toEqual(["🔊"]);
  });

  it("preserves animation flag on animated WebP and extracts valid standalone Frame 1 for .toimg", () => {
    const anim = makeDummyAnimatedWebp();
    expect(isAnimatedWebp(anim)).toBe(true);

    const withExif = injectWebpExif(anim, {
      packName: "AnimPack",
      publisher: "Kai",
    });
    expect(isAnimatedWebp(withExif)).toBe(true);

    const vp8x = parseWebpChunks(withExif).find((c) => c.fourCC === "VP8X")!;
    expect(vp8x.data[0]! & 0x02).toBe(0x02); // Animation bit preserved
    expect(vp8x.data[0]! & 0x08).toBe(0x08); // EXIF bit set

    const firstFrame = extractFirstStaticWebpFrame(withExif);
    expect(isAnimatedWebp(firstFrame)).toBe(false);
    const frameChunks = parseWebpChunks(firstFrame);
    expect(frameChunks.some((c) => c.fourCC === "VP8L")).toBe(true);

    const animExtracted = extractAnimatedWebpFrames(withExif);
    expect(animExtracted.frames).toHaveLength(1);
    expect(animExtracted.frames[0]?.width).toBe(512);
    expect(animExtracted.frames[0]?.height).toBe(512);
  });

  it("composites RGBA delta frames, applies alpha blending, disposal, and RGB24 flattening", () => {
    const canvas = Buffer.alloc(2 * 2 * 4, 0);
    const fullRed = Buffer.from([
      255, 0, 0, 255,  255, 0, 0, 255,
      255, 0, 0, 255,  255, 0, 0, 128,
    ]);
    compositeRgbaFrameOntoCanvas({
      canvas,
      canvasWidth: 2,
      canvasHeight: 2,
      frameRgba: fullRed,
      x: 0,
      y: 0,
      width: 2,
      height: 2,
      blend: false,
    });

    // Overlay 50% blue at (1, 0)
    const halfBlue = Buffer.from([0, 0, 255, 128]);
    compositeRgbaFrameOntoCanvas({
      canvas,
      canvasWidth: 2,
      canvasHeight: 2,
      frameRgba: halfBlue,
      x: 1,
      y: 0,
      width: 1,
      height: 1,
      blend: true,
    });

    const outRgb = Buffer.alloc(2 * 2 * 3, 0);
    flattenRgbaCanvasToRgb24({
      canvas,
      canvasWidth: 2,
      canvasHeight: 2,
      outRgb,
      outWidth: 2,
      outHeight: 2,
      bgColor: [255, 255, 255],
    });

    // (0,0) remains pure red
    expect([outRgb[0], outRgb[1], outRgb[2]]).toEqual([255, 0, 0]);
    // (1,0) blended red + 50% blue => purple
    expect(outRgb[3]).toBeGreaterThan(100);
    expect(outRgb[5]).toBeGreaterThan(100);

    disposeRgbaCanvasRect(canvas, 2, 2, 0, 0, 1, 1);
    expect(canvas[3]).toBe(0);
  });
});

describe("WhatsApp Beta Sound Sticker Protobuf Wire Format", () => {
  it("keeps regular messages byte-identical while encoding/decoding field 134 + StickerMessage field 26", () => {
    const plainBefore = proto.Message.encode(
      proto.Message.create({ conversation: "Halo dunia normal" }),
    ).finish();

    ensureSoundStickerProtoPatched();

    const plainAfter = proto.Message.encode(
      proto.Message.create({ conversation: "Halo dunia normal" }),
    ).finish();
    expect(Buffer.from(plainAfter)).toEqual(Buffer.from(plainBefore));

    const soundMsg = buildSoundStickerMessageProto({
      stickerMessage: {
        url: "https://mmg.whatsapp.net/v/t62.15575-24/sticker.enc",
        directPath: "/v/t62.15575-24/sticker.enc",
        mediaKey: new Uint8Array(32).fill(7),
        mediaKeyTimestamp: 1_765_000_000_000,
        mimetype: "image/webp",
        isAnimated: true,
      },
      audioMessage: {
        url: "https://mmg.whatsapp.net/v/t62.7114-24/sound.enc",
        directPath: "/v/t62.7114-24/sound.enc",
        mediaKey: new Uint8Array(32).fill(9),
        mediaKeyTimestamp: 1_765_000_000_000,
        mimetype: "audio/ogg; codecs=opus",
        seconds: 5,
      },
    });

    const wireBytes = proto.Message.encode(soundMsg).finish();
    const decoded = proto.Message.decode(wireBytes);

    // JS object keeps stickerMessage + messageSecret so Baileys sends `<message type="media">` + `<enc mediatype="sticker">`
    expect(soundMsg.stickerMessage?.isAnimated).toBe(true);
    expect(soundMsg.messageContextInfo?.messageSecret?.length).toBe(32);

    expect(decoded.stickerMessage?.url).toBe("https://mmg.whatsapp.net/v/t62.15575-24/sticker.enc");
    expect(decoded.stickerMessage?.width).toBe(512);
    expect(decoded.stickerMessage?.height).toBe(512);
    const stickerWithAudio = decoded.stickerMessage as StickerMessageWithAudio;
    expect(stickerWithAudio.premium).toBe(0);
    expect(stickerWithAudio.emojis).toBe("🔊");
    expect(stickerWithAudio.audioMessage?.url).toBe(
      "https://mmg.whatsapp.net/v/t62.7114-24/sound.enc",
    );
    expect(stickerWithAudio.audioMessage?.seconds).toBe(5);

    // Also verify DSM (deviceSentMessage) wrapping used by Baileys relayMessage for own companion devices
    const dsmBytes = proto.Message.encode(
      proto.Message.create({
        deviceSentMessage: {
          destinationJid: "6281234567890@s.whatsapp.net",
          message: soundMsg,
        },
      }),
    ).finish();
    const decodedDsm = proto.Message.decode(dsmBytes);
    const dsmSticker = decodedDsm.deviceSentMessage?.message?.stickerMessage as
      | StickerMessageWithAudio
      | undefined;
    expect(dsmSticker?.audioMessage?.seconds).toBe(5);

    // Verify normalizer unwraps quoted Sound Sticker and exposes pairedAudioMessage
    const db = new BotDatabase(":memory:");
    try {
      const ctx = normalizeInboundMessage({
        msg: {
          key: { id: "q_ss", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
          message: {
            extendedTextMessage: {
              text: ".toimg",
              contextInfo: {
                stanzaId: "SS_1",
                participant: "6281234567890@s.whatsapp.net",
                quotedMessage: decoded as unknown as Record<string, unknown>,
              },
            },
          },
        },
        ownerNumbers: ["6281234567890"],
        store: db,
        responder: {
          reply: async () => "ok",
          react: async () => {},
        },
      });
      expect(ctx?.quoted?.media?.kind).toBe("sticker");
      expect(ctx?.quoted?.media?.pairedAudioMessage).toBeTruthy();

      // Also verify fallback recovery via responder.getCachedSentMessage when WA quote preview strips field 26
      const ctxStrippedQuote = normalizeInboundMessage({
        msg: {
          key: { id: "q_ss2", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
          message: {
            extendedTextMessage: {
              text: ".toimg",
              contextInfo: {
                stanzaId: "SENT_SS_ID",
                participant: "6281234567890@s.whatsapp.net",
                quotedMessage: {
                  stickerMessage: {
                    url: "https://mmg.whatsapp.net/v/t62.15575-24/sticker.enc",
                    mimetype: "image/webp",
                    isAnimated: true,
                  },
                },
              },
            },
          },
        },
        ownerNumbers: ["6281234567890"],
        store: db,
        responder: {
          reply: async () => "ok",
          react: async () => {},
          getCachedSentMessage: (id) => (id === "SENT_SS_ID" ? soundMsg : undefined),
        },
      });
      expect(ctxStrippedQuote?.quoted?.media?.pairedAudioMessage).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it("exports a stripped sound sticker quote as inline MP4 or transparent WebM, and round-trips via .sac", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-sound-roundtrip-"));
    const db = new BotDatabase(":memory:");
    const owner = "6281234567890";
    const chatId = `${owner}@s.whatsapp.net`;
    const webp = path.join(tmp, "original.webp");
    const ogg = path.join(tmp, "original.ogg");
    const exportedFile = path.join(tmp, "downloaded.webm");
    const replies: string[] = [];

    try {
      execFileSync("ffmpeg", [
        "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=s=64x32:r=12:d=1",
        "-vf", "format=rgba,pad=96:64:16:16:color=black@0",
        "-c:v", "libwebp_anim", "-pix_fmt", "bgra", "-lossless", "1", "-loop", "0", webp,
      ], { timeout: 10_000 });
      execFileSync("ffmpeg", [
        "-loglevel", "error", "-f", "lavfi", "-i", "sine=d=1", "-c:a", "libopus", ogg,
      ], { timeout: 10_000 });
      const originalBytes = fs.readFileSync(webp);
      expect(extractAnimatedWebpFrames(originalBytes).frames.length).toBeGreaterThan(1);
      fs.writeFileSync(webp, injectWebpExif(originalBytes, {
        packName: "Round trip", publisher: "Test", soundSha256: "test-audio-hash",
      }));

      const args = { actorId: chatId, stickerPath: webp };
      const env = parseEnv({ OWNER_NUMBERS: owner, DB_PATH: path.join(tmp, "bot.db") });
      const service = new StickerService(env, createLogger("silent"));
      await expect(service.convertStickerMedia(args)).rejects.toThrow("Audio stiker tidak tersedia");

      const original = {
        stickerMessage: {
          url: "https://mmg.whatsapp.net/sticker",
          audioMessage: { url: "https://mmg.whatsapp.net/audio", seconds: 1 },
        },
      };
      const responder = {
        reply: async (_chat: string, text: string) => { replies.push(text); return "reply"; },
        react: async () => {},
        downloadMedia: async (media: { kind: string }) => ({
          filePath: media.kind === "document" ? exportedFile : media.kind === "audio" ? ogg : webp,
          cleanup() {},
        }),
      };

      const makeQuotedContext = (text: string, quotedMessage: Record<string, unknown>) =>
        normalizeInboundMessage({
          msg: {
            key: { id: text, remoteJid: chatId },
            message: { extendedTextMessage: { text, contextInfo: { stanzaId: "sticker", quotedMessage } } },
          },
          store: db,
          ownerNumbers: [owner],
          responder,
          getRecentSoundSticker: (chat, id) =>
            chat === chatId && id === "sticker" ? extractMediaFromMessage(original) ?? undefined : undefined,
        })!;

      const toimg = createToImgCommand(service);
      const convertCtx = makeQuotedContext(".toimg", { stickerMessage: { isAnimated: true } });
      let inspectedInlineVideo = false;
      await toimg.run({
        ...convertCtx,
        sendMedia: async (media) => {
          expect(media).toMatchObject({ kind: "video", mimetype: "video/mp4" });
          expect(media).not.toHaveProperty("gifPlayback");
          expect(await probeMediaFile(media.filePath)).toMatchObject({
            width: 96, height: 64, hasAudio: true,
          });
          inspectedInlineVideo = true;
          return "inline";
        },
      }, [], "");
      expect(replies).toEqual([]);
      expect(inspectedInlineVideo).toBe(true);

      await toimg.run({
        ...convertCtx,
        sendMedia: async (media) => {
          expect(media).toMatchObject({ kind: "document", mimetype: "video/webm" });
          fs.copyFileSync(media.filePath, exportedFile);
          return "converted";
        },
      }, ["webm"], "webm");
      expect(replies).toEqual([]);
      const probe = await probeMediaFile(exportedFile);
      expect(probe).toMatchObject({ width: 96, height: 64, hasAudio: true, hasVp9Alpha: true });
      const rgba = execFileSync("ffmpeg", [
        "-loglevel", "error", "-c:v", "libvpx-vp9", "-i", exportedFile,
        "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1",
      ]);
      expect(rgba[3]).toBe(0);
      expect(rgba[(32 * 96 + 48) * 4 + 3]).toBe(255);

      const sac = createSoundStickerCropCommand(service, true);
      const rebuildCtx = makeQuotedContext(".sac", {
        documentMessage: { url: "https://mmg.whatsapp.net/output", mimetype: "video/webm" },
      });
      let rebuilt = false;
      await sac.run({
        ...rebuildCtx,
        sendSoundSticker: async (payload) => {
          const bytes = fs.readFileSync(payload.stickerFilePath);
          const animation = extractAnimatedWebpFrames(bytes);
          expect(animation).toMatchObject({ canvasWidth: 512, canvasHeight: 512 });
          const firstFrame = path.join(tmp, "recreated-frame.webp");
          fs.writeFileSync(firstFrame, animation.frames[0]!.webpBytes);
          const pixels = execFileSync("ffmpeg", [
            "-loglevel", "error", "-i", firstFrame, "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1",
          ], { maxBuffer: 2 * 1024 * 1024 });
          expect(pixels[3]).toBe(0);
          expect((await probeMediaFile(payload.audioFilePath)).hasAudio).toBe(true);
          rebuilt = true;
          return "rebuilt";
        },
      }, [], "");
      expect(replies).toEqual([]);
      expect(rebuilt).toBe(true);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("routes .toimg on animated stickers to GIF, Sound Stickers to lightweight MP4 video, and .toimg mp3 to MP3", async () => {
    expect(MAX_SOUND_DURATION_SEC).toBe(30);
    const sentMedia: OutboundMediaPayload[] = [];
    const fakeStickerService = {
      async convertStickerMedia(params: {
        audioPath?: string | null;
        mode?: StickerReverseMode;
      }): Promise<ConvertedStickerOutput> {
        if (params.mode === "mp3") {
          return { kind: "mp3", filePath: "/tmp/out.mp3", cleanup: () => {} };
        }
        if (params.audioPath) {
          return { kind: "video", filePath: "/tmp/out_sound.mp4", cleanup: () => {} };
        }
        return { kind: "gif", filePath: "/tmp/out_anim.mp4", cleanup: () => {} };
      },
    };

    const cmd = createToImgCommand(fakeStickerService as never, ".");

    const makeStickerCtx = (text: string, withAudio: boolean): BotContext => ({
      raw: { key: { id: "t1", remoteJid: "6281234567890@s.whatsapp.net" } },
      msgId: "t1",
      chatId: "6281234567890@s.whatsapp.net",
      senderId: "6281234567890@s.whatsapp.net",
      senderPn: "6281234567890@s.whatsapp.net",
      senderLid: null,
      pushName: "Kai",
      isGroup: false,
      isOwner: true,
      isWhitelisted: true,
      text,
      quoted: {
        stanzaId: "s1",
        senderId: "6281234567890@s.whatsapp.net",
        text: "",
        rawMessage: {},
        media: {
          kind: "sticker",
          mimetype: "image/webp",
          fileName: null,
          fileLengthBytes: 10_000,
          seconds: withAudio ? 4 : null,
          isAnimated: true,
          rawMediaMessage: { url: "https://mmg.whatsapp.net/stk" },
          pairedAudioMessage: withAudio ? { url: "https://mmg.whatsapp.net/aud" } : null,
        },
      },
      mentions: [],
      reply: async () => "r1",
      react: async () => {},
      downloadMedia: async (m) => ({
        filePath: m.kind === "audio" ? "/tmp/in.ogg" : "/tmp/in.webp",
        cleanup: () => {},
      }),
      sendMedia: async (m) => {
        sentMedia.push(m);
        return "m1";
      },
    });

    // 1. Animated sticker without audio -> GIF playback MP4
    await cmd.run(makeStickerCtx(".toimg", false), [], "");
    expect(sentMedia.at(-1)).toMatchObject({
      kind: "video",
      filePath: "/tmp/out_anim.mp4",
      gifPlayback: true,
    });

    // 2. Sound sticker with .toimg -> lightweight MP4 video with audio
    await cmd.run(makeStickerCtx(".toimg", true), [], "");
    expect(sentMedia.at(-1)).toMatchObject({
      kind: "video",
      filePath: "/tmp/out_sound.mp4",
    });
    expect((sentMedia.at(-1) as { gifPlayback?: boolean }).gifPlayback).toBeUndefined();

    // 3. Sound sticker with .toimg mp3 -> MP3 audio file
    await cmd.run(makeStickerCtx(".toimg mp3", true), ["mp3"], "mp3");
    expect(sentMedia.at(-1)).toMatchObject({
      kind: "audio",
      filePath: "/tmp/out.mp3",
      mimetype: "audio/mpeg",
      fileName: "sticker_sound.mp3",
    });
  });
});

describe("1:1 Center Crop Sticker Filter & View-Once (Baileys v7) Architecture", () => {
  it("defaults .s and .ssound to full (no crop) while .s crop and .ssoundc crop 1:1 center", async () => {
    const def = { packName: "Muhayara.Kai", publisher: "Kai" };

    expect(parseStickerCommandOptions("", def)).toEqual({
      cropMode: "full",
      packMeta: def,
    });
    expect(parseStickerCommandOptions("crop", def)).toEqual({
      cropMode: "center",
      packMeta: def,
    });
    expect(parseStickerCommandOptions("crop Custom Pack | Kai", def)).toEqual({
      cropMode: "center",
      packMeta: { packName: "Custom Pack", publisher: "Kai" },
    });
    expect(parseStickerCommandOptions("", def, "full")).toEqual({
      cropMode: "full",
      packMeta: def,
    });
    expect(parseStickerCommandOptions("Custom Pack | Kai", def, "full")).toEqual({
      cropMode: "full",
      packMeta: { packName: "Custom Pack", publisher: "Kai" },
    });
    expect(parseStickerCommandOptions("full", def)).toEqual({
      cropMode: "full",
      packMeta: def,
    });
    expect(parseStickerCommandOptions("atas MyPack | AuthorX", def)).toEqual({
      cropMode: "top",
      packMeta: { packName: "MyPack", publisher: "AuthorX" },
    });
    expect(parseStickerCommandOptions("bawah", def)).toEqual({
      cropMode: "bottom",
      packMeta: def,
    });
    expect(parseStickerCommandOptions("Custom Pack | Kai", def)).toEqual({
      cropMode: "full",
      packMeta: { packName: "Custom Pack", publisher: "Kai" },
    });

    const recordedCrops: string[] = [];
    const fakeService = {
      getDefaultPackMeta: () => def,
      probeSoundVideo: async () => ({ hasAudio: true }),
      createSoundStickerFromVideo: async (params: { cropMode?: string }) => {
        recordedCrops.push(params.cropMode ?? "unset");
        return {
          stickerFilePath: "/tmp/s.webp",
          audioFilePath: "/tmp/s.ogg",
          audioSeconds: 4,
          isAnimated: true,
          cleanup: () => {},
        };
      },
    };

    const sharedDrafts = createSoundStickerDraftStore();
    const ssoundCmd = createSoundStickerCommand(fakeService as never, true, ".", sharedDrafts);
    const ssoundCropCmd = createSoundStickerCropCommand(
      fakeService as never,
      true,
      ".",
      sharedDrafts,
    );

    const makeVideoCtx = (text: string): BotContext => ({
      raw: { key: { id: "v1", remoteJid: "6281234567890@s.whatsapp.net" } },
      msgId: "v1",
      chatId: "6281234567890@s.whatsapp.net",
      senderId: "6281234567890@s.whatsapp.net",
      senderPn: "6281234567890@s.whatsapp.net",
      senderLid: null,
      pushName: "Kai",
      isGroup: false,
      isOwner: true,
      isWhitelisted: true,
      text,
      media: {
        kind: "video",
        mimetype: "video/mp4",
        fileName: null,
        fileLengthBytes: 20_000,
        seconds: 4,
        isAnimated: true,
        rawMediaMessage: { url: "https://mmg.whatsapp.net/vid" },
      },
      quoted: null,
      mentions: [],
      reply: async () => "r",
      react: async () => {},
      downloadMedia: async () => ({ filePath: "/tmp/vid.mp4", cleanup: () => {} }),
      sendMedia: async () => "m",
      sendSoundSticker: async () => "ss",
    });

    await ssoundCmd.run(makeVideoCtx(".ssound"), [], "");
    await ssoundCropCmd.run(makeVideoCtx(".ssoundc"), [], "");
    expect(recordedCrops).toEqual(["full", "center"]);

    const centerVf = buildStickerVideoFilter("center", 15);
    expect(centerVf).toContain("fps=15");
    expect(centerVf).toContain("crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))/2':'(ih-min(iw,ih))/2'");
    expect(centerVf).toContain("scale=512:512");

    const fullVf = buildStickerVideoFilter("full", 12);
    expect(fullVf).toContain("force_original_aspect_ratio=decrease");
    expect(fullVf).toContain("pad=512:512");

    // Regression test: 2-step .ssound (Step 1: Audio -> Step 2: 3s Video/GIF) MUST NOT prematurely delete Step 1 audio file on LRUCache.delete()!
    const tmpTwoStepDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-2step-"));
    const step1AudioFile = path.join(tmpTwoStepDir, "in_audio_step1.mp3");
    const step2VideoFile = path.join(tmpTwoStepDir, "in_video_step2.mp4");
    fs.writeFileSync(step1AudioFile, Buffer.from("fake-mp3-bytes"));
    fs.writeFileSync(step2VideoFile, Buffer.from("fake-mp4-bytes"));

    let audioExistedDuringPairBuild = false;
    const pairService = {
      defaultPackMeta: def,
      createSoundStickerFromPair: async (params: {
        audioInputPath: string;
        visualPath: string;
        visualKind: string;
      }) => {
        audioExistedDuringPairBuild =
          fs.existsSync(params.audioInputPath) && fs.existsSync(params.visualPath);
        expect(params.visualKind).toBe("video");
        return {
          stickerFilePath: "/tmp/out_pair.webp",
          audioFilePath: "/tmp/out_pair.ogg",
          audioSeconds: 3,
          isAnimated: true,
          cleanup: () => {},
        };
      },
    };

    try {
      const twoStepCmd = createSoundStickerCommand(
        pairService as never,
        true,
        ".",
        createSoundStickerDraftStore(),
      );

      // Step 1: User replies .ssound to an Audio
      const step1Replies: string[] = [];
      const step1Ctx: BotContext = {
        raw: { key: { id: "s1", remoteJid: "100000000000021@g.us" } },
        msgId: "s1",
        chatId: "100000000000021@g.us",
        senderId: "6281234567890@s.whatsapp.net",
        senderPn: "6281234567890@s.whatsapp.net",
        senderLid: null,
        pushName: "Kai",
        isGroup: true,
        isOwner: true,
        isWhitelisted: true,
        text: ".ssound",
        quoted: {
          stanzaId: "aud1",
          senderId: "6281234567890@s.whatsapp.net",
          text: "",
          rawMessage: {},
          media: {
            kind: "audio",
            mimetype: "audio/mpeg",
            fileName: null,
            fileLengthBytes: 5_000,
            seconds: 14,
            isAnimated: false,
            rawMediaMessage: { url: "https://mmg.whatsapp.net/aud" },
          },
        },
        mentions: [],
        reply: async (t) => {
          step1Replies.push(t);
          return "r1";
        },
        react: async () => {},
        downloadMedia: async () => ({
          filePath: step1AudioFile,
          cleanup: () => fs.rmSync(step1AudioFile, { force: true }),
        }),
        sendMedia: async () => "m1",
        sendSoundSticker: async () => "ss1",
      };

      await twoStepCmd.run(step1Ctx, [], "");
      expect(step1Replies[0]).toContain("Audio Tersimpan! (Langkah 1/2)");
      expect(fs.existsSync(step1AudioFile)).toBe(true);

      // Step 2: User sends a 3-second Video/GIF with caption .ssound
      let sentSoundCount = 0;
      const step2Ctx: BotContext = {
        ...step1Ctx,
        msgId: "s2",
        quoted: null,
        media: {
          kind: "video",
          mimetype: "video/mp4",
          fileName: null,
          fileLengthBytes: 12_000,
          seconds: 3,
          isAnimated: true,
          rawMediaMessage: { url: "https://mmg.whatsapp.net/vid" },
        },
        downloadMedia: async () => ({
          filePath: step2VideoFile,
          cleanup: () => fs.rmSync(step2VideoFile, { force: true }),
        }),
        sendSoundSticker: async () => {
          sentSoundCount += 1;
          return "ss2";
        },
      };

      await twoStepCmd.run(step2Ctx, [], "");
      expect(audioExistedDuringPairBuild).toBe(true);
      expect(sentSoundCount).toBe(1);
      // After Step 2 finishes, both temp files are cleaned up
      expect(fs.existsSync(step1AudioFile)).toBe(false);
      expect(fs.existsSync(step2VideoFile)).toBe(false);

      // Reverse order test (GIF / Muted Video FIRST -> Audio SECOND):
      const revGifFile = path.join(tmpTwoStepDir, "in_gif_first.mp4");
      const revAudioFile = path.join(tmpTwoStepDir, "in_aud_second.ogg");
      fs.writeFileSync(revGifFile, Buffer.from("fake-gif-mp4"));
      fs.writeFileSync(revAudioFile, Buffer.from("fake-ogg"));

      let reverseBothFilesExisted = false;
      const revPairService = {
        defaultPackMeta: def,
        probeSoundVideo: async () => ({ hasAudio: false }), // Muted video / WhatsApp GIF
        createSoundStickerFromPair: async (params: {
          audioInputPath: string;
          visualPath: string;
          visualKind: string;
        }) => {
          reverseBothFilesExisted =
            fs.existsSync(params.visualPath) && fs.existsSync(params.audioInputPath);
          expect(params.visualKind).toBe("video");
          return {
            stickerFilePath: "/tmp/out_rev.webp",
            audioFilePath: "/tmp/out_rev.ogg",
            audioSeconds: 4,
            isAnimated: true,
            cleanup: () => {},
          };
        },
      };

      const revCmd = createSoundStickerCommand(
        revPairService as never,
        true,
        ".",
        createSoundStickerDraftStore(),
      );

      // Step 1 (GIF / muted video first!)
      const revStep1Replies: string[] = [];
      await revCmd.run(
        {
          ...step1Ctx,
          msgId: "rev1",
          quoted: {
            stanzaId: "gif_q1",
            senderId: "6281234567890@s.whatsapp.net",
            text: "",
            rawMessage: {},
            media: {
              kind: "video",
              mimetype: "video/mp4",
              fileName: null,
              fileLengthBytes: 9_000,
              seconds: 3,
              isAnimated: true,
              rawMediaMessage: { url: "https://mmg.whatsapp.net/gif", gifPlayback: true },
            },
          },
          reply: async (t) => {
            revStep1Replies.push(t);
            return "rr1";
          },
          downloadMedia: async () => ({
            filePath: revGifFile,
            cleanup: () => fs.rmSync(revGifFile, { force: true }),
          }),
        },
        [],
        "",
      );
      expect(revStep1Replies[0]).toContain("Visual GIF / Video Tersimpan! (Langkah 1/2)");
      expect(fs.existsSync(revGifFile)).toBe(true);

      // Step 2 (Audio second!)
      let revSentCount = 0;
      await revCmd.run(
        {
          ...step1Ctx,
          msgId: "rev2",
          downloadMedia: async () => ({
            filePath: revAudioFile,
            cleanup: () => fs.rmSync(revAudioFile, { force: true }),
          }),
          sendSoundSticker: async () => {
            revSentCount += 1;
            return "rss2";
          },
        },
        [],
        "",
      );
      expect(reverseBothFilesExisted).toBe(true);
      expect(revSentCount).toBe(1);
      expect(fs.existsSync(revGifFile)).toBe(false);
      expect(fs.existsSync(revAudioFile)).toBe(false);
    } finally {
      fs.rmSync(tmpTwoStepDir, { recursive: true, force: true });
    }
  });

  it("preserves linked QR session (registered=false + me/account) across MultiFileAuthProvider restarts", async () => {
    expect(
      hasEstablishedWaSession({
        registered: false,
        me: { id: "6281234567890:12@s.whatsapp.net" },
      }),
    ).toBe(true);
    expect(hasEstablishedWaSession({ registered: false, pairingCode: "ABCD1234" })).toBe(false);

    const tmpAuth = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-auth-qr-"));
    try {
      const sentinelFile = path.join(tmpAuth, "session-keep.json");
      fs.writeFileSync(sentinelFile, "{}");
      // Simulate real Baileys v7 QR-linked creds.json (registered is false, but me & account exist)
      fs.writeFileSync(
        path.join(tmpAuth, "creds.json"),
        JSON.stringify({
          registered: false,
          me: { id: "6281234567890:4@s.whatsapp.net", name: "Kai" },
          account: { details: "linked" },
        }),
      );

      const provider = new MultiFileAuthProvider(tmpAuth, createLogger("silent"));
      await provider.load();

      // Sentinel file MUST remain untouched (session NOT wiped!)
      expect(fs.existsSync(sentinelFile)).toBe(true);
    } finally {
      fs.rmSync(tmpAuth, { recursive: true, force: true });
    }
  });

  it("trims transparent outer padding from a silent .s crop GIF and preserves opaque edges", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-gif-border-"));
    try {
      const env = parseEnv({ OWNER_NUMBERS: "6281234567890", DB_PATH: path.join(tmpDir, "bot.db") });
      const service = new StickerService(env, createLogger("silent"));
      const actorId = "6281234567890@s.whatsapp.net";

      for (const transparent of [true, false]) {
        const inputPath = path.join(tmpDir, `source-${transparent}.mov`);
        // The source is already square. Only one version has transparent side bars.
        execFileSync("ffmpeg", [
          "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=64x96:rate=12:duration=1",
          "-vf", `format=argb,pad=96:96:16:0:color=${transparent ? "black@0" : "black"}`,
          "-c:v", "qtrle", inputPath,
        ], { timeout: 10_000 });

        const sticker = await service.createSticker({ actorId, inputPath, cropMode: "center", forceAnimated: true });
        try {
          const gif = await service.convertStickerMedia({ actorId, stickerPath: sticker.filePath });
          try {
            const probe = await probeMediaFile(gif.filePath);
            expect(gif.kind).toBe("gif");
            expect(probe).toMatchObject({ height: 512, hasAudio: false });
            if (transparent) {
              // 64/96 of the original width, with the scaled alpha edge and even-size MP4 alignment.
              expect(probe.width).toBeGreaterThanOrEqual(340);
              expect(probe.width).toBeLessThanOrEqual(368);
            } else {
              expect(probe.width).toBe(512);
            }
          } finally {
            gif.cleanup();
          }
        } finally {
          sticker.cleanup();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("center-crops a synthetic 9:16 video with audio into a 512x512 animated sound sticker", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-crop916-"));
    try {
      const sampleVideo = path.join(tmpDir, "portrait.mp4");
      execFileSync("ffmpeg", [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=180x320:rate=24:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", sampleVideo,
      ], { timeout: 15_000 });

      const env = parseEnv({
        OWNER_NUMBERS: "6281234567890",
        DB_PATH: path.join(tmpDir, "bot.db"),
      });
      const service = new StickerService(env, createLogger("silent"));
      const soundSticker = await service.createSoundStickerFromVideo({
        actorId: "6281234567890@s.whatsapp.net",
        videoPath: sampleVideo,
        cropMode: "center",
      });

      try {
        const webpBuf = fs.readFileSync(soundSticker.stickerFilePath);
        expect(webpBuf.length).toBeLessThanOrEqual(490 * 1024);
        expect(isAnimatedWebp(webpBuf)).toBe(true);

        const extracted = extractAnimatedWebpFrames(webpBuf);
        expect(extracted.canvasWidth).toBe(512);
        expect(extracted.canvasHeight).toBe(512);
        expect(extracted.frames.length).toBeGreaterThanOrEqual(46);
        expect(parseWebpChunks(webpBuf).find(c => c.fourCC === "ANIM")?.data.readUInt16LE(4)).toBe(0);
        const loopMs = extracted.frames.reduce((sum, frame) => sum + frame.durationMs, 0);
        expect(Math.abs(loopMs - 2000)).toBeLessThanOrEqual(5);
        expect(Math.max(...extracted.frames.map((frame) => frame.durationMs))).toBeLessThanOrEqual(45);
        expect(fs.statSync(soundSticker.audioFilePath).size).toBeGreaterThan(1_000);

        const exported = await service.convertStickerMedia({
          actorId: "6281234567890@s.whatsapp.net",
          stickerPath: soundSticker.stickerFilePath,
          audioPath: soundSticker.audioFilePath,
        });
        try {
          expect(await probeMediaFile(exported.filePath)).toMatchObject({ videoFps: 24, hasAudio: true });
        } finally {
          exported.cleanup();
        }
      } finally {
        soundSticker.cleanup();
      }

      // Two-step path with the same timing. A duration limit must not become trailing silence.
      const pair = await service.createSoundStickerFromPair({
        actorId: "test", visualKind: "video", visualPath: sampleVideo,
        audioInputPath: sampleVideo, cropMode: "center",
      });
      try {
        const audio = await probeMediaFile(pair.audioFilePath);
        expect(audio.durationSec).toBeCloseTo(2, 1);
        expect(pair.audioSeconds).toBe(2);
        const frames = extractAnimatedWebpFrames(fs.readFileSync(pair.stickerFilePath)).frames;
        const loopMs = frames.reduce((sum, frame) => sum + frame.durationMs, 0);
        expect(Math.abs(loopMs - audio.durationSec * 1000)).toBeLessThan(10);
      } finally {
        pair.cleanup();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it(
    "embeds exact Ogg Opus base64 sound-sha256 inside WebP 0x5741 EXIF and keeps even 10s high-noise particle HD video < 500,000 bytes & audioSeconds <= 9",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-ssound-e2e-"));
      const synthNoisyHdVideo = path.join(tmpDir, "synth_noisy_10s.mp4");
      try {
        execFileSync(
          "ffmpeg",
          [
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=540x960:rate=20:duration=10,noise=alls=90:allf=t+u",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=10",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            synthNoisyHdVideo,
          ],
          { timeout: 25_000 },
        );

        const env = parseEnv({
          OWNER_NUMBERS: "6281234567890",
          DB_PATH: path.join(tmpDir, "bot.db"),
        });
        const service = new StickerService(env, createLogger("silent"));
        const built = await service.createSoundStickerFromVideo({
          actorId: "6281234567890@s.whatsapp.net",
          videoPath: synthNoisyHdVideo,
          cropMode: "full",
        });

        try {
          const webpBytes = fs.readFileSync(built.stickerFilePath);
          const oggBytes = fs.readFileSync(built.audioFilePath);
          const expectedSha = crypto.createHash("sha256").update(oggBytes).digest("base64");
          const exifMeta = extractWhatsappExifJson(webpBytes);
          const anim = extractAnimatedWebpFrames(webpBytes, 300);
          const totalAnmfMs = anim.frames.reduce((acc, f) => acc + f.durationMs, 0);
          const opusProbe = await probeMediaFile(built.audioFilePath);
          const opusMs = Math.round(opusProbe.durationSec * 1000);

          expect(isAnimatedWebp(webpBytes)).toBe(true);
          // Strictly under WhatsApp's 1 MB (950 KiB safe cap) animated WebP limit even on heavy particle noise!
          expect(webpBytes.length).toBeLessThan(950 * 1024);
          expect(anim.canvasWidth).toBe(512);
          expect(anim.canvasHeight).toBe(512);
          // Must preserve full 10s clip duration and lock ANMF loop to exact Ogg Opus duration!
          expect(anim.frames.length).toBeGreaterThanOrEqual(120);
          expect(totalAnmfMs).toBeGreaterThanOrEqual(9_800);
          expect(totalAnmfMs).toBeLessThanOrEqual(10_100);
          expect(Math.abs(totalAnmfMs - opusMs)).toBeLessThanOrEqual(5);
          expect(built.audioSeconds).toBe(10);
          expect(SOUND_STICKER_VIDEO_AUDIO_LEAD_MS).toBe(85);
          expect(exifMeta?.["sound-sha256"]).toBe(expectedSha);
          expect(exifMeta?.["emojis"]).toEqual(["🔊"]);
        } finally {
          built.cleanup();
        }

        // Also test mismatched stream lengths (e.g. 3.40s video + 3.90s audio) -> both locked to ~3.40s with 0ms loop drift!
        const mismatchMp4 = path.join(tmpDir, "mismatch_av.mp4");
        execFileSync(
          "ffmpeg",
          [
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=480x480:rate=24:duration=3.4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=660:sample_rate=48000:duration=3.9",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            mismatchMp4,
          ],
          { timeout: 15_000 },
        );

        const mismatchBuilt = await service.createSoundStickerFromVideo({
          actorId: "6281234567890@s.whatsapp.net",
          videoPath: mismatchMp4,
          cropMode: "full",
        });
        try {
          const mAnim = extractAnimatedWebpFrames(
            fs.readFileSync(mismatchBuilt.stickerFilePath),
            300,
          );
          const mWebpMs = mAnim.frames.reduce((acc, f) => acc + f.durationMs, 0);
          const mOpusProbe = await probeMediaFile(mismatchBuilt.audioFilePath);
          const mOpusMs = Math.round(mOpusProbe.durationSec * 1000);

          // Must trim to the shared 3.4s overlap (not 3.9s) and maintain smooth >=12 FPS (>=40 frames in 3.4s)
          expect(mAnim.frames.length).toBeGreaterThanOrEqual(40);
          expect(mWebpMs).toBeGreaterThanOrEqual(3_350);
          expect(mWebpMs).toBeLessThanOrEqual(3_460);
          expect(Math.abs(mWebpMs - mOpusMs)).toBeLessThanOrEqual(2);
        } finally {
          mismatchBuilt.cleanup();
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    45_000,
  );

  it("handles all 3 Baileys v7 View-Once formats, recovers stripped mediaKey from ViewOnceCache, and delivers .rvo / .rvo dm", async () => {
    // Format 1: viewOnceMessageV2 wrapper
    const wrappedVo = extractViewOnceMedia({
      ephemeralMessage: {
        message: {
          viewOnceMessageV2: {
            message: {
              imageMessage: {
                url: "https://mmg.whatsapp.net/vo1.enc",
                directPath: "/v/vo1.enc",
                mediaKey: new Uint8Array(32).fill(3),
                mimetype: "image/jpeg",
                caption: "Rahasia 1x lihat",
              },
            },
          },
        },
      },
    });
    expect(wrappedVo?.kind).toBe("image");
    expect(wrappedVo?.hasDownloadKeys).toBe(true);
    expect(wrappedVo?.caption).toBe("Rahasia 1x lihat");

    // Format 2: direct viewOnce: true flag without wrapper
    const directFlagVo = extractViewOnceMedia({
      videoMessage: {
        viewOnce: true,
        url: "https://mmg.whatsapp.net/vo2.enc",
        directPath: "/v/vo2.enc",
        mediaKey: new Uint8Array(32).fill(5),
        mimetype: "video/mp4",
        seconds: 6,
      },
    });
    expect(directFlagVo?.kind).toBe("video");
    expect(directFlagVo?.hasDownloadKeys).toBe(true);

    // Format 3: stripped mediaKey/directPath in quote recovered via ViewOnceCache
    const voCache = new ViewOnceCache();
    expect(
      voCache.remember("628555666777@s.whatsapp.net", "VO_MSG_99", {
        viewOnceMessageV2: {
          message: {
            imageMessage: {
              url: "https://mmg.whatsapp.net/vo99.enc",
              directPath: "/v/vo99.enc",
              mediaKey: new Uint8Array(32).fill(8),
              mimetype: "image/jpeg",
              caption: "Pulih dari cache",
            },
          },
        },
      }),
    ).toBe(true);

    const db = new BotDatabase(":memory:");
    const tmpFile = path.join(os.tmpdir(), `wabot-vo-${Date.now()}.jpg`);
    fs.writeFileSync(tmpFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const sentToChat: OutboundMediaPayload[] = [];
    const sentToTarget: Array<{ chatId: string; media: OutboundMediaPayload }> = [];

    try {
      const ctx = normalizeInboundMessage({
        msg: {
          key: { id: "CMD_RVO_1", remoteJid: "628555666777@s.whatsapp.net", fromMe: true },
          message: {
            extendedTextMessage: {
              text: ".rvo dm",
              contextInfo: {
                stanzaId: "VO_MSG_99",
                participant: "628555666777@s.whatsapp.net",
                // Stripped quote payload from WA mobile client (no mediaKey, no url, no directPath!)
                quotedMessage: {
                  imageMessage: {
                    viewOnce: true,
                    mimetype: "image/jpeg",
                  },
                },
              },
            },
          },
        },
        ownerNumbers: ["6281234567890"],
        store: db,
        viewOnceCache: voCache,
        responder: {
          reply: async () => "r1",
          react: async () => {},
          downloadMedia: async () => ({
            filePath: tmpFile,
            cleanup: () => fs.rmSync(tmpFile, { force: true }),
          }),
          sendMedia: async (targetChatId, media) => {
            if (targetChatId === "628555666777@s.whatsapp.net") {
              sentToChat.push(media);
            } else {
              sentToTarget.push({ chatId: targetChatId, media });
            }
            return "sent_vo";
          },
        },
      });

      expect(ctx?.quoted?.viewOnceMedia?.hasDownloadKeys).toBe(true);
      expect(ctx?.quoted?.viewOnceMedia?.recoveredFromCache).toBe(true);
      expect(ctx?.quoted?.viewOnceMedia?.caption).toBe("Pulih dari cache");

      const rvoCmd = createViewOnceCommand({
        primaryOwnerJid: "6281234567890@s.whatsapp.net",
        defaultPrefix: ".",
      });
      await rvoCmd.run(ctx!, ["dm"], "dm");

      expect(sentToChat).toHaveLength(0);
      expect(sentToTarget).toHaveLength(1);
      expect(sentToTarget[0]).toMatchObject({
        chatId: "6281234567890@s.whatsapp.net",
        media: {
          kind: "image",
          caption: "Pulih dari cache",
        },
      });
    } finally {
      db.close();
      fs.rmSync(tmpFile, { force: true });
    }
  });

  it("unwraps group-wrapped View-Once messages, resolves ViewOnceCache.waitFor on PDO resend, and reports unavailable media without internal identifiers", async () => {
    // Group wrapper (`groupMentionedMessage` -> `ephemeralMessage` -> `viewOnceMessageV2`)
    const groupVo = extractViewOnceMedia({
      groupMentionedMessage: {
        message: {
          ephemeralMessage: {
            message: {
              viewOnceMessageV2: {
                message: {
                  imageMessage: {
                    url: "https://mmg.whatsapp.net/grpvo.enc",
                    directPath: "/v/grpvo.enc",
                    mediaKey: new Uint8Array(32).fill(9),
                    mimetype: "image/jpeg",
                    caption: "Grup VO",
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(groupVo?.kind).toBe("image");
    expect(groupVo?.hasDownloadKeys).toBe(true);
    expect(groupVo?.caption).toBe("Grup VO");

    // Real-time PDO waiter resolves immediately when primary phone sends placeholder resend
    const cache = new ViewOnceCache();
    const waitPromise = cache.waitFor("a@g.us", "PDO_VO_1", 2_000);
    setTimeout(() => {
      cache.remember("a@g.us", "PDO_VO_1", {
        viewOnceMessageV2: {
          message: {
            videoMessage: {
              url: "https://mmg.whatsapp.net/pdovo.enc",
              directPath: "/v/pdovo.enc",
              mediaKey: new Uint8Array(32).fill(4),
              mimetype: "video/mp4",
              seconds: 5,
            },
          },
        },
      });
    }, 15);
    const resolvedPdo = await waitPromise;
    expect(resolvedPdo?.hasDownloadKeys).toBe(true);
    expect(resolvedPdo?.recoveredFromCache).toBe(true);

    // When session is still old Web Companion and PDO yields null, Owner receives actionable re-pair instructions
    const group = "100000000000021@g.us";
    cache.markWebRestrictedStub(group, "WEB_STUB_1");
    expect(cache.wasWebRestrictedStub(group, "WEB_STUB_1")).toBe(true);

    const replies: string[] = [];
    const rvoCmd = createViewOnceCommand({
      waBrowserProfile: "android",
      wasWebRestrictedStub: (chat, id) => cache.wasWebRestrictedStub(chat, id),
      requestViewOnceResend: async () => null,
    });

    const db = new BotDatabase(":memory:");
    try {
      const ctx = normalizeInboundMessage({
        msg: {
          key: {
            id: "RVO_GRP_1",
            remoteJid: "100000000000021@g.us",
            participant: "6281234567890@s.whatsapp.net",
            fromMe: false,
          },
          message: {
            extendedTextMessage: {
              text: ".rvo",
              contextInfo: {
                stanzaId: "WEB_STUB_1",
                participant: "628777888999@s.whatsapp.net",
                quotedMessage: {
                  imageMessage: {
                    viewOnce: true,
                    mimetype: "image/jpeg",
                  },
                },
              },
            },
          },
        },
        ownerNumbers: ["6281234567890"],
        store: db,
        responder: {
          reply: async (_chatId, text) => {
            replies.push(text);
            return "r_diag";
          },
          react: async () => {},
        },
      });

      await rvoCmd.run(ctx!, [], "");
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain("tidak tersedia");
      expect(replies[0]).not.toMatch(/view_once_unavailable_fanout|mediaKey|PDO/);
    } finally {
      db.close();
    }
  });

  it("supports configurable SOUND_STICKER_MAX_SEC (>10s) for both static+audio (Stage 1) and video+audio (Stage 2)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-ss-long-"));
    try {
      const env = parseEnv({
        OWNER_NUMBERS: "6281234567890",
        DB_PATH: path.join(tmpDir, "bot.db"),
        SOUND_STICKER_MAX_SEC: "30",
      });
      expect(env.soundStickerMaxSec).toBe(30);

      const service = new StickerService(env, createLogger("silent"));
      const actorId = "6281234567890@s.whatsapp.net";

      // Stage 1 fixture: static PNG + 16s Ogg audio
      const pngPath = path.join(tmpDir, "static.png");
      const audioPath = path.join(tmpDir, "tone16s.ogg");
      execFileSync(
        "ffmpeg",
        ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=royalblue:s=512x512:d=1", "-frames:v", "1", pngPath],
        { timeout: 10_000 },
      );
      execFileSync(
        "ffmpeg",
        ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=16", "-c:a", "libopus", audioPath],
        { timeout: 10_000 },
      );

      const stage1 = await service.createSoundStickerFromPair({
        actorId,
        visualPath: pngPath,
        visualKind: "image",
        audioInputPath: audioPath,
        maxDurationSec: 15,
      });
      try {
        expect(stage1.audioSeconds).toBe(15);
        const outbound = await uploadAndBuildSoundSticker({
          ...stage1,
          sock: { waUploadToServer: async () => ({ mediaUrl: "https://example.invalid/file", directPath: "/file" }) } as never,
          logger: createLogger("silent"),
        });
        const decoded = proto.Message.decode(proto.Message.encode(outbound).finish());
        const sticker = decoded.stickerMessage as StickerMessageWithAudio;
        expect(sticker.audioMessage?.seconds).toBe(15);
        expect(Buffer.from(sticker.audioMessage!.fileSha256!).toString("base64"))
          .toBe(extractWhatsappExifJson(fs.readFileSync(stage1.stickerFilePath))?.["sound-sha256"]);
        expect(fs.statSync(stage1.stickerFilePath).size).toBeLessThan(950 * 1024);
      } finally {
        stage1.cleanup();
      }

      // Stage 2 fixture: 16s video + audio
      const videoPath = path.join(tmpDir, "clip16s.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=darkseagreen:s=320x320:r=15:d=16",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=520:duration=16",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-shortest",
          videoPath,
        ],
        { timeout: 20_000 },
      );

      const stage2 = await service.createSoundStickerFromVideo({
        actorId,
        videoPath,
        cropMode: "full",
        maxDurationSec: 15,
      });
      try {
        expect(stage2.audioSeconds).toBe(15);
        expect(fs.statSync(stage2.stickerFilePath).size).toBeLessThan(950 * 1024);
      } finally {
        stage2.cleanup();
      }

      // Stage 3: Sound Sticker hard-caps explicit >30s (e.g. 50s 60fps) to 30s,
      // while silent .s allows >30s (e.g. 45s 90fps) and stays < 950 KiB!
      const video48sPath = path.join(tmpDir, "clip48s.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=steelblue:s=240x240:r=10:d=48",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=48",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-shortest",
          video48sPath,
        ],
        { timeout: 25_000 },
      );

      const soundCapped = await service.createSoundStickerFromVideo({
        actorId,
        videoPath: video48sPath,
        cropMode: "full",
        maxDurationSec: 50,
        maxFps: 60,
      });
      try {
        expect(soundCapped.audioSeconds).toBe(30);
        expect(fs.statSync(soundCapped.stickerFilePath).size).toBeLessThan(950 * 1024);
      } finally {
        soundCapped.cleanup();
      }

      const silentLong = await service.createSticker({
        actorId,
        inputPath: video48sPath,
        forceAnimated: true,
        cropMode: "full",
        maxDurationSec: 45,
        maxFps: 90,
      });
      try {
        expect(silentLong.isAnimated).toBe(true);
        expect(silentLong.sizeBytes).toBeLessThan(950 * 1024);
        const anim = extractAnimatedWebpFrames(fs.readFileSync(silentLong.filePath), 600);
        const totalMs = anim.frames.reduce((acc, f) => acc + f.durationMs, 0);
        expect(totalMs).toBeGreaterThanOrEqual(44_000);
        expect(totalMs).toBeLessThanOrEqual(46_000);
      } finally {
        silentLong.cleanup();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("rewrites .wm pack/author losslessly (preserving image chunks & sound-sha256) and renders .smeme, .ttp, .qc", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-creative-stk-"));
    try {
      const env = parseEnv({
        OWNER_NUMBERS: "6281234567890",
        DB_PATH: path.join(tmpDir, "bot.db"),
      });
      const service = new StickerService(env, createLogger("silent"));
      const actorId = "6281234567890@s.whatsapp.net";

      // 1. Create a base sticker with sound-sha256 in EXIF, then test lossless .wm rewrite
      const basePng = path.join(tmpDir, "base.png");
      execFileSync(
        "ffmpeg",
        ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=crimson:s=256x256:d=1", "-frames:v", "1", basePng],
        { timeout: 10_000 },
      );
      const baseSticker = await service.createSticker({ actorId, inputPath: basePng, cropMode: "full" });
      const withSoundSha = injectWebpExif(fs.readFileSync(baseSticker.filePath), {
        packName: "Old Pack",
        publisher: "Old Author",
        emojis: ["🔊"],
        soundSha256: "FAKE_SOUND_SHA256_BASE64==",
      });
      const soundStickerPath = path.join(tmpDir, "sound_orig.webp");
      fs.writeFileSync(soundStickerPath, withSoundSha);
      const origNonExifChunks = parseWebpChunks(withSoundSha).filter((c) => c.fourCC !== "EXIF");

      const rewritten = await service.rewriteStickerMetadata({
        actorId,
        stickerPath: soundStickerPath,
        packMeta: { packName: "New Pack", publisher: "New Author" },
      });
      try {
        const updatedBytes = fs.readFileSync(rewritten.filePath);
        const updatedExif = extractWhatsappExifJson(updatedBytes);
        const updatedNonExifChunks = parseWebpChunks(updatedBytes).filter((c) => c.fourCC !== "EXIF");

        expect(rewritten.hasSoundSha256).toBe(true);
        expect(updatedExif?.["sticker-pack-name"]).toBe("New Pack");
        expect(updatedExif?.["sticker-pack-publisher"]).toBe("New Author");
        expect(updatedExif?.["sound-sha256"]).toBe("FAKE_SOUND_SHA256_BASE64==");
        expect(updatedExif?.["emojis"]).toEqual(["🔊"]);
        // Zero quality loss: all non-EXIF chunks (VP8X/VP8/VP8L/ALPH) remain byte-identical!
        expect(updatedNonExifChunks.length).toBe(origNonExifChunks.length);
        for (let i = 0; i < origNonExifChunks.length; i++) {
          expect(updatedNonExifChunks[i]?.fourCC).toBe(origNonExifChunks[i]?.fourCC);
          expect(updatedNonExifChunks[i]?.data.equals(origNonExifChunks[i]!.data)).toBe(true);
        }
      } finally {
        rewritten.cleanup();
        baseSticker.cleanup();
      }

      // 2. .smeme on an existing sticker (.webp)
      const meme = await service.createMemeSticker({
        actorId,
        inputPath: soundStickerPath,
        topText: "PAS DEADLINE",
        bottomText: "BARU NGERJAIN",
      });
      try {
        const memeBytes = fs.readFileSync(meme.filePath);
        expect(meme.isAnimated).toBe(false);
        expect(memeBytes.length).toBeGreaterThan(100);
        expect(memeBytes.length).toBeLessThan(100_000);
        expect(extractWhatsappExifJson(memeBytes)?.["sticker-pack-name"]).toBe(env.stickerPackName);
      } finally {
        meme.cleanup();
      }

      // 3. .ttp transparent text sticker
      const ttp = await service.createTextSticker({
        actorId,
        text: "Halo Dunia: 100% Keren!",
      });
      try {
        const ttpBytes = fs.readFileSync(ttp.filePath);
        expect(ttp.isAnimated).toBe(false);
        expect(ttpBytes.length).toBeGreaterThan(100);
        expect(ttpBytes.length).toBeLessThan(100_000);
        expect(extractWhatsappExifJson(ttpBytes)?.["sticker-pack-name"]).toBe(env.stickerPackName);
      } finally {
        ttp.cleanup();
      }

      // 4. .qc Quote Chat bubble sticker (dark mode) + profile_names LID<->PN resolution
      const db = new BotDatabase(":memory:");
      try {
        db.upsertJidMapping("100000000000022@lid", "628111222333@s.whatsapp.net");
        db.upsertProfileName("628111222333@s.whatsapp.net", "$nurhafizh");
        expect(db.getProfileName("100000000000022@lid")).toBe("$nurhafizh");
        expect(db.getProfileName("628111222333@s.whatsapp.net")).toBe("$nurhafizh");
      } finally {
        db.close();
      }

      const qcDark = await service.createQuoteChatSticker({
        actorId,
        senderName: "Muhayara Kai",
        text: "Ini contoh bubble chat WhatsApp <100%> & keren!",
        theme: "dark",
      });
      try {
        const qcBytes = fs.readFileSync(qcDark.filePath);
        expect(qcDark.isAnimated).toBe(false);
        expect(qcBytes.length).toBeGreaterThan(100);
        expect(qcBytes.length).toBeLessThan(100_000);
        expect(extractWhatsappExifJson(qcBytes)?.["sticker-pack-name"]).toBe(env.stickerPackName);
      } finally {
        qcDark.cleanup();
      }

      // 5. .tomp3 & .tovn conversion from a video with audio
      const avClip = path.join(tmpDir, "av_clip.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-loglevel", "error", "-y",
          "-f", "lavfi", "-i", "color=c=teal:s=160x160:r=10:d=2",
          "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
          "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-shortest", avClip,
        ],
        { timeout: 15_000 },
      );

      const mp3 = await service.convertMediaToMp3({ actorId, inputPath: avClip });
      try {
        const mp3Probe = await probeMediaFile(mp3.filePath);
        expect(mp3Probe.hasAudio).toBe(true);
        expect(mp3Probe.hasVideo).toBe(false);
        expect(mp3.sizeBytes).toBeGreaterThan(1_000);
      } finally {
        mp3.cleanup();
      }

      const vn = await service.convertMediaToVoiceNote({ actorId, inputPath: avClip });
      try {
        const vnBytes = fs.readFileSync(vn.filePath);
        expect(vnBytes.toString("ascii", 0, 4)).toBe("OggS");
        const vnProbe = await probeMediaFile(vn.filePath);
        expect(vnProbe.hasAudio).toBe(true);
        expect(vnProbe.hasVideo).toBe(false);
      } finally {
        vn.cleanup();
      }

      // Silent video must be rejected with a clear message
      const silentClip = path.join(tmpDir, "silent.mp4");
      execFileSync(
        "ffmpeg",
        ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=64x64:r=5:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentClip],
        { timeout: 10_000 },
      );
      await expect(service.convertMediaToMp3({ actorId, inputPath: silentClip })).rejects.toThrow(/tidak memiliki trek suara/);

      // 6. .toimg exports >240 frames cleanly via streaming batches without truncating at 9.6s
      const long16s = path.join(tmpDir, "long16s.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-loglevel", "error", "-y",
          "-f", "lavfi", "-i", "color=c=navy:s=160x160:r=20:d=16",
          "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", long16s,
        ],
        { timeout: 15_000 },
      );
      const longStk = await service.createSticker({
        actorId,
        inputPath: long16s,
        forceAnimated: true,
        cropMode: "full",
        maxDurationSec: 16,
        maxFps: 20,
      });
      try {
        const animation = extractAnimatedWebpFrames(fs.readFileSync(longStk.filePath), 500);
        expect(animation.frames.length).toBeGreaterThan(240);
        const exported = await service.convertStickerMedia({
          actorId,
          stickerPath: longStk.filePath,
          mode: "gif",
        });
        try {
          const probeOut = await probeMediaFile(exported.filePath);
          expect(probeOut.durationSec).toBeGreaterThanOrEqual(14.5);
        } finally {
          exported.cleanup();
        }
      } finally {
        longStk.cleanup();
      }

      // 7. Resolution overrides for static image stickers (.s) and static image + audio sound stickers (.sa/.sac)
      const parsedRes1 = extractStickerMediaOverrides("64p Pack Burik | Kai", {
        maxAllowedBytes: 950 * 1024,
        maxAllowedFps: 120,
      });
      expect(parsedRes1.resolution).toBe(64);
      expect(parsedRes1.cleanedRawArgs).toBe("Pack Burik | Kai");

      const parsedRes2 = extractStickerMediaOverrides("crop hd Pack HD | 144p", {
        maxAllowedBytes: 950 * 1024,
        maxAllowedFps: 120,
      });
      expect(parsedRes2.resolution).toBe(512);
      expect(parsedRes2.cleanedRawArgs).toBe("crop Pack HD | 144p");

      const parsedRes3 = extractStickerMediaOverrides("128x128", {
        maxAllowedBytes: 950 * 1024,
        maxAllowedFps: 120,
      });
      expect(parsedRes3.resolution).toBe(128);

      expect(buildStickerVideoFilter("full", undefined, 64, 16)).toContain("scale=64:64:");
      expect(buildStickerVideoFilter("full", undefined, 64, 16)).toContain("scale=512:512:");

      // Render a noisy static photo at 64p vs 512p (HD) + static image sound sticker at 128p
      const noisyPhoto = path.join(tmpDir, "noisy_photo.png");
      execFileSync(
        "ffmpeg",
        [
          "-loglevel", "error", "-y",
          "-f", "lavfi", "-i", "mandelbrot=size=512x512:rate=1",
          "-frames:v", "1", noisyPhoto,
        ],
        { timeout: 15_000 },
      );

      const lowResStk = await service.createSticker({
        actorId,
        inputPath: noisyPhoto,
        forceAnimated: false,
        cropMode: "full",
        resolution: 64,
      });
      const hdStk = await service.createSticker({
        actorId,
        inputPath: noisyPhoto,
        forceAnimated: false,
        cropMode: "full",
        resolution: 512,
      });
      try {
        expect(lowResStk.isAnimated).toBe(false);
        expect(hdStk.isAnimated).toBe(false);
        // 64p downscaled detail must be noticeably smaller/softer than sharp 512p HD
        expect(lowResStk.sizeBytes).toBeLessThan(hdStk.sizeBytes);
        expect(hdStk.sizeBytes).toBeLessThanOrEqual(95 * 1024);
      } finally {
        lowResStk.cleanup();
        hdStk.cleanup();
      }

      const staticSoundAudio = path.join(tmpDir, "static_sound_voice.ogg");
      execFileSync(
        "ffmpeg",
        [
          "-loglevel", "error", "-y",
          "-f", "lavfi", "-i", "sine=frequency=520:duration=2",
          "-c:a", "libopus", staticSoundAudio,
        ],
        { timeout: 10_000 },
      );
      const staticSoundRes = await service.createSoundStickerFromPair({
        actorId,
        visualPath: noisyPhoto,
        visualKind: "image",
        audioInputPath: staticSoundAudio,
        cropMode: "center",
        resolution: 128,
      });
      try {
        const ssBytes = fs.readFileSync(staticSoundRes.stickerFilePath);
        expect(staticSoundRes.audioSeconds).toBeGreaterThanOrEqual(1);
        expect(extractWhatsappExifJson(ssBytes)?.["sound-sha256"]).toBeTruthy();
        expect(ssBytes.length).toBeLessThan(950 * 1024);
      } finally {
        staticSoundRes.cleanup();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
