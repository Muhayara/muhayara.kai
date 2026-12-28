import { ranked, mediaFireAttempt, mediaFireHealth } from "./provider-metrics.js";
import type { Checkpoint } from "./mediafire-tickets.js";
import { CommandJobs } from "../command-jobs.js";
import { currentTrace, measure } from "../health/command-perf.js";
import { failureCode } from "../health/command-trace.js";
import { createHash } from "node:crypto";
import { open, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { z } from "zod";
import { requireAccess } from "../group-access.js";
import { LocalMediaError } from "../media/local-media.js";
import { type DownloadRange, FileTooLargeError, InvalidRangeError, hostnameMatches, readProviderJson, safeFetchFollowingRedirects, streamHttpDownload } from "./url-guard.js";

export type Backup = (route: "stickertele" | "terabox", url: string) => Promise<unknown>;
type MediaFireBackup = (route: "mediafire", url: string) => Promise<unknown>;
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
type MediaFireSource = Source & { key: string };

const MiB = 1024 * 1024;
const maxParts = 32;
const mediaFirePartBytes = (limit: number) => Math.min(limit, 128 * MiB);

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
const cdnLink = z.string().min(1).max(4096);
const davidFile = z.object({ downloadLink: cdnLink, error: z.never().optional() });
const btchFile = z.object({ status: z.literal(true), url: cdnLink });
const jereFile = z.object({
  statusCode: z.literal(200), status: z.literal(true),
  data: z.object({ link: cdnLink }),
});

async function verifiedInfo(key: string, partBytes: number) {
  // Verify public access and size first. Never forward a user's query string or session.
  const infoUrl = "https://www.mediafire.com/api/1.5/file/get_info.php?quick_key=" + key + "&response_format=json";
  const meta = mediaFireInfo.safeParse(await jsonUrl(infoUrl, mf).catch(() => null));
  if (!meta.success || meta.data.response.file_info.quickkey !== key)
    throw new LocalMediaError("MediaFire belum mengonfirmasi ukuran dan integritas file publik tanpa sandi.");
  const info = meta.data.response.file_info;
  if (info.size > maxParts * partBytes) {
    throw new LocalMediaError(`Ukuran file MediaFire ${(info.size / MiB).toFixed(1)} MiB melebihi batas ${maxParts} bagian × ${partBytes / MiB} MiB.`);
  }
  return { key, name: info.filename, bytes: info.size, sha256: info.hash.toLowerCase() };
}

async function resolvePublicLink(provider: string, endpoint: string, page: string, schema: z.ZodType) {
  const health = mediaFireHealth();
  if (health?.remaining(provider)) return null;
  const started = performance.now();
  let code = "unknown";
  requireAccess();
  const api = new URL(endpoint);
  api.searchParams.set("url", page);
  try {
    const { response } = await safeFetchFollowingRedirects(api.href, {
      allowedRedirectDomains: [api.hostname], maxRedirects: 0, timeoutMs: 5000,
    });
    health?.checkResponse(provider, response);
    if (!response.ok) {
      code = "http_" + response.status;
      await response.body?.cancel();
      return null;
    }
    const payload = await readProviderJson(response, 128 * 1024);
    code = schema.safeParse(payload).success ? "ok" : "empty";
    return payload;
  } catch (error) {
    requireAccess();
    code = failureCode(error);
    if (code === "timeout") health?.pause(provider);
    return null;
  } finally {
    mediaFireAttempt(provider, performance.now() - started, code);
  }
}

async function resolveMediaFireCdn(key: string, backup?: MediaFireBackup) {
  const page = "https://www.mediafire.com/file/" + key + "/";
  for (const route of ranked(["mf-prexzy", "mf-david", "mf-btch"], id => id)) {
    if (route === "mf-prexzy") {
      const first = prexzyFile.safeParse(await resolvePublicLink(route, "https://prexzyapis.com/download/mediafire", page, prexzyFile));
      if (first.success) {
        if (first.data.file_key !== key) throw new LocalMediaError("ID cadangan tidak cocok dengan file MediaFire.");
        return mediaFireCdn(first.data.download_url);
      }
    } else if (route === "mf-david") {
      const david = davidFile.safeParse(await resolvePublicLink(route, "https://apis.davidcyriltech.my.id/mediafire", page, davidFile));
      if (david.success) return mediaFireCdn(david.data.downloadLink);
    } else {
      const next = btchFile.safeParse(await resolvePublicLink(route, "https://backend1.tioo.eu.org/api/downloader/mediafire", page, btchFile));
      if (next.success) return mediaFireCdn(next.data.url);
    }
  }
  if (!backup) return;
  requireAccess();
  const started = performance.now();
  let code = "empty";
  const last = jereFile.safeParse(await backup("mediafire", page).catch(error => {
    code = failureCode(error);
    return null;
  }));
  if (code !== "config") mediaFireAttempt("mf-jere", performance.now() - started, last.success ? "ok" : code);
  requireAccess();
  if (last.success) return mediaFireCdn(last.data.data.link);
}

async function mediaFireBackup(key: string, partBytes: number, backup?: MediaFireBackup, checked?: Awaited<ReturnType<typeof verifiedInfo>>): Promise<MediaFireSource> {
  const info = checked ?? await measure("metadata", () => verifiedInfo(key, partBytes));
  safeFileName(info);
  const url = await resolveMediaFireCdn(key, backup);
  if (!url)
    throw new LocalMediaError(`File MediaFire ditemukan (${(info.bytes / MiB).toFixed(1)} MiB). Cloudflare meminta verifikasi dan belum ada tautan unduh dari cadangan. Coba lagi nanti.`);
  if (!new URL(url).pathname.split("/").includes(key))
    throw new LocalMediaError("Tautan cadangan tidak cocok dengan file MediaFire.");
  return { url, domains: mf, ...info };
}

async function mediaFire(raw: string, partBytes: number, backup?: MediaFireBackup, checked?: Awaited<ReturnType<typeof verifiedInfo>>): Promise<MediaFireSource> {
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
  const started = performance.now();
  const { response } = await safeFetchFollowingRedirects(link.href, { allowedRedirectDomains: mf, timeoutMs: 15000 });
  if (response.status !== 429 && response.headers.get("cf-mitigated") === "challenge") {
    await response.body?.cancel().catch(() => {});
    currentTrace()?.attempt("MediaFire", performance.now() - started, "verification", false);
    return mediaFireBackup(key, partBytes, backup, checked);
  }
  if (!response.ok || !response.body) {
    currentTrace()?.attempt("MediaFire", performance.now() - started, "http_" + response.status, false);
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
  return { key, url, domains: mf, name: decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "") };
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

function safeFileName(source: Pick<Source, "name">) {
  const name = source.name.normalize("NFKC").replace(/[\p{C}\\/:*?"<>|]/gu, "_").trim().slice(-160);
  if (!name || /\.(exe|com|bat|cmd|msi|apk|jar|js|scr|ps1|sh|svg|html?|lnk|vbs|desktop|hta|php)(?:\.|$)/i.test(name))
    throw new LocalMediaError("Jenis file ini tidak didukung.");
  return name;
}

export async function sharedFile(source: Source, filePath: string, maxBytes: number, range?: DownloadRange) {
  const name = safeFileName(source);
  const ext = name.split(".").pop()!.toLowerCase();
  const ok = await streamHttpDownload({
    url: source.url, destPath: filePath, maxBytes, range, expectedSha256: range ? undefined : source.sha256,
    allowPlainText: ext === "txt", allowedRedirectDomains: source.domains, signal: AbortSignal.timeout(90000),
  });
  if (!ok) throw new LocalMediaError("Berkas unduhan kosong.");
  const size = (await stat(filePath)).size;
  if (!size || (!range && source.bytes !== undefined && source.bytes !== size)) throw new LocalMediaError("File kosong atau tidak lengkap.");
  // A continuation has no file signature. Only validate magic bytes at offset zero.
  if (!range?.start) await checkHeader(filePath, ext);
  const mimetype = Object.hasOwn(mime, ext) ? mime[ext]! : "application/octet-stream";
  return { kind: "document" as const, fileName: name, filePath, mimetype };
}

async function checkHeader(filePath: string, ext: string) {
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
}

// Keep the ordinary single-file path cheap. A large direct response is cancelled
// by the byte guard before querying metadata and starting bounded range requests.
export async function prepareMediaFire(raw: string, filePath: string, maxBytes: number, backup?: MediaFireBackup,
  sharing?: { requested(): boolean; verified: boolean }) {
  const partBytes = mediaFirePartBytes(maxBytes);
  let source = await mediaFire(raw, partBytes, backup);
  const url = new URL(source.url);
  if (sharing && !url.search && !url.hash && url.pathname.split("/").includes(source.key)) {
    if (!source.sha256 && sharing.requested()) {
      // Never reuse bytes across requests unless the official public manifest is available.
      const info = await verifiedInfo(source.key, partBytes).catch(() => undefined);
      requireAccess();
      if (info) source = { ...source, ...info };
    }
    sharing.verified = !!source.sha256;
  }
  CommandJobs.progress("unduh");
  if (!source.bytes || source.bytes <= partBytes) {
    try {
      return await sharedFile(source, filePath, partBytes);
    } catch (err) {
      if (!(err instanceof FileTooLargeError) || source.bytes ||
          !new URL(source.url).pathname.split("/").includes(source.key)) throw err;
    }
  }
  const info = source.bytes && source.sha256
    ? { ...source, bytes: source.bytes, sha256: source.sha256 }
    : { ...source, ...await verifiedInfo(source.key, partBytes) };
  if (info.bytes <= partBytes || !new URL(info.url).pathname.split("/").includes(info.key))
    throw new LocalMediaError("Ukuran atau ID file MediaFire tidak cocok.");
  safeFileName(info);
  return { kind: "parts" as const, info, partBytes, total: Math.ceil(info.bytes / partBytes), digest: createHash("sha256") };
}

export type MediaFireParts = Extract<Awaited<ReturnType<typeof prepareMediaFire>>, { kind: "parts" }>;

export class UnsafeResumeError extends LocalMediaError {}

export async function resumeMediaFire(checkpoint: Checkpoint, max: number, backup?: MediaFireBackup): Promise<MediaFireParts> {
  const { key, partBytes, confirmed } = checkpoint;
  const checked = await measure("metadata", () => verifiedInfo(key, partBytes));
  if (checked.bytes !== checkpoint.bytes || checked.sha256 !== checkpoint.sha256 ||
      checked.name !== checkpoint.name || partBytes !== mediaFirePartBytes(max)) {
    throw new UnsafeResumeError("File atau batas bagian berubah. Jangan gabungkan bagian lama. Mulai lagi dari tautan asli.");
  }
  requireAccess();
  const fresh = await mediaFire("https://www.mediafire.com/file/" + key + "/", partBytes, backup, checked);
  if (!new URL(fresh.url).pathname.split("/").includes(key))
    throw new UnsafeResumeError("ID unduhan baru tidak cocok. Transfer dihentikan.");
  const total = Math.ceil(checked.bytes / partBytes);
  if (confirmed < 1 || confirmed >= total) throw new UnsafeResumeError("Posisi lanjutan tidak valid.");
  return { kind: "parts", info: { ...fresh, ...checked }, partBytes, total, digest: checkpoint.digest.copy() };
}

export async function mediaFirePart(plan: MediaFireParts, index: number, filePath: string) {
  const { info, partBytes, total, digest } = plan;
  const start = index * partBytes;
  const end = Math.min(start + partBytes, info.bytes) - 1;
  // Baileys writes a second, encrypted copy in the OS temp directory.
  // Leave headroom for other jobs, even if the two locations share a device.
  const dir = dirname(filePath);
  const temp = tmpdir();
  const [a, b, disk, scratch] = await Promise.all([stat(dir), stat(temp), statfs(dir), statfs(temp)]);
  const bytes = end - start + 1;
  const reserve = bytes + 64 * MiB;
  if (disk.bavail * disk.bsize < reserve + (a.dev === b.dev ? bytes : 0) ||
      scratch.bavail * scratch.bsize < reserve)
    throw new LocalMediaError("Ruang sementara tidak cukup untuk memproses bagian berikutnya.");
  const range = { start, end, total: info.bytes, digest };
  const document = await sharedFile(info, filePath, bytes, range).catch(err => {
    if (err instanceof InvalidRangeError)
      throw new UnsafeResumeError("Server tidak memberikan rentang byte yang diminta. Unduhan dihentikan.");
    throw err;
  });
  if (index === total - 1 && digest.digest("hex") !== info.sha256)
    throw new UnsafeResumeError("SHA-256 file tidak cocok. Hapus bagian yang sudah diterima.");
  return {
    ...document, mimetype: "application/octet-stream",
    fileName: document.fileName + "." + String(index + 1).padStart(3, "0"),
    caption: `Bagian ${index + 1}/${total}` + (index === total - 1
      ? "\nSimpan semua bagian dalam satu folder. Di 7-Zip File Manager, pilih file .001 lalu File → Combine files (Gabungkan berkas)."
      : ""),
  };
}
