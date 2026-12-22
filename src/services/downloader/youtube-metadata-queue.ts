import { groupAccess, requireAccess } from "../group-access.js";
import { CommandJobs, JobCancelledError } from "../command-jobs.js";
import { outsideCommandPerf, queuedTask } from "../health/command-perf.js";
import { MediaJobQueue, MediaQueueFullError } from "../media-job-queue.js";
import type { analyzeYoutubeVideo } from "./providers/youtube.js";

type Metadata = Awaited<ReturnType<typeof analyzeYoutubeVideo>>;
type Lookup = {
  result: Promise<Metadata>;
  waiting: Set<() => void>;
  cancel?: () => boolean;
  subscribers: number;
};

// Bound both processes and retained command contexts for a single popular video.
const MAX_SUBSCRIBERS = 64;

export class YoutubeMetadataQueue {
  private readonly queue: MediaJobQueue;
  private readonly active = new Map<string, Lookup>();

  constructor(concurrency: number) {
    this.queue = new MediaJobQueue(concurrency);
  }

  stats() {
    return { name: "Metadata YouTube", running: this.queue.pending, queued: this.queue.size };
  }

  lookup(url: string, fetch: () => Promise<Metadata>, onWaiting?: (id: string) => unknown): Promise<Metadata> {
    requireAccess();
    let entry = this.active.get(url);
    if (!entry) {
      if (this.queue.isFull) return Promise.reject(new MediaQueueFullError());
      // The shared fetch belongs to all subscribers. Only their tickets are group-scoped.
      entry = groupAccess.exit(() => this.enqueue(url, fetch));
    }
    // A join does not need a new process or waiting slot.
    if (entry.subscribers >= MAX_SUBSCRIBERS) return Promise.reject(new MediaQueueFullError());
    return this.subscribe(url, entry, onWaiting);
  }

  private enqueue(url: string, fetch: () => Promise<Metadata>): Lookup {
    const waiting = new Set<() => void>();
    let cancel: Lookup["cancel"];
    // Admission can start synchronously. The first caller subscribes after
    // admission, while later callers may join a queued or a running job.
    const result = outsideCommandPerf(() => this.queue.add(() => {
      cancel = undefined;
      for (const start of waiting) start();
      waiting.clear();
      return fetch();
    }, undefined, remove => {
      cancel = remove;
      return undefined;
    }));
    const entry: Lookup = { result, waiting, subscribers: 0, get cancel() { return cancel; } };
    this.active.set(url, entry);
    const clear = () => {
      if (this.active.get(url) === entry) this.active.delete(url);
    };
    // Never cache a result, rejection or timeout after this lookup settles.
    void result.then(clear, clear);
    return entry;
  }

  private subscribe(url: string, entry: Lookup, onWaiting?: (id: string) => unknown): Promise<Metadata> {
    entry.subscribers++;
    const receive = queuedTask(async () => {
      const result = await entry.result;
      requireAccess();
      return result;
    }, "provider");
    return new Promise<Metadata>((resolve, reject) => {
      const start = () => {
        ticket?.start();
        resolve(receive().finally(() => ticket?.finish()));
      };
      const ticket = CommandJobs.register(() => {
        if (!entry.waiting.delete(start)) return false;
        entry.subscribers--;
        if (!entry.waiting.size && entry.cancel?.()) this.active.delete(url);
        reject(new JobCancelledError());
        return true;
      });
      if (!entry.cancel) {
        start();
        return;
      }
      entry.waiting.add(start);
      if (ticket && onWaiting) {
        void outsideCommandPerf(() => Promise.resolve()
          .then(() => entry.waiting.has(start) ? onWaiting(ticket.id) : undefined)
          .catch(() => {}));
      }
    });
  }
}
