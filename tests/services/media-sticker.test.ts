import { proto } from "@whiskeysockets/baileys";
import { describe, expect, it } from "vitest";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import { BotDatabase } from "../../src/services/db/store.js";
import {
  buildSoundStickerMessageProto,
  ensureSoundStickerProtoPatched,
  type StickerMessageWithAudio,
} from "../../src/services/media/audio-sticker-proto.js";
import {
  assembleWebpChunks,
  extractFirstStaticWebpFrame,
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
    expect(exif!.data.toString("utf8")).toContain("Muhayara.Kai");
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

    expect(decoded.stickerMessage?.url).toBe("https://mmg.whatsapp.net/v/t62.15575-24/sticker.enc");
    const stickerWithAudio = decoded.stickerMessage as StickerMessageWithAudio;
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
    } finally {
      db.close();
    }
  });
});
