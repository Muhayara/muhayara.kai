import { open } from "node:fs/promises";
import sharp from "sharp";
import { z } from "zod";
import { LocalMediaError } from "../media/local-media.js";
import { injectWebpExif, isAnimatedWebp, type StickerExifMetadata } from "../media/webp-exif.js";
import { hostnameMatches, safeFetchFollowingRedirects, streamHttpDownload } from "./url-guard.js";
import { jsonUrl, publicUrl, type Backup } from "./shared-files.js";

const tt = ["tiktok.com"];
const images = ["ibyteimg.com", "tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com"];
const telegram = ["api.telegram.org"];
const relay = ["worker.z.tools"];
export type StickerSource = { url: string; domains: string[] } | { fileId: string };
export type Pack = { items: StickerSource[]; skipped: number; origin: string };

const variants = z.record(z.string(), z.object({ url_list: z.array(z.string()) }).nullish());
const comment = z.object({
  cmt_sticker_struct: z.object({
    id: z.string().optional(), animated_url: variants.nullish(), static_url: variants.nullish(),
  }).nullish(),
});
const page = z.object({ comments: z.array(z.unknown()).max(100).nullish(),
  cursor: z.coerce.number().int().positive().optional().catch(undefined), has_more: z.coerce.number().optional() });

export function ttItems(data: unknown, found: Map<string, StickerSource>) {
  const result = page.parse(data);
  for (const raw of result.comments ?? []) {
    const sticker = comment.safeParse(raw).data?.cmt_sticker_struct;
    if (!sticker) continue;
    for (const set of [sticker.animated_url, sticker.static_url]) {
      if (!set) continue;
      const url = ["high_resolution_url", "mid_resolution_url", "low_resolution_url"]
        .flatMap(key => set[key]?.url_list ?? []).find(u => u.startsWith("https://") && hostnameMatches(u, images));
      if (url) {
        found.set(sticker.id || new URL(url).pathname, { url, domains: images });
        break;
      }
    }
  }
  return result.has_more ? result.cursor : undefined;
}

export async function tikTokPack(raw: string): Promise<Pack> {
  let link = publicUrl(raw, tt);
  if (["vm.tiktok.com", "vt.tiktok.com"].includes(link.hostname) || link.pathname.startsWith("/t/")) {
    const { response, finalUrl } = await safeFetchFollowingRedirects(link.href, {
      allowedRedirectDomains: tt, timeoutMs: 9000,
    });
    await response.body?.cancel();
    link = new URL(finalUrl);
  }
  const id = link.pathname.match(/^\/(?:@[^/]+\/)?(?:video|photo)\/(\d{15,22})\/?$/)?.[1];
  if (!id) throw new LocalMediaError("Salin tautan video TikTok melalui Bagikan → Salin tautan.");
  const found = new Map<string, StickerSource>();
  let cursor = 0;
  for (let i = 0; i < 3; i++) {
    const url = `https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=${id}&count=50&cursor=${cursor}`;
    try {
      const next = ttItems(await jsonUrl(url, tt), found);
      if (!next || next <= cursor || found.size >= 20) break;
      cursor = next;
    } catch (err) {
      if (!found.size) throw err;
      break;
    }
  }
  if (!found.size) throw new LocalMediaError("Tidak ditemukan stiker di komentar publik yang terbaca (maksimal 3 halaman).");
  return { items: [...found.values()], skipped: 0, origin: "Komentar TikTok" };
}

const entry = z.object({ file_id: z.string().optional(), url: z.string().optional(),
  is_animated: z.boolean().optional(), is_video: z.boolean().optional() });
const stickerSet = z.object({ stickers: z.array(entry).min(1).max(200) });
const official = "https://api.telegram.org/";
function botApi(token: string) {
  if (!/^\d{5,18}:[\w-]{20,100}$/.test(token))
    throw new LocalMediaError("Token pembaca paket Telegram belum tersedia. Gunakan opsi api untuk JereXD.");
  return "bot" + token + "/";
}

export async function telegramPack(raw: string, token: string, backup?: Backup): Promise<Pack> {
  const url = publicUrl(raw, ["t.me", "telegram.me"]);
  const name = url.pathname.match(/^\/addstickers\/([\w]{1,64})\/?$/i)?.[1];
  if (!name) throw new LocalMediaError("Gunakan tautan paket https://t.me/addstickers/NamaPaket");
  const data = backup
    ? z.object({ data: stickerSet }).parse(await backup("stickertele", "https://t.me/addstickers/" + name)).data
    : z.object({ ok: z.literal(true), result: stickerSet }).parse(
        await jsonUrl(official + botApi(token) + "getStickerSet?name=" + name, telegram)).result;
  const items: StickerSource[] = [];
  for (const sticker of data.stickers) {
    if (sticker.is_animated) continue; // Telegram TGS vector animations require a separate renderer.
    if (!backup && sticker.file_id) items.push({ fileId: sticker.file_id });
    if (backup && sticker.url?.startsWith("https://") && hostnameMatches(sticker.url, relay))
      items.push({ url: sticker.url, domains: relay });
  }
  if (!items.length) throw new LocalMediaError("Paket tidak berisi WebP atau WebM yang didukung. TGS belum tersedia.");
  return { items, skipped: data.stickers.length - items.length, origin: backup ? "Telegram via JereXD" : "Telegram" };
}

export async function fetchSticker(item: StickerSource, token: string, destPath: string) {
  let source;
  if ("fileId" in item) {
    const base = botApi(token);
    const result = await jsonUrl(official + base + "getFile?file_id=" + encodeURIComponent(item.fileId), telegram);
    const { result: { file_path } } = z.object({ ok: z.literal(true),
      result: z.object({ file_path: z.string().regex(/^stickers\/[\w-]+\.(?:webp|webm)$/i) }) }).parse(result);
    source = { url: official + "file/" + base + file_path, domains: telegram };
  } else source = item;
  if (!await streamHttpDownload({ url: source.url, destPath, maxBytes: 5 * 1024 * 1024,
    allowedRedirectDomains: source.domains, timeoutMs: 18000 })) throw new LocalMediaError("File stiker kosong.");
}

export async function stickerType(path: string) {
  const input = await open(path, "r");
  const head = Buffer.alloc(12);
  try { await input.read(head); } finally { await input.close(); }
  if (head.readUInt32BE() === 0x1a45dfa3) return "webm";
  if (head.toString("ascii", 8) === "WEBP" || head.toString("ascii", 0, 3) === "GIF" ||
      head.readUInt32BE() === 0x89504e47 || head.readUIntBE(0, 3) === 0xffd8ff) return "image";
  throw new LocalMediaError("Format stiker tidak didukung atau unduhan rusak.");
}

export async function renderSticker(input: string, meta: StickerExifMetadata) {
  const image = sharp(input, { animated: true, limitInputPixels: 20_000_000, failOn: "error" });
  const info = await image.metadata();
  if ((info.pages ?? 1) > 180 || !["webp", "gif", "png", "jpeg"].includes(info.format))
    throw new LocalMediaError("Stiker terlalu kompleks.");
  const resized = image.resize(512, 512, { fit: "contain", background: "#00000000" });
  for (const quality of [82, 58, 36]) {
    const webp = injectWebpExif(await resized.clone().webp({ quality, loop: 0 }).toBuffer(), meta);
    const animated = isAnimatedWebp(webp);
    if (webp.length < (animated ? 500000 : 100000)) return { webp, animated };
  }
  throw new LocalMediaError("Ukuran stiker melebihi batas WhatsApp.");
}
