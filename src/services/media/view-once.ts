import { normalizeUserJid } from "../../utils/jid.js";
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
  "groupMentionedMessage",
  "associatedChildMessage",
  "limitSharingMessage",
  "botForwardedMessage",
  "groupStatusMessage",
  "groupStatusMessageV2",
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
  const hasKey =
    Boolean(mediaObj.mediaKey) &&
    (!(mediaObj.mediaKey instanceof Uint8Array) || mediaObj.mediaKey.length > 0);
  const hasPathOrUrl =
    (typeof mediaObj.directPath === "string" && mediaObj.directPath.length > 0) ||
    (typeof mediaObj.url === "string" && mediaObj.url.length > 0);
  return hasKey && hasPathOrUrl;
}

/**
 * Mendeteksi 3 variasi protobuf View-Once (1x Lihat) di Baileys v7:
 * 1. Wrapper `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`
 * 2. Flag `viewOnce: true` langsung pada `imageMessage` / `videoMessage` / `audioMessage` / `ptvMessage`
 * 3. Stub quote View-Once yang kunci `mediaKey` / `directPath`-nya telah dihapus klien WA (`hasDownloadKeys: false`)
 */
export function extractViewOnceMedia(
  rawMessage: Record<string, unknown> | null | undefined,
): ViewOnceMediaDescriptor | null {
  let current = asRecord(rawMessage);
  if (!current) return null;

  let insideViewOnceWrapper = false;

  for (let depth = 0; depth < 8 && current; depth++) {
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

  const vid = asRecord(current.videoMessage) ?? asRecord(current.ptvMessage);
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
 * Memulihkan `mediaKey` & `directPath` ketika aplikasi WhatsApp di HP memotongnya dari `quotedMessage`,
 * serta mendukung await real-time ketika bot meminta resend via PDO (`requestPlaceholderResend`).
 */
export class ViewOnceCache {
  private readonly store: LRUCache<string, ViewOnceMediaDescriptor>;
  private readonly webRestrictedStubs: LRUCache<string, true>;
  private readonly waiters = new Map<string, Set<(vo: ViewOnceMediaDescriptor) => void>>();

  private readonly chatKey: (chat: string) => string;

  private key(chat: string, id: string): string {
    return JSON.stringify([this.chatKey(chat), id]);
  }

  constructor(options?: { readonly max?: number; readonly ttlMs?: number; chatKey?: (chat: string) => string }) {
    this.chatKey = options?.chatKey ?? (chat => normalizeUserJid(chat) ?? chat);
    const max = options?.max ?? 500;
    const ttl = options?.ttlMs ?? 1000 * 60 * 60; // 60 menit
    this.store = new LRUCache<string, ViewOnceMediaDescriptor>({ max, ttl });
    this.webRestrictedStubs = new LRUCache<string, true>({ max, ttl });
  }

  public remember(
    chatId: string,
    id: string | null | undefined,
    rawMessage: Record<string, unknown> | null | undefined,
  ): boolean {
    if (!chatId || !id) return false;
    const msgId = this.key(chatId, id);
    const extracted = extractViewOnceMedia(rawMessage);
    if (!extracted || !extracted.hasDownloadKeys) {
      return false;
    }
    this.store.set(msgId, extracted);
    this.webRestrictedStubs.delete(msgId);

    const pending = this.waiters.get(msgId);
    if (pending) {
      this.waiters.delete(msgId);
      for (const resolve of pending) {
        resolve(extracted);
      }
    }
    return true;
  }

  public markWebRestrictedStub(chatId: string, id: string | null | undefined): void {
    if (!chatId || !id) return;
    const msgId = this.key(chatId, id);
    if (this.store.has(msgId)) return;
    this.webRestrictedStubs.set(msgId, true);
  }

  public wasWebRestrictedStub(chatId: string, msgId: string | null | undefined): boolean {
    return !!chatId && !!msgId && this.webRestrictedStubs.has(this.key(chatId, msgId));
  }

  public get(chatId: string, msgId: string | null | undefined): ViewOnceMediaDescriptor | undefined {
    if (!msgId) return undefined;
    return this.store.get(this.key(chatId, msgId));
  }

  public waitFor(
    chatId: string,
    id: string,
    timeoutMs: number = 10_500,
    signal?: AbortSignal,
  ): Promise<ViewOnceMediaDescriptor | null> {
    const msgId = this.key(chatId, id);
    const existing = this.store.get(msgId);
    if (existing) {
      return Promise.resolve({ ...existing, recoveredFromCache: true });
    }
    if (signal?.aborted) {
      return Promise.resolve(null);
    }

    return new Promise<ViewOnceMediaDescriptor | null>((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const currentSet = this.waiters.get(msgId);
        if (currentSet) {
          currentSet.delete(onResolved);
          if (currentSet.size === 0) {
            this.waiters.delete(msgId);
          }
        }
      };

      const finish = (value: ViewOnceMediaDescriptor | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const onResolved = (vo: ViewOnceMediaDescriptor) => {
        finish({ ...vo, recoveredFromCache: true });
      };

      const onAbort = () => {
        finish(null);
      };

      let set = this.waiters.get(msgId);
      if (!set) {
        set = new Set();
        this.waiters.set(msgId, set);
      }

      const timer = setTimeout(() => {
        finish(null);
      }, timeoutMs);
      timer.unref?.();

      signal?.addEventListener("abort", onAbort, { once: true });
      set.add(onResolved);
    });
  }

  public get size(): number {
    return this.store.size;
  }
}

export function resolveQuotedViewOnceMedia(params: {
  readonly chatId: string;
  readonly rawQuotedMessage: Record<string, unknown> | null | undefined;
  readonly stanzaId: string | null | undefined;
  readonly cache?: ViewOnceCache;
}): ViewOnceMediaDescriptor | null {
  const fromCache = params.cache?.get(params.chatId, params.stanzaId);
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
