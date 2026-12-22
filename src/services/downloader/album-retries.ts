import { randomBytes } from "node:crypto";
import { LRUCache } from "lru-cache";
import { groupAccess, requireAccess } from "../group-access.js";
import type { AlbumSource, DownloadPlatform } from "./types.js";

const TTL_MS = 5 * 60_000;

export type RetryResult = "sent" | "download" | "rejected" | "uncertain";

interface Ticket {
  expiresAt: number;
  owner: string;
  platform: DownloadPlatform;
  total: number;
  confirmed: number;
  eligible: boolean;
  pending: Map<number, AlbumSource>;
  busy: boolean;
  detach(): void;
}

// Keep only the original, failed CDN entries. Never store chat payloads or media on disk.
export class AlbumRetries {
  private readonly tickets = new LRUCache<string, Ticket>({
    max: 100, ttl: TTL_MS, ttlAutopurge: true,
    dispose: ticket => ticket.detach(),
  });

  offer(owner: string, platform: DownloadPlatform, total: number, confirmed: number,
    eligible: boolean, missing: number[], sources: readonly AlbumSource[]) {
    requireAccess();
    if (total < 2 || (platform !== "ig" && platform !== "tiktok")) return;
    const pending = new Map<number, AlbumSource>();
    for (const item of sources) {
      if (missing.includes(item.sourceIndex) && item.url.length <= 8192 && pending.size < 20)
        pending.set(item.sourceIndex, item);
    }
    if (!pending.size) return;
    const id = randomBytes(5).toString("hex");
    const signal = groupAccess.getStore()?.signal;
    const revoke = () => this.tickets.delete(id);
    signal?.addEventListener("abort", revoke, { once: true });
    this.tickets.set(id, {
      owner, platform, total, confirmed, eligible, pending, busy: false, expiresAt: Date.now() + TTL_MS,
      detach: () => signal?.removeEventListener("abort", revoke),
    });
    return { id, indices: [...pending.keys()] };
  }

  claim(owner: string, id: string, index?: number) {
    requireAccess();
    const ticket = this.tickets.peek(id);
    if (!ticket || ticket.owner !== owner || ticket.busy) return;
    if (Date.now() >= ticket.expiresAt) { this.tickets.delete(id); return; }
    const sources = [...ticket.pending.values()].filter(s => index === undefined || index === s.sourceIndex);
    if (!sources.length) return;
    ticket.busy = true;
    const current = () => Date.now() < ticket.expiresAt && this.tickets.peek(id) === ticket;
    let finished = false;
    return {
      sources, current, platform: ticket.platform,
      finish: (results: ReadonlyMap<number, RetryResult>) => {
        if (finished) return;
        finished = true;
        ticket.busy = false;
        if (!current()) return;
        for (const item of sources) {
          const result = results.get(item.sourceIndex);
          if (!result) continue; // No submission, keep the original ticket and expiry.
          ticket.pending.delete(item.sourceIndex);
          if (result === "sent") ticket.confirmed++;
        }
        if (!ticket.pending.size) this.tickets.delete(id);
        return { remaining: [...ticket.pending.keys()], confirmed: ticket.confirmed, total: ticket.total, eligible: ticket.eligible };
      },
    };
  }
}
