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
