import { requireAccess, withGroupSignal } from "../group-access.js";
import { rateLimited, reserveRequest } from "../health/quota.js";
import { JobCancelledError } from "../command-jobs.js";
import { MediaQueueFullError } from "../media-job-queue.js";
import { computeQueue } from "./resources.js";
import { openAsBlob } from "node:fs";
import { z } from "zod";
import { assertSafePublicUrl, readProviderJson, streamHttpDownload } from "../downloader/url-guard.js";
import { LocalMediaError, readPhoto } from "./local-media.js";
import { PDF_BYTES, processPdf } from "./pdf.js";

export type PdfTool = "compress" | "merge" | "imagepdf";
export type PdfApi = (tool: PdfTool, files: string[], output: string) => Promise<number>;

const base = "https://api.ilovepdf.com/v1";
const auth = z.object({ token: z.string().regex(/^[\w.-]+$/).max(8192) });
const start = z.object({
  server: z.string().regex(/^api\d*\.ilovepdf\.com$/),
  task: z.string().regex(/^[\w-]{5,256}$/),
});
const upload = z.object({ server_filename: z.string().regex(/^[\w.-]{1,255}$/) });
const processed = z.object({
  status: z.literal("TaskSuccess"),
  output_filenumber: z.coerce.number().int().optional(),
  output_filesize: z.coerce.number().int().optional(),
});

async function request(url: string, signal: AbortSignal, token?: string, payload?: FormData | object) {
  await assertSafePublicUrl(url);
  const headers = new Headers({ Accept: "application/json" });
  if (token) headers.set("Authorization", "Bearer " + token);
  const multipart = payload instanceof FormData;
  if (payload && !multipart) headers.set("Content-Type", "application/json");
  requireAccess();
  const response = await fetch(url, {
    method: payload ? "POST" : "GET", headers, redirect: "error", signal,
    body: multipart ? payload : payload ? JSON.stringify(payload) : undefined,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if ([401, 403].includes(response.status)) throw new LocalMediaError("Akses iLoveAPI ditolak. Periksa konfigurasi proyek.");
    if (response.status === 429) rateLimited("iloveapi", response.headers.get("retry-after"));
    if ([402, 429].includes(response.status)) throw new LocalMediaError("Kredit atau batas permintaan iLoveAPI tercapai.");
    throw new LocalMediaError(`iLoveAPI gagal (HTTP ${response.status}). Coba perintah lokal tanpa api.`);
  }
  return readProviderJson(response, 128 * 1024);
}

async function run(key: string, tool: PdfTool, files: string[], output: string) {
  if (files.length < (tool === "merge" ? 2 : 1) || files.length > (tool === "compress" ? 1 : 10))
    throw new LocalMediaError("Jumlah file tidak sesuai.");
  // Reject invalid, signed, encrypted or oversized input before external transfer.
  const source = await processPdf(tool === "imagepdf" ? "photo" : "inspect", files);
  const signal = withGroupSignal(AbortSignal.timeout(90000));
  reserveRequest("iloveapi");
  const { token } = auth.parse(await request(base + "/auth", signal, undefined, { public_key: key }));
  const { server, task } = start.parse(await request(base + "/start/" + tool, signal, token));
  const host = "https://" + server + "/v1";
  try {
    const inputs: { filename: string; server_filename: string }[] = [];
    let orientation = "portrait";
    for (const path of files) {
      const form = new FormData();
      form.set("task", task);
      const filename = "input-" + (inputs.length + 1) + (tool === "imagepdf" ? ".jpg" : ".pdf");
      if (tool === "imagepdf") {
        const { photo } = await readPhoto(path);
        const { data, info } = await computeQueue.add(() => photo.flatten({ background: "white" })
          .resize({ width: 3000, height: 3000, fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true }));
        if (!inputs.length && info.width > info.height) orientation = "landscape";
        form.set("file", new Blob([new Uint8Array(data)], { type: "image/jpeg" }), filename);
      } else {
        form.set("file", await openAsBlob(path, { type: "application/pdf" }), filename);
      }
      const { server_filename } = upload.parse(await request(host + "/upload", signal, token, form));
      inputs.push({ server_filename, filename });
    }
    const options = tool === "compress" ? { compression_level: "recommended" } :
      tool === "imagepdf" ? { merge_after: true, orientation, pagesize: "A4", margin: 0 } : {};
    const result = processed.parse(await request(host + "/process", signal, token, {
      task, tool, files: inputs, ...options,
    }));
    if ((result.output_filenumber ?? 1) !== 1 || (result.output_filesize ?? 0) > PDF_BYTES)
      throw new LocalMediaError("Hasil iLoveAPI harus satu PDF hingga 30 MB.");
    const downloaded = await streamHttpDownload({
      url: host + "/download/" + task, headers: { Authorization: "Bearer " + token },
      destPath: output, maxBytes: PDF_BYTES, signal, allowedRedirectDomains: [server], maxRedirects: 0,
    });
    if (!downloaded) throw new LocalMediaError("Hasil iLoveAPI kosong.");
  } finally {
    // Best effort, even on timeout. Never replay a billable process request.
    const url = host + "/task/" + task;
    try {
      await assertSafePublicUrl(url);
      const response = await fetch(url, { method: "DELETE", headers: { Authorization: "Bearer " + token },
        redirect: "error", signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
    } catch { /* Remote deletion may be unavailable. */ }
  }
  const verified = await processPdf("inspect", [output]);
  if (verified.pages !== source.pages) throw new LocalMediaError("Jumlah halaman hasil iLoveAPI berubah. File tidak dikirim.");
  return verified.pages;
}

export function createPdfApi(key?: string): PdfApi | undefined {
  if (!key?.trim()) return undefined;
  return async (tool, files, output) => {
    try { return await run(key.trim(), tool, files, output); }
    catch (error) {
      if (error instanceof LocalMediaError || error instanceof JobCancelledError || error instanceof MediaQueueFullError) throw error;
      throw new LocalMediaError("iLoveAPI tidak merespons atau hasilnya tidak valid. Coba cara lokal tanpa api.");
    }
  };
}
