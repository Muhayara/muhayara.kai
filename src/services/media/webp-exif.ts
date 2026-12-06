export interface StickerExifMetadata {
  readonly packId?: string;
  readonly packName: string;
  readonly publisher: string;
  readonly emojis?: readonly string[];
}

interface RiffChunk {
  readonly fourCC: string;
  readonly data: Buffer;
}

const RIFF_MAGIC = "RIFF";
const WEBP_MAGIC = "WEBP";
const VP8X_EXIF_FLAG = 0x08;
const VP8X_ANIM_FLAG = 0x02;
const VP8X_ALPHA_FLAG = 0x10;

export function parseWebpChunks(webp: Buffer): RiffChunk[] {
  if (
    webp.length < 12 ||
    webp.toString("ascii", 0, 4) !== RIFF_MAGIC ||
    webp.toString("ascii", 8, 12) !== WEBP_MAGIC
  ) {
    throw new Error("File bukan kontainer RIFF WEBP yang valid.");
  }

  const chunks: RiffChunk[] = [];
  let offset = 12;

  while (offset + 8 <= webp.length) {
    const fourCC = webp.toString("ascii", offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + size, webp.length);
    chunks.push({
      fourCC,
      data: Buffer.from(webp.subarray(dataStart, dataEnd)),
    });
    const paddedSize = size + (size % 2);
    offset = dataStart + paddedSize;
  }

  return chunks;
}

export function assembleWebpChunks(chunks: readonly RiffChunk[]): Buffer {
  const parts: Buffer[] = [];
  let bodyLength = 4; // "WEBP"

  for (const chunk of chunks) {
    const header = Buffer.alloc(8);
    header.write(chunk.fourCC.padEnd(4, " ").slice(0, 4), 0, 4, "ascii");
    header.writeUInt32LE(chunk.data.length, 4);
    parts.push(header, chunk.data);
    bodyLength += 8 + chunk.data.length;

    if (chunk.data.length % 2 === 1) {
      parts.push(Buffer.from([0x00]));
      bodyLength += 1;
    }
  }

  const riffHeader = Buffer.alloc(12);
  riffHeader.write(RIFF_MAGIC, 0, 4, "ascii");
  riffHeader.writeUInt32LE(bodyLength, 4);
  riffHeader.write(WEBP_MAGIC, 8, 4, "ascii");

  return Buffer.concat([riffHeader, ...parts]);
}

function readDimensionsFromSimpleWebp(chunks: readonly RiffChunk[]): {
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
} {
  let hasAlpha = chunks.some((c) => c.fourCC === "ALPH");

  for (const c of chunks) {
    if (c.fourCC === "VP8L" && c.data.length >= 5 && c.data[0] === 0x2f) {
      const bits = c.data.readUInt32LE(1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      hasAlpha = hasAlpha || Boolean((bits >>> 28) & 0x01);
      return { width, height, hasAlpha };
    }
    if (
      c.fourCC === "VP8 " &&
      c.data.length >= 10 &&
      c.data[3] === 0x9d &&
      c.data[4] === 0x01 &&
      c.data[5] === 0x2a
    ) {
      const width = c.data.readUInt16LE(6) & 0x3fff;
      const height = c.data.readUInt16LE(8) & 0x3fff;
      return { width: width || 512, height: height || 512, hasAlpha };
    }
  }

  return { width: 512, height: 512, hasAlpha };
}

function writeUInt24LE(buf: Buffer, value: number, offset: number): void {
  const clamped = Math.max(0, Math.min(0xffffff, value));
  buf[offset] = clamped & 0xff;
  buf[offset + 1] = (clamped >>> 8) & 0xff;
  buf[offset + 2] = (clamped >>> 16) & 0xff;
}

export function buildWhatsappExifPayload(meta: StickerExifMetadata): Buffer {
  const jsonPayload = {
    "sticker-pack-id": meta.packId ?? "com.muhayara.kai.sticker",
    "sticker-pack-name": meta.packName,
    "sticker-pack-publisher": meta.publisher,
    emojis: meta.emojis && meta.emojis.length > 0 ? [...meta.emojis] : ["✨"],
  };

  const jsonBytes = Buffer.from(JSON.stringify(jsonPayload), "utf8");
  const tiffHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, // Little-endian TIFF header
    0x08, 0x00, 0x00, 0x00, // First IFD offset = 8
    0x01, 0x00,             // 1 IFD entry
    0x41, 0x57,             // Tag 0x5741 ("WA" in LE)
    0x07, 0x00,             // Type 7 (UNDEFINED)
    0x00, 0x00, 0x00, 0x00, // Byte count placeholder
    0x16, 0x00, 0x00, 0x00, // Value offset = 22
  ]);
  tiffHeader.writeUInt32LE(jsonBytes.length, 14);

  return Buffer.concat([tiffHeader, jsonBytes]);
}

