import { writeFile } from "node:fs/promises";
import sharp from "sharp";
import { z } from "zod";
import { injectWebpExif, isAnimatedWebp, type StickerExifMetadata } from "./webp-exif.js";
import { LocalMediaError } from "./local-media.js";

const canvas = { width: 512, height: 512, channels: 3, background: "white" } as const;
const schema = z.string().max(600).transform(s => s.replace(/[\p{Cc}\s]+/gu, " ").trim())
  .refine(s => /[^\p{C}\s]/u.test(s) && [...s].length <= 200);

async function renderFrame(phrase: string, size: number) {
  const text = phrase.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const ink = await sharp({ text: {
    text, width: 448, font: `sans ${size}`, wrap: "word-char", align: "center", rgba: true,
  } }).resize({ width: 448, height: 448, fit: "inside", withoutEnlargement: true })
    .grayscale().png().toBuffer();
  return sharp({ create: canvas }).composite([{ input: ink, gravity: "centre" }]).png().toBuffer();
}

export async function makeBrat(raw: string, animated: boolean, path: string, meta: StickerExifMetadata) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new LocalMediaError("Gunakan 1–200 karakter yang terlihat.");
  const words = parsed.data.split(" ");
  if (animated && words.length > 24) throw new LocalMediaError("Brat animasi dibatasi 24 kata.");
  const size = Math.min(152, Math.max(30, Math.round(440 / Math.sqrt([...parsed.data].length))));
  const frames: Buffer[] = [];
  if (animated) {
    // Always animate even a single word. Render sequentially to bound peak memory.
    if (words.length === 1) frames.push(await renderFrame(parsed.data, Math.floor(size * 0.72)));
    for (let i = 1; i < words.length; i++) frames.push(await renderFrame(words.slice(0, i).join(" "), size));
  }
  frames.push(await renderFrame(parsed.data, size));
  const delay = frames.map((_, i) => i === frames.length - 1 ? 1050 : 260);
  const webp = animated
    ? await sharp(frames, { join: { animated: true } }).webp({ loop: 0, delay, lossless: true }).toBuffer()
    : await sharp(frames[0]!).webp({ lossless: true }).toBuffer();
  const sticker = injectWebpExif(webp, meta);
  if (sticker.length > (animated ? 500_000 : 95 * 1024) || (animated && !isAnimatedWebp(sticker))) {
    throw new LocalMediaError("Teks terlalu rumit untuk stiker. Coba teks yang lebih singkat.");
  }
  await writeFile(path, sticker, { flag: "wx", mode: 0o600 });
}
