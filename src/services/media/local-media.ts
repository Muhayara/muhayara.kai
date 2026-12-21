import { open } from "node:fs/promises";
import sharp from "sharp";

// Only these curated errors are safe to return to WhatsApp.
export class LocalMediaError extends Error {}

export async function readPhoto(path: string) {
  const unsupported = new LocalMediaError("Gunakan foto JPG, PNG atau WebP statis hingga 24 megapiksel.");
  // Reject other loaders (especially SVG) before parsing user-supplied image data.
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header);
    const jpeg = header.readUIntBE(0, 3) === 0xffd8ff;
    const png = header.toString("hex", 0, 8) === "89504e470d0a1a0a";
    const webp = header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8) === "WEBP";
    if (bytesRead !== 12 || !(jpeg || png || webp)) throw unsupported;
  } finally {
    await file.close();
  }
  const photo = sharp(path, { limitInputPixels: 24_000_000, failOn: "error" });
  const info = await photo.metadata().catch(() => { throw unsupported; });
  if (!["jpeg", "png", "webp"].includes(info.format) || (info.pages ?? 1) > 1) throw unsupported;
  return { photo: photo.autoOrient(), info };
}
