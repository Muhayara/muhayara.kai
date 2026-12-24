import { open, stat } from "node:fs/promises";
import { z } from "zod";
import { LocalMediaError } from "../media/local-media.js";
import { FileTooLargeError, hostnameMatches, readProviderJson, safeFetchFollowingRedirects, streamHttpDownload } from "./url-guard.js";

export type Backup = (route: "stickertele" | "terabox", url: string) => Promise<unknown>;
const mf = ["mediafire.com"];
const box = ["terabox.com", "terabox.app", "1024terabox.com", "teraboxlink.com", "teraboxapp.com",
  "teraboxshare.com", "teraboxurl.com", "terabox.fun", "teraboxcdn.com", "1024tera.com"];
const cdn = ["terabox.com", "terabox.app", "teraboxcdn.com", "teraboxcdn.net", "teraboxusercontent.com",
  "1024tera.com", "teraboxshare.com"];

export function publicUrl(raw: string, hosts: readonly string[]) {
  if (raw.length > 2048 || !hostnameMatches(raw, hosts)) throw new LocalMediaError("Tautan tidak valid. Gunakan domain resmi.");
  const url = new URL(raw);
  url.protocol = "https:";
  return url;
}

export async function jsonUrl(url: string, hosts: readonly string[]) {
  const { response } = await safeFetchFollowingRedirects(url, { timeoutMs: 12000, allowedRedirectDomains: hosts });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429) throw new LocalMediaError("Penyedia membatasi permintaan. Coba lagi nanti.");
    throw new LocalMediaError("Tautan tidak tersedia atau akses ditolak.");
  }
  return readProviderJson(response, 3 * 1024 * 1024);
}

type Source = { url: string; domains: string[]; name: string; bytes?: number; sha256?: string };

function mediaFireCdn(raw: string | undefined) {
  if (!raw || !raw.startsWith("https://") || !hostnameMatches(raw, mf) ||
      !/^download[\w-]*\.mediafire\.com$/i.test(new URL(raw).hostname))
    throw new LocalMediaError("MediaFire tidak memberikan tautan unduh publik. Cek login, kata sandi atau masa berlaku.");
  return raw;
}

export function mediaFireButton(html: string) {
  const tag = html.match(/<a\b[^>]{0,6000}\bid=["']downloadButton["'][^>]{0,6000}>/i)?.[0];
  const raw = tag?.match(/\shref=["']([^"']+)["']/i)?.[1]?.replaceAll("&amp;", "&");
  return mediaFireCdn(raw);
}

const mediaFireInfo = z.object({ response: z.object({
  result: z.literal("Success"),
  file_info: z.object({
    quickkey: z.string(), filename: z.string().min(1).max(1024),
    size: z.union([z.string().regex(/^\d+$/), z.number()]).pipe(z.coerce.number<string | number>().int().positive().safe()),
    privacy: z.literal("public"), password_protected: z.literal("no"), ready: z.literal("yes"),
    hash: z.string().regex(/^[a-f0-9]{64}$/i),
  }),
}) });
const prexzyFile = z.object({
  status: z.literal(true), type: z.literal("file"), file_key: z.string(),
  download_url: z.string().max(4096),
});

async function mediaFireBackup(key: string, maxBytes: number): Promise<Source> {
  // Verify public access and size first. Never forward a user's query string or session.
  const infoUrl = "https://www.mediafire.com/api/1.5/file/get_info.php?quick_key=" + key + "&response_format=json";
  const meta = mediaFireInfo.safeParse(await jsonUrl(infoUrl, mf).catch(() => null));
  if (!meta.success || meta.data.response.file_info.quickkey !== key)
    throw new LocalMediaError("Cloudflare meminta verifikasi. MediaFire belum mengonfirmasi file publik tanpa sandi.");
  const info = meta.data.response.file_info;
  if (info.size > maxBytes) {
    const mib = 1024 * 1024;
    throw new LocalMediaError(`Ukuran file MediaFire ${(info.size / mib).toFixed(1)} MiB melebihi batas bot ${maxBytes / mib} MiB. Gunakan tautan asli untuk mengunduh lewat browser.`);
  }
  const page = "https://www.mediafire.com/file/" + key + "/";
  const api = "https://prexzyapis.com/download/mediafire?url=" + encodeURIComponent(page);
  const result = prexzyFile.safeParse(await jsonUrl(api, ["prexzyapis.com"]).catch(() => null));
  if (!result.success || result.data.file_key !== key)
    throw new LocalMediaError("Cloudflare meminta verifikasi dan cadangan MediaFire belum berhasil. Coba lagi nanti.");
  const url = mediaFireCdn(result.data.download_url);
  if (!new URL(url).pathname.split("/").includes(key))
    throw new LocalMediaError("Tautan cadangan tidak cocok dengan file MediaFire.");
  return { url, domains: mf, name: info.filename, bytes: info.size, sha256: info.hash.toLowerCase() };
}

export async function mediaFire(raw: string, maxBytes: number): Promise<Source> {
  const link = publicUrl(raw, mf);
  const repair = link.pathname === "/download_repair.php";
  const key = repair ? link.searchParams.get("qkey") : link.pathname.match(/^\/(?:file|view)\/([a-z0-9]{8,32})(?:\/|$)/i)?.[1];
  if (!key || !/^[a-z0-9]{8,32}$/i.test(key))
    throw new LocalMediaError("Gunakan tautan satu file MediaFire, bukan folder.");
  link.search = "";
  link.hash = "";
  if (repair) {
    link.host = "www.mediafire.com";
    link.pathname = "/file/" + key + "/";
  }
  const { response } = await safeFetchFollowingRedirects(link.href, { allowedRedirectDomains: mf, timeoutMs: 15000 });
  if (response.status !== 429 && response.headers.get("cf-mitigated") === "challenge") {
    await response.body?.cancel().catch(() => {});
    return mediaFireBackup(key, maxBytes);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 429) throw new LocalMediaError("MediaFire membatasi permintaan. Coba lagi nanti.");
    if (response.status === 403) throw new LocalMediaError("MediaFire menolak akses. Periksa izin berbagi file.");
    throw new LocalMediaError(`Halaman MediaFire tidak tersedia (HTTP ${response.status}).`);
  }
  const reader = response.body.getReader();
  let html = "";
  const decoder = new TextDecoder();
  try {
    while (html.length < 1024 * 1024) {
      const { value, done } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); }
  const url = mediaFireButton(html);
  return { url, domains: mf, name: decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "") };
}

