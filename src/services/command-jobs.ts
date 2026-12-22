import { AsyncLocalStorage } from "node:async_hooks";
import { groupAccess } from "./group-access.js";
import { randomInt } from "node:crypto";

// A menu can become stale while it waits for the text queue.
export const replyGuard = new AsyncLocalStorage<() => boolean>();

export class JobCancelledError extends Error {
  constructor() {
    super("Pekerjaan dibatalkan.");
  }
}

type Job = {
  scope: object;
  owner: string;
  command: string;
  cancel?: () => boolean;
};

const scope = new AsyncLocalStorage<{ registry: CommandJobs; owner: string; command: string }>();

// One registry per router. Only retain the chat/sender key and command label,
// never message bodies, media paths or provider URLs in the public snapshot.
export class CommandJobs {
  private readonly jobs = new Map<string, Job>();

  run<T>(owner: string, command: string, task: () => Promise<T>): Promise<T> {
    return scope.run({ registry: this, owner, command }, task);
  }

  static register(cancel: () => boolean) {
    const context = scope.getStore();
    if (!context) return;
    const { registry, owner, command } = context;
    const job: Job = { scope: context, owner, command };
    let id: string;
    do { id = String(randomInt(100000, 1000000)); } while (registry.jobs.has(id));
    const signal = groupAccess.getStore()?.signal;
    const revoke = () => registry.cancel(owner, id);
    const detach = () => signal?.removeEventListener("abort", revoke);
    signal?.addEventListener("abort", revoke, { once: true });
    job.cancel = () => {
      if (!cancel()) return false;
      detach();
      return true;
    };
    registry.jobs.set(id, job);
    return {
      id,
      start() { detach(); delete job.cancel; },
      finish() { detach(); registry.jobs.delete(id); },
    };
  }

  list(owner: string) {
    // A network job awaiting the compute slot exposes the cancellable ticket only.
    const waiting = new Set(Array.from(this.jobs.values()).filter(j => j.cancel).map(j => j.scope));
    const mine = [];
    for (const [id, job] of this.jobs) {
      if (job.owner === owner && (job.cancel || !waiting.has(job.scope))) mine.push({ id, command: job.command, waiting: !!job.cancel });
    }
    return mine;
  }

  cancel(owner: string, id: string): "missing" | "running" | "cancelled" {
    const job = this.jobs.get(id);
    if (!job || job.owner !== owner) return "missing";
    if (!job.cancel?.()) return "running";
    this.jobs.delete(id);
    return "cancelled";
  }
}
