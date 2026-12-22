import { requireAccess, withGroupSignal } from "../group-access.js";
import { rateLimited, reserveRequest } from "../health/quota.js";
import { openAsBlob } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  assertSafePublicUrl, FileTooLargeError, hostnameMatches, readProviderJson, streamHttpDownload,
} from "../downloader/url-guard.js";
import { LocalMediaError } from "./local-media.js";

const jobs = "https://api.cloudconvert.com/v2/jobs";
const waitJobs = "https://sync.api.cloudconvert.com/v2/jobs";
const jobId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const job = z.object({ data: z.object({
  id: jobId,
  status: z.enum(["waiting", "processing", "finished", "error"]),
  tasks: z.array(z.object({ operation: z.string(), result: z.unknown() })).max(10),
}) });
const upload = z.object({ form: z.object({
  url: z.url(), parameters: z.record(z.string(), z.union([z.string(), z.number()])),
}) });
const exported = z.object({ files: z.array(z.object({
  url: z.url(), size: z.number().int().nonnegative().optional(),
})).length(1) });

export type Conversion = {
  input_format: string;
  output_format: "mp4" | "png" | "jpg";
} & (
  { engine: "imagemagick"; strip: true; quality: number } |
  { engine: "ffmpeg"; video_codec: "x264"; audio_codec: "aac"; audio_bitrate: number;
    crf: number; preset: "medium"; fps?: number }
);

function storageHost(url: string) {
  const parsed = new URL(url);
  // The Live API also signs regional URLs for its own S3 bucket.
  const bucket = /^cloudconvert-files\.s3[.-][a-z0-9-]+\.amazonaws\.com$/.test(parsed.hostname);
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password ||
      !(bucket || hostnameMatches(url, ["cloudconvert.com"])))
    throw new LocalMediaError("Alamat penyimpanan CloudConvert tidak valid.");
  return parsed.hostname;
}

async function checkResponse(response: Response) {
  if (response.ok) return;
  await response.body?.cancel().catch(() => {});
  if (response.status === 402) throw new LocalMediaError("Kredit CloudConvert habis. Hubungi Owner.");
  if (response.status === 429) rateLimited("cloudconvert", response.headers.get("retry-after"));
  if (response.status === 429) throw new LocalMediaError("Batas permintaan CloudConvert tercapai. Coba lagi nanti.");
  if ([401, 403].includes(response.status)) throw new LocalMediaError("Akses CloudConvert ditolak. Owner perlu memeriksa kunci dan izin API.");
  if (response.status === 422) throw new LocalMediaError("Format atau opsi kompresi ditolak CloudConvert.");
  throw new LocalMediaError(`CloudConvert gagal (HTTP ${response.status}).`);
}

async function transfer(key: string, input: string, output: string, options: Conversion, bytes: number) {
  const signal = withGroupSignal(AbortSignal.timeout(330_000));
  const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
  // Create exactly one job. Neither the job nor the file upload is replayed on errors.
  await assertSafePublicUrl(jobs);
  reserveRequest("cloudconvert");
  const created = await fetch(jobs, {
    method: "POST", headers, signal, redirect: "error",
    body: JSON.stringify({ tasks: {
      source: { operation: "import/upload" },
      compress: { operation: "convert", input: "source", ...options, timeout: 300 },
      result: { operation: "export/url", input: "compress" },
    } }),
  });
  await checkResponse(created);
  const raw = await readProviderJson(created, 128 * 1024);
  const { data: { id } } = z.object({ data: z.object({ id: jobId }) }).parse(raw);
  try {
    const { tasks } = job.parse(raw).data;
    const { form } = upload.parse(tasks.find(t => t.operation === "import/upload")?.result);
    storageHost(form.url);
    await assertSafePublicUrl(form.url);
    const body = new FormData();
    for (const [name, value] of Object.entries(form.parameters)) body.set(name, String(value));
    // CloudConvert requires file last. Never share the API key with signed storage endpoints.
    body.append("file", await openAsBlob(input), "input." + options.input_format);
    requireAccess();
    const sent = await fetch(form.url, { method: "POST", body, redirect: "error", signal });
    await checkResponse(sent);
    await sent.body?.cancel();

    const wait = waitJobs + "/" + id;
    await assertSafePublicUrl(wait);
    for (;;) {
      const response = await fetch(wait, { method: "GET", headers, redirect: "error", signal });
      if (response.status === 504) {
        await response.body?.cancel();
        await sleep(1500, undefined, { signal });
        continue;
      }
      await checkResponse(response);
      const done = job.parse(await readProviderJson(response, 128 * 1024)).data;
      if (done.id !== id || done.status === "error")
        throw new LocalMediaError("CloudConvert gagal mengompresi media. Periksa format dan durasi file.");
      if (done.status !== "finished") { await sleep(1500, undefined, { signal }); continue; }
      const { files } = exported.parse(done.tasks.find(t => t.operation === "export/url")?.result);
      const file = files[0]!;
      const host = storageHost(file.url);
      if (file.size && file.size >= bytes) return false;
      const ok = await streamHttpDownload({ url: file.url, destPath: output, signal,
        maxBytes: bytes - 1, allowedRedirectDomains: [host], maxRedirects: 0 });
      if (!ok) throw new LocalMediaError("Hasil CloudConvert kosong.");
      return true;
    }
  } finally {
    try {
      const url = jobs + "/" + id;
      await assertSafePublicUrl(url);
      const deleted = await fetch(url, { method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(5000) });
      await deleted.body?.cancel();
    } catch { /* Best effort. Never resubmit a completed job. */ }
  }
}

export async function cloudConvert(key: string, input: string, output: string, options: Conversion, bytes: number) {
  try { return await transfer(key, input, output, options, bytes); }
  catch (error) {
    if (error instanceof LocalMediaError) throw error;
    if (error instanceof FileTooLargeError) return false;
    if (error instanceof Error && error.name === "TimeoutError")
      throw new LocalMediaError("CloudConvert melewati batas waktu. Coba file yang lebih kecil.");
    throw new LocalMediaError("CloudConvert tidak merespons atau hasilnya tidak valid.");
  }
}
