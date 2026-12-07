import { LRUCache } from "lru-cache";
import type { InboundMediaDescriptor } from "../../core/types.js";

export type ViewOnceMediaKind = "image" | "video" | "audio";

export interface ViewOnceMediaDescriptor {
  readonly kind: ViewOnceMediaKind;
  readonly mimetype: string;
  readonly caption: string;
  readonly fileLengthBytes: number | null;
  readonly seconds: number | null;
  readonly ptt: boolean;
  readonly hasDownloadKeys: boolean;
  readonly recoveredFromCache?: boolean;
  readonly rawMediaMessage: Record<string, unknown>;
}

const OUTER_NON_VIEWONCE_WRAPPERS = [
  "deviceSentMessage",
  "ephemeralMessage",
  "documentWithCaptionMessage",
  "editedMessage",
  "protocolMessage",
] as const;

const VIEW_ONCE_WRAPPERS = [
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function toSafeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  if (typeof value === "object" && value !== null) {
    const rec = value as { toNumber?: () => number; low?: number };
    if (typeof rec.toNumber === "function") return rec.toNumber();
    if (typeof rec.low === "number") return rec.low;
  }
  return null;
}

function hasValidMediaDownloadKeys(mediaObj: Record<string, unknown>): boolean {
  const hasKey = Boolean(mediaObj.mediaKey) &&
    (!(mediaObj.mediaKey instanceof Uint8Array) || mediaObj.mediaKey.length > 0);
  const hasPathOrUrl =
    (typeof mediaObj.directPath === "string" && mediaObj.directPath.length > 0) ||
    (typeof mediaObj.url === "string" && mediaObj.url.length > 0);
  return hasKey && hasPathOrUrl;
}

/**
 * Mendeteksi 3 variasi protobuf View-Once (1x Lihat) di Baileys v7:
 * 1. Wrapper `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`
 * 2. Flag `viewOnce: true` langsung pada `imageMessage` / `videoMessage` / `audioMessage`
 * 3. Stub quote View-Once yang kunci `mediaKey` / `directPath`-nya telah dihapus klien WA (`hasDownloadKeys: false`)
 */
export function extractViewOnceMedia(
  rawMessage: Record<string, unknown> | null | undefined,
): ViewOnceMediaDescriptor | null {
  let current = asRecord(rawMessage);
  if (!current) return null;

  let insideViewOnceWrapper = false;

  for (let depth = 0; depth < 7 && current; depth++) {
    let advanced = false;

    for (const voKey of VIEW_ONCE_WRAPPERS) {
      const voWrap = asRecord(current[voKey]);
      if (!voWrap) continue;
      insideViewOnceWrapper = true;
      const inner = asRecord(voWrap.message) ?? voWrap;
      if (inner && inner !== current) {
        current = inner;
        advanced = true;
        break;
      }
    }
    if (advanced) continue;

    for (const outerKey of OUTER_NON_VIEWONCE_WRAPPERS) {
      const wrap = asRecord(current[outerKey]);
      if (!wrap) continue;
      const inner =
        asRecord(wrap.message) ??
        asRecord(wrap.editedMessage) ??
        (outerKey === "protocolMessage" ? null : wrap);
      if (inner && inner !== current) {
        current = inner;
        advanced = true;
        break;
      }
    }
    if (!advanced) break;
  }

  if (!current) return null;

  const img = asRecord(current.imageMessage);
  if (img && (insideViewOnceWrapper || img.viewOnce === true)) {
    return {
      kind: "image",
      mimetype: typeof img.mimetype === "string" && img.mimetype ? img.mimetype : "image/jpeg",
      caption: typeof img.caption === "string" ? img.caption.trim() : "",
      fileLengthBytes: toSafeNumber(img.fileLength),
      seconds: null,
      ptt: false,
      hasDownloadKeys: hasValidMediaDownloadKeys(img),
      rawMediaMessage: { ...img, viewOnce: false },
    };
  }

  const vid = asRecord(current.videoMessage);
  if (vid && (insideViewOnceWrapper || vid.viewOnce === true)) {
    return {
      kind: "video",
      mimetype: typeof vid.mimetype === "string" && vid.mimetype ? vid.mimetype : "video/mp4",
      caption: typeof vid.caption === "string" ? vid.caption.trim() : "",
      fileLengthBytes: toSafeNumber(vid.fileLength),
      seconds: toSafeNumber(vid.seconds),
      ptt: false,
      hasDownloadKeys: hasValidMediaDownloadKeys(vid),
      rawMediaMessage: { ...vid, viewOnce: false },
    };
  }

  const aud = asRecord(current.audioMessage);
  if (aud && (insideViewOnceWrapper || aud.viewOnce === true)) {
    return {
      kind: "audio",
      mimetype:
        typeof aud.mimetype === "string" && aud.mimetype
          ? aud.mimetype
          : "audio/ogg; codecs=opus",
      caption: "",
      fileLengthBytes: toSafeNumber(aud.fileLength),
      seconds: toSafeNumber(aud.seconds),
      ptt: Boolean(aud.ptt),
      hasDownloadKeys: hasValidMediaDownloadKeys(aud),
      rawMediaMessage: { ...aud, viewOnce: false },
    };
  }

  return null;
}

/**
 * Cache metadata protobuf View-Once ringan di RAM (0 file di disk saat idle).
 * Memulihkan `mediaKey` & `directPath` ketika aplikasi WhatsApp di HP memotongnya dari `quotedMessage`.
 */
export class ViewOnceCache {
  private readonly store: LRUCache<string, ViewOnceMediaDescriptor>;

  constructor(options?: { readonly max?: number; readonly ttlMs?: number }) {
    this.store = new LRUCache<string, ViewOnceMediaDescriptor>({
      max: options?.max ?? 500,
      ttl: options?.ttlMs ?? 1000 * 60 * 60, // 60 menit
    });
  }

  public remember(
    msgId: string | null | undefined,
    rawMessage: Record<string, unknown> | null | undefined,
  ): boolean {
    if (!msgId) return false;
    const extracted = extractViewOnceMedia(rawMessage);
    if (!extracted || !extracted.hasDownloadKeys) {
      return false;
    }
    this.store.set(msgId, extracted);
    return true;
  }

  public get(msgId: string | null | undefined): ViewOnceMediaDescriptor | undefined {
    if (!msgId) return undefined;
    return this.store.get(msgId);
  }

  public get size(): number {
    return this.store.size;
  }
}

export function resolveQuotedViewOnceMedia(params: {
  readonly rawQuotedMessage: Record<string, unknown> | null | undefined;
  readonly stanzaId: string | null | undefined;
  readonly cache?: ViewOnceCache;
}): ViewOnceMediaDescriptor | null {
  const fromCache = params.cache?.get(params.stanzaId);
  if (fromCache) {
    return {
      ...fromCache,
      recoveredFromCache: true,
    };
  }

  return extractViewOnceMedia(params.rawQuotedMessage);
}

export function viewOnceToInboundMedia(vo: ViewOnceMediaDescriptor): InboundMediaDescriptor {
  return {
    kind: vo.kind,
    mimetype: vo.mimetype,
    fileName: null,
    fileLengthBytes: vo.fileLengthBytes,
    seconds: vo.seconds,
    isAnimated: vo.kind === "video",
    rawMediaMessage: vo.rawMediaMessage,
  };
}
