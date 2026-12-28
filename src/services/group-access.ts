import { AsyncLocalStorage } from "node:async_hooks";
import { setMaxListeners } from "node:events";

type Access = { readonly chatId: string; readonly version: number; readonly signal: AbortSignal };
// A single cancellable download can end before the chat grant does.
// Shared metadata lookups have their own subscriber lifetimes.
export const downloadSignal = new AsyncLocalStorage<AbortSignal>();
export const groupAccess = new AsyncLocalStorage<Access | undefined>();

// Process-local, like the work queues and drafts. A new grant never revives a revoked signal.
export class GroupGrants {
  private readonly grants = new Map<string, { controller: AbortController; access: Access }>();

  capture(chatId: string): Access {
    const grant = this.grants.get(chatId);
    if (grant) return grant.access;
    return this.replace(chatId, 0);
  }

  revoke(chatId: string): void {
    const old = this.grants.get(chatId);
    if (!old) return;
    this.replace(chatId, old.access.version + 1);
    old.controller.abort(new Error("Akses chat telah dicabut."));
  }

  private replace(chatId: string, version: number) {
    const controller = new AbortController();
    // Many independent queue tickets can share a group. Each removes its listener on settlement.
    setMaxListeners(0, controller.signal);
    const access = { chatId, version, signal: controller.signal };
    this.grants.set(chatId, { controller, access });
    return access;
  }
}

export function accessRevoked(): boolean {
  return groupAccess.getStore()?.signal.aborted ?? false;
}

export function withGroupSignal(signal: AbortSignal): AbortSignal {
  const access = groupAccess.getStore();
  const transfer = downloadSignal.getStore();
  const signals = [signal];
  if (access) signals.push(access.signal);
  if (transfer) signals.push(transfer);
  return signals.length > 1 ? AbortSignal.any(signals) : signal;
}

export function requireAccess(): void {
  groupAccess.getStore()?.signal.throwIfAborted();
  downloadSignal.getStore()?.throwIfAborted();
}

export function onAccessRevoked(revoke: () => void) {
  const signal = groupAccess.getStore()?.signal;
  signal?.throwIfAborted();
  signal?.addEventListener("abort", revoke, { once: true });
  return () => signal?.removeEventListener("abort", revoke);
}
