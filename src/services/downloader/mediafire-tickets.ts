import { randomBytes } from "node:crypto";
import { LRUCache } from "lru-cache";
import { onAccessRevoked, requireAccess } from "../group-access.js";
import type { MediaFireParts } from "./shared-files.js";

// Only the incremental SHA-256 state of the acknowledged prefix survives.
// No raw part, CDN URL, credentials or serialized native state on disk.
export type Checkpoint = {
  readonly key: string;
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly partBytes: number;
  readonly confirmed: number;
  readonly digest: MediaFireParts["digest"];
};
type Ticket = { owner: string; checkpoint: Checkpoint; detach: () => void; until: number };

export class MediaFireTickets {
  private readonly tickets = new LRUCache<string, Ticket>({
    max: 64, ttl: 15 * 60000, ttlAutopurge: true, dispose: t => t.detach(),
  });

  offer(owner: string, plan: MediaFireParts, confirmed: number) {
    requireAccess();
    if (!confirmed || confirmed >= plan.total) return;
    const { key, name, bytes, sha256 } = plan.info;
    const checkpoint = { key, name, bytes, sha256, partBytes: plan.partBytes, confirmed, digest: plan.digest.copy() };
    return this.issue(owner, checkpoint);
  }

  issue(owner: string, checkpoint: Checkpoint) {
    requireAccess();
    const id = randomBytes(6).toString("hex");
    const detach = onAccessRevoked(() => this.tickets.delete(id));
    this.tickets.set(id, { owner, checkpoint, detach, until: Date.now() + 15 * 60000 });
    return id;
  }

  // Claim synchronously before queue admission to prevent parallel replays.
  take(owner: string, id: string) {
    requireAccess();
    const ticket = this.tickets.peek(id);
    if (!ticket || ticket.owner !== owner) return;
    this.tickets.delete(id);
    return ticket.until > Date.now() ? ticket.checkpoint : undefined;
  }
}
