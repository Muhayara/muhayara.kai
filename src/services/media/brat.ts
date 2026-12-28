import { writeFile } from "node:fs/promises";
import sharp from "sharp";
import { z } from "zod";
import { assembleWebpChunks, injectWebpExif, isAnimatedWebp, type StickerExifMetadata } from "./webp-exif.js";
import { LocalMediaError } from "./local-media.js";

const canvas = { width: 512, height: 512, channels: 3, background: "white" } as const;
const schema = z.string().max(600).transform(s => s.replace(/[\p{Cc}\s]+/gu, " ").trim())
  .refine(s => /[^\p{C}\s]/u.test(s) && [...s].length <= 200);

const minSize = 32;
const maxSize = 152;
const margin = 32;
const area = canvas.width - 2 * margin;

function lettering(phrase: string, size: number) {
  const escaped = phrase.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  // Preserve explicit breaks and keep normal words together.
  const text = escaped.split(" ").map(word =>
    `<span allow_breaks="false" insert_hyphens="false">${word}</span>`
  ).join(" ");
  return sharp({ text: {
    text, width: area, font: `sans ${size}`, wrap: "word", align: "left", rgba: true,
  } });
}

async function fitSize(phrase: string) {
  // Pango reports an over-wide unbreakable word instead of splitting it.
  let low = minSize, high = maxSize;
  while (low <= high) {
    const size = Math.floor((low + high) / 2);
    const { width, height } = await lettering(phrase, size).metadata();
    if (width <= area && height <= area) low = size + 1;
    else high = size - 1;
  }
  return high;
}

const graphemes = new Intl.Segmenter("id", { granularity: "grapheme" });

async function fitLayout(words: string[]) {
  const size = await fitSize(words.join(" "));
  if (size >= minSize) return { words, size };

  // Balance long words across lines without splitting emoji or combining marks.
  // Keep each word as one animation step even when it spans multiple lines.
  const wrapped: string[] = [];
  for (const word of words) {
    if (!/[^\p{C}]/u.test(word)) { wrapped.push(word); continue; }
    const { width } = await lettering(word, minSize).metadata();
    if (width <= area) { wrapped.push(word); continue; }
    const chars = Array.from(graphemes.segment(word), part => part.segment);
    const count = Math.min(chars.length, Math.ceil(width / area));
    const lines = [];
    for (let i = 0; i < count; i++) {
      const start = Math.round(i * chars.length / count);
      const end = Math.round((i + 1) * chars.length / count);
      lines.push(chars.slice(start, end).join(""));
    }
    wrapped.push(lines.join("\n"));
  }
  return { words: wrapped, size: Math.max(minSize, await fitSize(wrapped.join(" "))) };
}

async function renderFrame(phrase: string, size: number, anchor?: number, limit = area) {
  const { data, info } = await lettering(phrase, size)
    // Extremely dense text can still exceed the canvas vertically after wrapping.
    .resize({ width: limit, height: limit, fit: "inside", withoutEnlargement: true })
    .grayscale().png().toBuffer({ resolveWithObject: true });
  const top = Math.min(anchor ?? Math.floor((canvas.height - info.height) / 2), canvas.height - margin - info.height);
  const webp = await sharp({ create: canvas }).composite([{ input: data, left: margin, top }])
    .removeAlpha().webp({ lossless: true }).toBuffer();
  return { webp, top };
}

// Use complete opaque frames. Animated encoders can emit transparent deltas
// that leave outlines of earlier words in some sticker players.
function animate(frames: Buffer[]) {
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x02; // Animation
  vp8x.writeUIntLE(canvas.width - 1, 4, 3);
  vp8x.writeUIntLE(canvas.height - 1, 7, 3);
  const anim = Buffer.alloc(6); // Loop forever
  anim.fill(0xff, 0, 4); // Opaque white
  return assembleWebpChunks([
    { fourCC: "VP8X", data: vp8x },
    { fourCC: "ANIM", data: anim },
    ...frames.map((frame, i) => {
      // Sharp emits a single VP8L chunk for these metadata-free lossless images.
      if (frame.toString("ascii", 12, 16) !== "VP8L") throw new Error("Expected lossless Brat frame");
      const header = Buffer.alloc(16);
      vp8x.copy(header, 6, 4, 10);
      header.writeUIntLE(i === frames.length - 1 ? 1050 : 260, 12, 3);
      header[15] = 0x02; // Replace the canvas without blending
      return { fourCC: "ANMF", data: Buffer.concat([header, frame.subarray(12)]) };
    }),
  ]);
}

export async function makeBrat(raw: string, animated: boolean, path: string, meta: StickerExifMetadata) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new LocalMediaError("Gunakan 1–200 karakter yang terlihat.");
  const input = parsed.data.split(" ");
  if (animated && input.length > 24) throw new LocalMediaError("Brat animasi dibatasi 24 kata.");
  // Lay out the complete phrase first so adding a word cannot recenter earlier lines.
  const { words, size } = await fitLayout(input);
  const phrase = words.join(" ");
  const last = await renderFrame(phrase, size);
  let webp: Buffer = last.webp;
  if (animated) {
    const frames: Buffer[] = [];
    // Always animate even a single word. Render sequentially to bound peak memory.
    if (words.length === 1) {
      const intro = Math.max(minSize, Math.floor(size * 0.72));
      // At the minimum size, animate the position instead of shrinking the text.
      const top = intro === size ? Math.max(margin, last.top - 12) : undefined;
      // If the text already fills the canvas, leave room for the intro to move.
      const limit = top === last.top ? area - 24 : area;
      frames.push((await renderFrame(phrase, intro, top, limit)).webp);
    }
    for (let i = 1; i < words.length; i++) {
      frames.push((await renderFrame(words.slice(0, i).join(" "), size, last.top)).webp);
    }
    frames.push(last.webp);
    webp = animate(frames);
  }
  const sticker = injectWebpExif(webp, meta);
  if (sticker.length > (animated ? 500_000 : 95 * 1024) || (animated && !isAnimatedWebp(sticker))) {
    throw new LocalMediaError("Teks terlalu rumit untuk stiker. Coba teks yang lebih singkat.");
  }
  await writeFile(path, sticker, { flag: "wx", mode: 0o600 });
}
