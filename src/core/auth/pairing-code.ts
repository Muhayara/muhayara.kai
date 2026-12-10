import type { Logger } from "pino";

export function maskPairingNumber(digits: string): string {
  return digits.length > 4 ? `****${digits.slice(-4)}` : "****";
}

export async function showPairingCode({
  number,
  logger,
  requestCode,
  isLinking,
  terminal = process.stdout,
}: {
  readonly number: string;
  readonly logger: Pick<Logger, "info" | "warn" | "error">;
  readonly requestCode: (number: string) => Promise<string>;
  readonly isLinking: () => boolean;
  readonly terminal?: { readonly isTTY?: boolean; write(text: string): unknown };
}): Promise<void> {
  if (!isLinking()) return;

  const details = { pairingNumber: maskPairingNumber(number) };
  if (!terminal.isTTY) {
    logger.warn(details, "Jalankan bot dari terminal interaktif untuk menautkan WhatsApp dengan kode pairing.");
    return;
  }

  try {
    const code = await requestCode(number);
    if (!isLinking()) return;
    const formatted = code.match(/.{1,4}/g)?.join("-") ?? code;
    terminal.write(`\nKode pairing WhatsApp (${details.pairingNumber}): ${formatted}\n`);
    logger.info(details, "Kode pairing ditampilkan di terminal.");
  } catch {
    // Error dari library dapat membawa data permintaan penautan.
    if (isLinking()) logger.error(details, "Gagal menampilkan kode pairing WhatsApp.");
  }
}