export function injectWebpExif(webp: Buffer, meta: StickerExifMetadata): Buffer {
  const chunks = parseWebpChunks(webp).filter((c) => c.fourCC !== "EXIF");
  const exifData = buildWhatsappExifPayload(meta);

  const vp8xIndex = chunks.findIndex((c) => c.fourCC === "VP8X");
  if (vp8xIndex >= 0) {
    const existing = chunks[vp8xIndex]!;
    const updatedVp8x = Buffer.from(existing.data);
    if (updatedVp8x.length >= 10) {
      updatedVp8x[0] = (updatedVp8x[0] ?? 0) | VP8X_EXIF_FLAG;
    }
    chunks[vp8xIndex] = { fourCC: "VP8X", data: updatedVp8x };
    chunks.push({ fourCC: "EXIF", data: exifData });
    return assembleWebpChunks(chunks);
  }

  const dims = readDimensionsFromSimpleWebp(chunks);
  const vp8xPayload = Buffer.alloc(10, 0);
  vp8xPayload[0] = VP8X_EXIF_FLAG | (dims.hasAlpha ? VP8X_ALPHA_FLAG : 0);
  writeUInt24LE(vp8xPayload, Math.max(0, dims.width - 1), 4);
  writeUInt24LE(vp8xPayload, Math.max(0, dims.height - 1), 7);

  return assembleWebpChunks([
    { fourCC: "VP8X", data: vp8xPayload },
    ...chunks,
    { fourCC: "EXIF", data: exifData },
  ]);
}

export function isAnimatedWebp(webp: Buffer): boolean {
  try {
    const chunks = parseWebpChunks(webp);
    for (const c of chunks) {
      if (c.fourCC === "ANIM" || c.fourCC === "ANMF") return true;
      if (c.fourCC === "VP8X" && c.data.length >= 1 && ((c.data[0] ?? 0) & VP8X_ANIM_FLAG) !== 0) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Extracts the first ANMF frame payload as a standalone single-frame WebP
 * so standard `ffmpeg` builds without animated WebP demuxers can still render PNGs cleanly.
 */
export function extractFirstStaticWebpFrame(webp: Buffer): Buffer {
  const chunks = parseWebpChunks(webp);
  const anmf = chunks.find((c) => c.fourCC === "ANMF");
  if (!anmf || anmf.data.length <= 24) {
    return webp;
  }

  // ANMF payload: 16-byte frame header followed by frame subchunks (ALPH / VP8 / VP8L)
  const frameWidth = ((anmf.data[6] ?? 0) | ((anmf.data[7] ?? 0) << 8) | ((anmf.data[8] ?? 0) << 16)) + 1;
  const frameHeight = ((anmf.data[9] ?? 0) | ((anmf.data[10] ?? 0) << 8) | ((anmf.data[11] ?? 0) << 16)) + 1;
  const subChunks: RiffChunk[] = [];
  let offset = 16;

  while (offset + 8 <= anmf.data.length) {
    const fourCC = anmf.data.toString("ascii", offset, offset + 4);
    const size = anmf.data.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(start + size, anmf.data.length);
    subChunks.push({
      fourCC,
      data: Buffer.from(anmf.data.subarray(start, end)),
    });
    offset = start + size + (size % 2);
  }

  if (subChunks.length === 0) {
    return webp;
  }

  const hasAlpha = subChunks.some((c) => c.fourCC === "ALPH" || c.fourCC === "VP8L");
  if (hasAlpha && subChunks.some((c) => c.fourCC === "ALPH")) {
    const vp8x = Buffer.alloc(10, 0);
    vp8x[0] = VP8X_ALPHA_FLAG;
    writeUInt24LE(vp8x, Math.max(0, frameWidth - 1), 4);
    writeUInt24LE(vp8x, Math.max(0, frameHeight - 1), 7);
    return assembleWebpChunks([{ fourCC: "VP8X", data: vp8x }, ...subChunks]);
  }

  return assembleWebpChunks(subChunks);
}