const listing = z.object({
  errno: z.literal(0), list: z.array(z.object({
    isdir: z.union([z.literal("0"), z.literal(0)]).transform(Number), server_filename: z.string().min(1),
    size: z.coerce.number().int().positive(), dlink: z.string().nullish(),
  })).length(1),
});
const fallback = z.object({ data: z.object({ response: z.array(z.object({
  download_url: z.string(), file_size_bytes: z.coerce.number().int().positive(),
})).length(1) }) });

export async function teraBox(raw: string, limit: number, backup?: Backup, prefix = "."): Promise<Source> {
  const link = publicUrl(raw, box);
  const id = link.pathname.match(/^\/s\/1([\w-]{6,64})\/?$/)?.[1] ??
    (link.pathname === "/sharing/link" ? link.searchParams.get("surl") : null);
  if (!id || !/^[\w-]{6,64}$/.test(id) ||
      [...link.searchParams.keys()].some(k => /^(pwd|password|passcode|sekey)$/i.test(k)))
    throw new LocalMediaError("Gunakan satu tautan berbagi TeraBox publik tanpa sandi.");
  const result = listing.safeParse(await jsonUrl("https://www.terabox.com/share/list?root=1&dlink=1&shorturl=" + id, box));
  if (!result.success)
    throw new LocalMediaError("Hanya satu file TeraBox publik. Folder, file terkunci atau kedaluwarsa tidak didukung.");
  const item = result.data.list[0]!;
  if (item.size > limit) throw new FileTooLargeError("TeraBox");
  const base = { bytes: item.size, name: item.server_filename };
  if (item.dlink?.startsWith("https://") && hostnameMatches(item.dlink, cdn))
    return { ...base, url: item.dlink, domains: cdn };
  if (!backup) throw new LocalMediaError(`TeraBox tidak menyediakan unduhan langsung. Gunakan ${prefix}terabox api <URL> jika setuju tautan publik diteruskan ke JereXD.`);
  const parsed = fallback.safeParse(await backup("terabox", "https://www.terabox.com/s/1" + id));
  const file = parsed.data?.data.response[0];
  const domains = [...cdn, "flowvideoplayer.com", "black-bush-2645.jizikogo.workers.dev"];
  if (!file || file.file_size_bytes !== item.size || !file.download_url.startsWith("https://") ||
      !hostnameMatches(file.download_url, domains)) throw new LocalMediaError("Tautan cadangan TeraBox belum bisa diverifikasi.");
  return { ...base, url: file.download_url, domains };
}

const mime: Record<string, string> = {
  pdf: "application/pdf", mp4: "video/mp4", mp3: "audio/mpeg", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", webp: "image/webp", txt: "text/plain", zip: "application/zip",
};

export async function sharedFile(source: Source, filePath: string, maxBytes: number) {
  const name = source.name.normalize("NFKC").replace(/[\p{C}\\/:*?"<>|]/gu, "_").trim().slice(-160);
  if (!name || /\.(exe|com|bat|cmd|msi|apk|jar|js|scr|ps1|sh|svg|html?|lnk|vbs|desktop|hta|php)(?:\.|$)/i.test(name))
    throw new LocalMediaError("Jenis file ini tidak didukung.");
  const ext = name.split(".").pop()!.toLowerCase();
  const ok = await streamHttpDownload({
    url: source.url, destPath: filePath, maxBytes, expectedSha256: source.sha256,
    allowPlainText: ext === "txt", allowedRedirectDomains: source.domains, signal: AbortSignal.timeout(90000),
  });
  if (!ok) throw new LocalMediaError("Berkas unduhan kosong.");
  const size = (await stat(filePath)).size;
  if (!size || (source.bytes !== undefined && source.bytes !== size)) throw new LocalMediaError("File kosong atau tidak lengkap.");
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(1024);
    await handle.read(header);
    if ((ext === "pdf" && header.toString("ascii", 0, 5) !== "%PDF-") ||
        (ext === "mp4" && header.toString("ascii", 4, 8) !== "ftyp") ||
        (ext === "zip" && header.toString("ascii", 0, 2) !== "PK"))
      throw new LocalMediaError("Isi file tidak cocok dengan format unduhan.");
    if (/^\s*(?:<|\{\s*"|\[\s*\{|MZ|#!|\x7fELF)/i.test(header.toString("utf8")))
      throw new LocalMediaError("Respons bukan file unduhan yang didukung.");
  } finally { await handle.close(); }
  const mimetype = Object.hasOwn(mime, ext) ? mime[ext]! : "application/octet-stream";
  return { kind: "document" as const, fileName: name, filePath, mimetype };
}
