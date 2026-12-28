import type { Category } from "../core/types.js";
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
  entered: number;
  placeholder?: boolean;
  owner: string;
  command: string;
  cancel?: () => boolean;
};

export const progressStages = ["metadata","unduh","validasi format","kirim","konfirmasi","menunggu sumber","proses"] as const;
type Progress = typeof progressStages[number];

type Work = {
  category: Category;
  stage?: Progress;
  registry: CommandJobs; owner: string; command: string;
  progress?: string; placeholder?: string; closed?: boolean;
};
const scope = new AsyncLocalStorage<Work>();

// One registry per router. Only retain the chat/sender key and command label,
// never message bodies, media paths or provider URLs in the public snapshot.
export class CommandJobs {
  private readonly jobs = new Map<string, Job>();

  run<T>(owner: string, command: string, task: () => Promise<T>, category: Category = "general"): Promise<T> {
    const work: Work = { registry: this, owner, command, category };
    return scope.run(work, async () => {
      try { return await task(); }
      finally {
        work.closed = true;
        if (work.placeholder) this.jobs.delete(work.placeholder);
      }
    });
  }

  // A transfer outlives individual queue tickets, including during the ACK wait.
  static progress(stage: Progress,
    confirmed = 0, total = 0, etaMs?: number) {
    const work = scope.getStore();
    if (!work || work.closed) return;
    const { registry, owner, command } = work;
    work.stage = stage;
    work.progress = stage + (total > 1 ? " • " + confirmed + "/" + total + " terkonfirmasi" : "") +
      (etaMs && etaMs > 0 ? " • estimasi ~" + Math.ceil(etaMs / 1000) + " dtk" : "");
    // Metadata has an independently cancellable ticket. It must disappear
    // synchronously when .yt 0 detaches while another chat still waits.
    if (stage === "metadata") return;
    if (!work.placeholder) {
      let id: string;
      do { id = String(randomInt(100000, 1000000)); } while (registry.jobs.has(id));
      work.placeholder = id;
      registry.jobs.set(id, { scope: work, owner, command, placeholder: true, entered: 0 });
    }
  }

  static register(cancel: () => boolean) {
    const context = scope.getStore();
    if (!context) return;
    const { registry, owner, command } = context;
    const job: Job = { scope: context, owner, command, entered: performance.now() };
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

  // Nested queues, transfer placeholders and ACK waits belong to one request.
  // A waiting inner ticket takes precedence, as in .antrean. Never export ticket IDs.
  snapshot() {
    const now = performance.now();
    const unique = new Map<Work, number | null>();
    for (const job of this.jobs.values()) {
      if (job.scope.closed) continue;
      const before = unique.get(job.scope);
      if (job.cancel) unique.set(job.scope, Math.min(before ?? Infinity,job.entered));
      else if (before === undefined) unique.set(job.scope,null);
    }
    const rows = new Map<string, {category:Category; stage:Progress; running:number; queued:number; oldestMs:number}>();
    for (const [{category,stage="proses"},entered] of unique) {
      const key = category + "/" + stage;
      const row = rows.get(key) ?? {category,stage,running:0,queued:0,oldestMs:0};
      if (entered === null) row.running++;
      else {
        row.queued++;
        row.oldestMs = Math.max(row.oldestMs,Math.floor(now-entered));
      }
      rows.set(key,row);
    }
    return [...rows.values()];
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
