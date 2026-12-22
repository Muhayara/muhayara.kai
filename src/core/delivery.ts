import type { BotContext, OutboundMediaPayload, SoundStickerOutboundPayload } from "./types.js";

export type DeliveryStatus = "accepted" | "rejected" | "unconfirmed";

export class DeliveryError extends Error {
  constructor(readonly status: Exclude<DeliveryStatus, "accepted">) {
    super(status === "rejected"
      ? "WhatsApp menolak pengiriman."
      : "Pengiriman belum dikonfirmasi WhatsApp. Periksa chat sebelum mencoba lagi.");
  }
}

export async function sendConfirmed(ctx: BotContext, media: OutboundMediaPayload, target?: string) {
  const id = target && target !== ctx.chatId
    ? await ctx.sendMediaTo?.(target, media, { requireAck: true })
    : await ctx.sendMedia(media, { requireAck: true });
  if (!id) throw new DeliveryError("unconfirmed");
  return id;
}

export async function sendConfirmedSound(ctx: BotContext, payload: SoundStickerOutboundPayload) {
  const id = await ctx.sendSoundSticker?.(payload);
  if (!id) throw new DeliveryError("unconfirmed");
  return id;
}
