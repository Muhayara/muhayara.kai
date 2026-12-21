import { computeQueue } from "./resources.js";
import { writeFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import QRCode from "qrcode";
import { z } from "zod";
import { LocalMediaError, readPhoto } from "./local-media.js";

const content = z.string().trim().min(1).refine(text => Buffer.byteLength(text) <= 1600);

async function runWorker(workerData: object): Promise<unknown> {
  // Development runs TS directly. The production build only contains JS.
  const source = import.meta.url.endsWith(".ts");
  const worker = new Worker(new URL(source ? "./qr-worker.ts" : "./qr-worker.js", import.meta.url), {
    execArgv: source ? ["--experimental-strip-types"] : [],
    workerData,
    resourceLimits: { maxOldGenerationSizeMb: 80 },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => reject(new LocalMediaError("Proses QR terlalu lama. Coba gambar atau teks lebih sederhana.")), 6000);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("QR worker stopped")));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

export async function createQr(text: string, file: string) {
  const parsed = content.safeParse(text);
  if (!parsed.success) throw new LocalMediaError("Isi QR maksimal 1.600 byte teks UTF-8.");
  // Integer module widths keep dense codes readable after JPEG recompression.
  const options = { type: "png", scale: 8, margin: 4, errorCorrectionLevel: "M" } as const;
  const png = Buffer.byteLength(parsed.data) > 256
    ? await runWorker({ text: parsed.data, options })
    : await QRCode.toBuffer(parsed.data, options);
  if (!(png instanceof Uint8Array)) throw new LocalMediaError("Gagal membuat gambar QR.");
  await writeFile(file, png, { flag: "wx", mode: 0o600 });
}

export async function scanQr(path: string): Promise<string> {
  const { photo, info: meta } = await readPhoto(path);
  const render = () => photo.resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "white" }).toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { data, info } = await (meta.width * meta.height > 2_000_000 ? computeQueue.add(render) : render());
  const result = await runWorker({ data, width: info.width, height: info.height });
  if (result === null) return "QR tidak ditemukan. Coba foto lebih jelas dengan seluruh sudut QR terlihat.";
  const parsed = z.string().min(1).max(4096).safeParse(result);
  if (!parsed.success) return "Isi QR kosong, terlalu panjang, atau bukan teks.";
  // Show hidden direction overrides and control codes explicitly, without altering visible text.
  const safe = parsed.data.replace(/[\p{Bidi_Control}\p{Cc}]/gu, c =>
    c === "\n" || c === "\t" ? c : "[U+" + c.charCodeAt(0).toString(16).padStart(4, "0") + "]");
  return "Hasil QR\n" + safe;
}
