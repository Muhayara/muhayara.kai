import type { InboundMediaDescriptor } from "../../core/types.js";

export function mediaKind(media: InboundMediaDescriptor) {
  if (media.kind !== "document") return media.kind;
  if (/^image\//i.test(media.mimetype)) return "image";
  if (/^video\//i.test(media.mimetype)) return "video";
  return null;
}

export function inspectable(media: InboundMediaDescriptor) {
  return media.kind === "video" || media.kind === "audio" ||
    (media.kind === "document" && /^(video|audio)\//i.test(media.mimetype));
}

// Commands that only control a draft must not reserve workers or probe encoders.
export function soundCancellation(name: string, option?: string) {
  return (name === "ssound" || name === "ssoundc") &&
    (option === "batal" || option === "cancel" || option === "reset");
}

export function pdfWork(name: string, option: string | undefined, hasInput: boolean) {
  if (name !== "pdf" && name !== "mergepdf") return false;
  return option === "selesai" || (hasInput && (!option || option === "mulai" || option === "tambah" ||
    (name === "pdf" && option === "api")));
}
