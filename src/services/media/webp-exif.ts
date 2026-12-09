import crypto from "node:crypto";

export interface StickerExifMetadata {
  readonly packId?: string;
  readonly packName: string;
  readonly publisher: string;
  readonly emojis?: readonly string[];
  readonly soundSha256?: string | null;
}

export interface InjectWebpExifOptions {
  /**
   * Bila > 0 dan input masih berupa WebP statis (`VP8 ` / `VP8L`), otomatis membungkusnya
   * menjadi 1-frame Animated WebP (`VP8X` + `ANIM` + `ANMF` + `EXIF`) sesuai syarat Sound Sticker WA.
   */
  readonly forceAnimatedDurationMs?: number;
  /**
   * Bila > 0 dan input sudah berupa Animated WebP (`ANIM` + `ANMF`), menyelaraskan total durasi
   * seluruh frame `ANMF` agar sama persis (dalam milidetik) dengan durasi audio Ogg Opus,
   * sehingga siklus loop visual & audio tidak pernah meleset (0 ms drift).
   */
  readonly syncAnimatedLoopDurationMs?: number;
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

function readUInt24LE(buf: Buffer, offset: number): number {
  if (offset + 3 > buf.length) return 0;
  return (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8) | ((buf[offset + 2] ?? 0) << 16);
}

function writeUInt24LE(buf: Buffer, value: number, offset: number): void {
  const clamped = Math.max(0, Math.min(0xffffff, value));
  buf[offset] = clamped & 0xff;
  buf[offset + 1] = (clamped >>> 8) & 0xff;
  buf[offset + 2] = (clamped >>> 16) & 0xff;
}

function deriveDeterministicPackId(packName: string, publisher: string): string {
  const hex = crypto
    .createHash("sha256")
    .update(`com.muhayara.kai.sticker|${packName}|${publisher}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function buildWhatsappExifPayload(meta: StickerExifMetadata): Buffer {
  const defaultEmoji = meta.soundSha256 ? "🔊" : "✨";
  const jsonPayload: Record<string, unknown> = {
    "sticker-pack-id": meta.packId ?? deriveDeterministicPackId(meta.packName, meta.publisher),
    "sticker-pack-name": meta.packName,
    "sticker-pack-publisher": meta.publisher,
    emojis: meta.emojis && meta.emojis.length > 0 ? [...meta.emojis] : [defaultEmoji],
  };
  if (meta.soundSha256) {
    jsonPayload["sound-sha256"] = meta.soundSha256;
  }

  const jsonBytes = Buffer.from(JSON.stringify(jsonPayload), "utf8");
  // Big-endian TIFF 6.0 header ("MM\0*", 26 bytes termasuk 4-byte nextIFDOffset = 0)
  // dengan 1 entri IFD0 bertag 0x5741 ("WA") agar "sound-sha256" terbaca oleh parser native WhatsApp.
  const tiffHeader = Buffer.alloc(26);
  tiffHeader[0] = 0x4d; // 'M'
  tiffHeader[1] = 0x4d; // 'M'
  tiffHeader[2] = 0x00;
  tiffHeader[3] = 0x2a; // 42 (Big-Endian)
  tiffHeader.writeUInt32BE(8, 4); // First IFD0 offset = 8
  tiffHeader.writeUInt16BE(1, 8); // 1 IFD0 entry
  tiffHeader.writeUInt16BE(0x5741, 10); // Tag 0x5741 ("WA")
  tiffHeader.writeUInt16BE(7, 12); // Type 7 (UNDEFINED)
  tiffHeader.writeUInt32BE(jsonBytes.length, 14); // Byte count
  tiffHeader.writeUInt32BE(26, 18); // Value offset = 26
  tiffHeader.writeUInt32BE(0, 22); // Next IFD offset = 0

  return Buffer.concat([tiffHeader, jsonBytes]);
}

function parseExifJson(payload: Buffer): Record<string, unknown> | null {
  try {
    return JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function extractWhatsappExifJson(webp: Buffer): Record<string, unknown> | null {
  const chunks = parseWebpChunks(webp);
  const exif = chunks.find((c) => c.fourCC === "EXIF");
  if (!exif || exif.data.length < 22) return null;

  const payload = exif.data;
  if (
    payload.length > 26 &&
    payload[0] === 0x4d &&
    payload[1] === 0x4d &&
    payload.readUInt16BE(10) === 0x5741
  ) {
    const len = payload.readUInt32BE(14);
    const off = payload.readUInt32BE(18);
    if (off + len <= payload.length) {
      return parseExifJson(payload.subarray(off, off + len));
    }
  }

  const braceIdx = payload.indexOf(0x7b); // '{'
  if (braceIdx >= 0) {
    return parseExifJson(payload.subarray(braceIdx));
  }
  return null;
}

export function injectWebpExif(
  webp: Buffer,
  meta: StickerExifMetadata,
  options?: InjectWebpExifOptions,
): Buffer {
  const rawChunks = parseWebpChunks(webp);
  const chunks = rawChunks.filter((c) => c.fourCC !== "EXIF");
  const exifData = buildWhatsappExifPayload(meta);

  const hasAnimChunks =
    chunks.some((c) => c.fourCC === "ANIM") && chunks.some((c) => c.fourCC === "ANMF");
  const existingVp8x = chunks.find((c) => c.fourCC === "VP8X");
  const dims = existingVp8x && existingVp8x.data.length >= 10
    ? {
        width: readUInt24LE(existingVp8x.data, 4) + 1,
        height: readUInt24LE(existingVp8x.data, 7) + 1,
        hasAlpha:
          ((existingVp8x.data[0] ?? 0) & VP8X_ALPHA_FLAG) !== 0 ||
          chunks.some((c) => c.fourCC === "ALPH" || c.fourCC === "VP8L"),
      }
    : readDimensionsFromSimpleWebp(chunks);

  if (hasAnimChunks) {
    const xmpChunks = chunks.filter((c) => c.fourCC === "XMP ");
    const bodyChunks = chunks
      .filter((c) => c.fourCC !== "VP8X" && c.fourCC !== "XMP ")
      .map((c) => (c.fourCC === "ANMF" ? { fourCC: "ANMF", data: Buffer.from(c.data) } : c));

    const targetLoopMs = Math.round(options?.syncAnimatedLoopDurationMs ?? 0);
    if (targetLoopMs >= 200) {
      const anmfChunks = bodyChunks.filter((c) => c.fourCC === "ANMF" && c.data.length >= 16);
      if (anmfChunks.length > 0) {
        let currentTotalMs = 0;
        const durations = anmfChunks.map((c) => {
          const d = readUInt24LE(c.data, 12);
          const safeD = d > 0 ? d : 66;
          currentTotalMs += safeD;
          return safeD;
        });

        let deltaMs = targetLoopMs - currentTotalMs;
        // Hanya selaraskan bila durasi klip memang berasal dari timeline yang sama (selisih <= 2500 ms)
        if (deltaMs !== 0 && Math.abs(deltaMs) <= 2_500) {
          const minFrameMs = 16;
          const count = durations.length;
          // Sebar selisih secara merata dari frame terakhir ke awal agar ritme antar-frame tetap halus
          let safetyPass = 0;
          while (deltaMs !== 0 && safetyPass < 8) {
            safetyPass += 1;
            let changedInPass = false;
            for (let idx = count - 1; idx >= 0 && deltaMs !== 0; idx--) {
              if (deltaMs > 0) {
                durations[idx] = durations[idx]! + 1;
                deltaMs -= 1;
                changedInPass = true;
              } else if (durations[idx]! > minFrameMs) {
                durations[idx] = durations[idx]! - 1;
                deltaMs += 1;
                changedInPass = true;
              }
            }
            if (!changedInPass) break;
          }
          if (deltaMs > 0) {
            durations[count - 1] = durations[count - 1]! + deltaMs;
          }
          for (let idx = 0; idx < count; idx++) {
            writeUInt24LE(anmfChunks[idx]!.data, durations[idx]!, 12);
          }
        }
      }
    }

    const vp8xPayload = Buffer.alloc(10, 0);
    const oldFlags = existingVp8x?.data[0] ?? 0;
    vp8xPayload[0] =
      oldFlags | VP8X_ANIM_FLAG | VP8X_EXIF_FLAG | (dims.hasAlpha ? VP8X_ALPHA_FLAG : 0);
    writeUInt24LE(vp8xPayload, Math.max(0, dims.width - 1), 4);
    writeUInt24LE(vp8xPayload, Math.max(0, dims.height - 1), 7);

    return assembleWebpChunks([
      { fourCC: "VP8X", data: vp8xPayload },
      ...bodyChunks,
      { fourCC: "EXIF", data: exifData },
      ...xmpChunks,
    ]);
  }

  const forceAnimMs = options?.forceAnimatedDurationMs ?? 0;
  if (forceAnimMs > 0) {
    const frameChunks = chunks.filter(
      (c) => c.fourCC === "ALPH" || c.fourCC === "VP8 " || c.fourCC === "VP8L",
    );
    if (frameChunks.some((c) => c.fourCC === "VP8 " || c.fourCC === "VP8L")) {
      const subParts: Buffer[] = [];
      for (const fc of frameChunks) {
        const hdr = Buffer.alloc(8);
        hdr.write(fc.fourCC, 0, 4, "ascii");
        hdr.writeUInt32LE(fc.data.length, 4);
        subParts.push(hdr, fc.data);
        if (fc.data.length % 2 === 1) {
          subParts.push(Buffer.from([0x00]));
        }
      }

      const vp8xPayload = Buffer.alloc(10, 0);
      vp8xPayload[0] = VP8X_ANIM_FLAG | VP8X_EXIF_FLAG | (dims.hasAlpha ? VP8X_ALPHA_FLAG : 0);
      writeUInt24LE(vp8xPayload, Math.max(0, dims.width - 1), 4);
      writeUInt24LE(vp8xPayload, Math.max(0, dims.height - 1), 7);

      const animPayload = Buffer.alloc(6, 0);
      const anmfHeader = Buffer.alloc(16, 0);
      writeUInt24LE(anmfHeader, 0, 0);
      writeUInt24LE(anmfHeader, 0, 3);
      writeUInt24LE(anmfHeader, Math.max(0, dims.width - 1), 6);
      writeUInt24LE(anmfHeader, Math.max(0, dims.height - 1), 9);
      writeUInt24LE(
        anmfHeader,
        Math.max(100, Math.min(0xffffff, Math.round(forceAnimMs))),
        12,
      );
      anmfHeader[15] = 0x02; // Do not alpha-blend over empty background

      return assembleWebpChunks([
        { fourCC: "VP8X", data: vp8xPayload },
        { fourCC: "ANIM", data: animPayload },
        { fourCC: "ANMF", data: Buffer.concat([anmfHeader, ...subParts]) },
        { fourCC: "EXIF", data: exifData },
      ]);
    }
  }

  if (existingVp8x) {
    const vp8xIndex = chunks.findIndex((c) => c.fourCC === "VP8X");
    const updatedVp8x = Buffer.from(existingVp8x.data);
    if (updatedVp8x.length >= 10) {
      updatedVp8x[0] = (updatedVp8x[0] ?? 0) | VP8X_EXIF_FLAG;
    }
    chunks[vp8xIndex] = { fourCC: "VP8X", data: updatedVp8x };
    chunks.push({ fourCC: "EXIF", data: exifData });
    return assembleWebpChunks(chunks);
  }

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

export function webpHasAlpha(webp: Buffer): boolean {
  const chunks = parseWebpChunks(webp);
  const extended = chunks.find((chunk) => chunk.fourCC === "VP8X");
  if (((extended?.data[0] ?? 0) & VP8X_ALPHA_FLAG) !== 0 || readDimensionsFromSimpleWebp(chunks).hasAlpha) {
    return true;
  }

  // Some encoders omit the canvas alpha bit while individual ANMF frames carry alpha.
  const { canvasWidth, canvasHeight, frames } = extractAnimatedWebpFrames(webp);
  const first = frames[0];
  const partialCanvas = first !== undefined
    && (first.x !== 0 || first.y !== 0 || first.width < canvasWidth || first.height < canvasHeight);
  return partialCanvas || frames.some((frame) => readDimensionsFromSimpleWebp(parseWebpChunks(frame.webpBytes)).hasAlpha);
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

export interface ExtractedWebpAnimFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly durationMs: number;
  readonly blend: boolean;
  readonly disposeToBg: boolean;
  readonly webpBytes: Buffer;
}

export interface ExtractedWebpAnimation {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly frames: readonly ExtractedWebpAnimFrame[];
}

function wrapAnmfSubchunksToStandaloneWebp(
  anmfData: Buffer,
  frameWidth: number,
  frameHeight: number,
): Buffer | null {
  const subChunks: RiffChunk[] = [];
  let offset = 16;

  while (offset + 8 <= anmfData.length) {
    const fourCC = anmfData.toString("ascii", offset, offset + 4);
    const size = anmfData.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(start + size, anmfData.length);
    if (fourCC === "ALPH" || fourCC === "VP8 " || fourCC === "VP8L") {
      subChunks.push({
        fourCC,
        data: Buffer.from(anmfData.subarray(start, end)),
      });
    }
    offset = start + size + (size % 2);
  }

  if (subChunks.length === 0) {
    return null;
  }

  if (subChunks.some((c) => c.fourCC === "ALPH")) {
    const vp8x = Buffer.alloc(10, 0);
    vp8x[0] = VP8X_ALPHA_FLAG;
    writeUInt24LE(vp8x, Math.max(0, frameWidth - 1), 4);
    writeUInt24LE(vp8x, Math.max(0, frameHeight - 1), 7);
    return assembleWebpChunks([{ fourCC: "VP8X", data: vp8x }, ...subChunks]);
  }

  return assembleWebpChunks(subChunks);
}

/**
 * Extracts all `ANMF` animation frames (standalone single-frame WebPs + canvas placement,
 * duration, blending & disposal flags) according to RFC 9649 WebP Container Specification.
 */
export function extractAnimatedWebpFrames(
  webp: Buffer,
  maxFrames: number = 180,
): ExtractedWebpAnimation {
  const chunks = parseWebpChunks(webp);
  const vp8x = chunks.find((c) => c.fourCC === "VP8X");

  let canvasWidth = vp8x && vp8x.data.length >= 10 ? readUInt24LE(vp8x.data, 4) + 1 : 0;
  let canvasHeight = vp8x && vp8x.data.length >= 10 ? readUInt24LE(vp8x.data, 7) + 1 : 0;

  const frames: ExtractedWebpAnimFrame[] = [];
  for (const chunk of chunks) {
    if (chunk.fourCC !== "ANMF" || chunk.data.length <= 24) continue;
    if (frames.length >= maxFrames) break;

    const x = readUInt24LE(chunk.data, 0) * 2;
    const y = readUInt24LE(chunk.data, 3) * 2;
    const width = readUInt24LE(chunk.data, 6) + 1;
    const height = readUInt24LE(chunk.data, 9) + 1;
    const rawDuration = readUInt24LE(chunk.data, 12);
    const durationMs = rawDuration <= 10 ? 80 : Math.min(5_000, rawDuration);
    const flags = chunk.data[15] ?? 0;
    const blend = (flags & 0x02) === 0;
    const disposeToBg = (flags & 0x01) !== 0;

    const standalone = wrapAnmfSubchunksToStandaloneWebp(chunk.data, width, height);
    if (!standalone) continue;

    canvasWidth = Math.max(canvasWidth, x + width);
    canvasHeight = Math.max(canvasHeight, y + height);

    frames.push({
      x,
      y,
      width,
      height,
      durationMs,
      blend,
      disposeToBg,
      webpBytes: standalone,
    });
  }

  return {
    canvasWidth: canvasWidth || 512,
    canvasHeight: canvasHeight || 512,
    frames,
  };
}

/**
 * Extracts the first ANMF frame payload as a standalone single-frame WebP
 * so standard `ffmpeg` builds without animated WebP demuxers can still render PNGs cleanly.
 */
export function extractFirstStaticWebpFrame(webp: Buffer): Buffer {
  const extracted = extractAnimatedWebpFrames(webp, 1);
  return extracted.frames[0]?.webpBytes ?? webp;
}

export function compositeRgbaFrameOntoCanvas(params: {
  readonly canvas: Buffer;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly frameRgba: Buffer;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly blend: boolean;
}): void {
  const { canvas, canvasWidth, canvasHeight, frameRgba, x, y, width, height, blend } = params;

  for (let fy = 0; fy < height; fy++) {
    const cy = y + fy;
    if (cy < 0 || cy >= canvasHeight) continue;

    for (let fx = 0; fx < width; fx++) {
      const cx = x + fx;
      if (cx < 0 || cx >= canvasWidth) continue;

      const sOff = (fy * width + fx) * 4;
      const dOff = (cy * canvasWidth + cx) * 4;

      const sr = frameRgba[sOff] ?? 0;
      const sg = frameRgba[sOff + 1] ?? 0;
      const sb = frameRgba[sOff + 2] ?? 0;
      const sa = frameRgba[sOff + 3] ?? 0;

      if (!blend || sa === 255) {
        canvas[dOff] = sr;
        canvas[dOff + 1] = sg;
        canvas[dOff + 2] = sb;
        canvas[dOff + 3] = sa;
      } else if (sa > 0) {
        const da = canvas[dOff + 3] ?? 0;
        if (da === 0) {
          canvas[dOff] = sr;
          canvas[dOff + 1] = sg;
          canvas[dOff + 2] = sb;
          canvas[dOff + 3] = sa;
        } else {
          const invSa = 255 - sa;
          const outA255 = sa * 255 + da * invSa;
          canvas[dOff] = Math.round((sr * sa * 255 + (canvas[dOff] ?? 0) * da * invSa) / outA255);
          canvas[dOff + 1] = Math.round(
            (sg * sa * 255 + (canvas[dOff + 1] ?? 0) * da * invSa) / outA255,
          );
          canvas[dOff + 2] = Math.round(
            (sb * sa * 255 + (canvas[dOff + 2] ?? 0) * da * invSa) / outA255,
          );
          canvas[dOff + 3] = Math.round(outA255 / 255);
        }
      }
    }
  }
}

export function disposeRgbaCanvasRect(
  canvas: Buffer,
  canvasWidth: number,
  canvasHeight: number,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  for (let fy = 0; fy < height; fy++) {
    const cy = y + fy;
    if (cy < 0 || cy >= canvasHeight) continue;
    for (let fx = 0; fx < width; fx++) {
      const cx = x + fx;
      if (cx < 0 || cx >= canvasWidth) continue;
      const dOff = (cy * canvasWidth + cx) * 4;
      canvas[dOff] = 0;
      canvas[dOff + 1] = 0;
      canvas[dOff + 2] = 0;
      canvas[dOff + 3] = 0;
    }
  }
}

export function flattenRgbaCanvasToRgb24(params: {
  readonly canvas: Buffer;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly outRgb: Buffer;
  readonly outWidth: number;
  readonly outHeight: number;
  readonly bgColor?: readonly [number, number, number];
}): void {
  const { canvas, canvasWidth, canvasHeight, outRgb, outWidth, outHeight } = params;
  const [bgR, bgG, bgB] = params.bgColor ?? [255, 255, 255];

  for (let y = 0; y < outHeight; y++) {
    for (let x = 0; x < outWidth; x++) {
      const oOff = (y * outWidth + x) * 3;
      if (x >= canvasWidth || y >= canvasHeight) {
        outRgb[oOff] = bgR;
        outRgb[oOff + 1] = bgG;
        outRgb[oOff + 2] = bgB;
        continue;
      }

      const cOff = (y * canvasWidth + x) * 4;
      const r = canvas[cOff] ?? 0;
      const g = canvas[cOff + 1] ?? 0;
      const b = canvas[cOff + 2] ?? 0;
      const a = canvas[cOff + 3] ?? 0;

      if (a === 255) {
        outRgb[oOff] = r;
        outRgb[oOff + 1] = g;
        outRgb[oOff + 2] = b;
      } else if (a === 0) {
        outRgb[oOff] = bgR;
        outRgb[oOff + 1] = bgG;
        outRgb[oOff + 2] = bgB;
      } else {
        const invA = 255 - a;
        outRgb[oOff] = Math.round((r * a + bgR * invA) / 255);
        outRgb[oOff + 1] = Math.round((g * a + bgG * invA) / 255);
        outRgb[oOff + 2] = Math.round((b * a + bgB * invA) / 255);
      }
    }
  }
}
