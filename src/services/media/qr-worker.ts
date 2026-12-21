import { parentPort, workerData } from "node:worker_threads";

// Large QR encoding and both detection passes are CPU-bound.
if (typeof workerData.text === "string") {
  const { default: QRCode } = await import("qrcode");
  parentPort?.postMessage(await QRCode.toBuffer(workerData.text, workerData.options));
} else {
  const { default: jsQR } = await import("jsqr");
  const { data, width, height } = workerData;
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
  parentPort?.postMessage(jsQR.default(pixels, width, height)?.data ?? null);
}
