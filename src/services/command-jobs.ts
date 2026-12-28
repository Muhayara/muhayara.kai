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
  scope: Work;
  placeholder?: boolean;
  owner: string;
  command: string;
  cancel?: () => boolean;
};

type Work = {
  registry: CommandJobs; owner: string; command: string;
  progress?: string; placeholder?: string; closed?: boolean;
};
const scope = new AsyncLocalStorage<Work>();

// One registry per router. Only retain the chat/sender key and command label,
// never message bodies, media paths or provider URLs in the public snapshot.
export class CommandJobs {
  private readonly jobs = new Map<string, Job>();

  run<T>(owner: string, command: string, task: () => Promise<T>): Promise<T> {
    const work: Work = { registry: this, owner, command };
    return scope.run(work, async () => {
      try { return await task(); }
      finally {
        work.closed = true;
        if (work.placeholder) this.jobs.delete(work.placeholder);
      }
    });
  }

  // A transfer outlives individual queue tickets, including during the ACK wait.
  static progress(stage: "metadata" | "unduh" | "validasi format" | "kirim" | "konfirmasi" | "menunggu sumber",
    confirmed = 0, total = 0, etaMs?: number) {
    const work = scope.getStore();
    if (!work || work.closed) return;
    const { registry, owner, command } = work;
    work.progress = stage + (total > 1 ? " • " + confirmed + "/" + total + " terkonfirmasi" : "") +
      (etaMs && etaMs > 0 ? " • estimasi ~" + Math.ceil(etaMs / 1000) + " dtk" : "");
    // Metadata has an independently cancellable ticket. It must disappear
    // synchronously when .yt 0 detaches while another chat still waits.
    if (stage === "metadata") return;
    if (!work.placeholder) {
      let id: string;
      do { id = String(randomInt(100000, 1000000)); } while (registry.jobs.has(id));
      work.placeholder = id;
      registry.jobs.set(id, { scope: work, owner, command, placeholder: true });
    }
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
    const active = new Set(Array.from(this.jobs.values()).filter(j => !j.placeholder).map(j => j.scope));
    const mine = [];
    for (const [id, job] of this.jobs) {
      if (job.placeholder && active.has(job.scope)) continue;
      if (job.owner === owner && (job.cancel || !waiting.has(job.scope))) {
        mine.push({ id, command: job.command, waiting: !!job.cancel, progress: job.scope.progress });
      }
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
