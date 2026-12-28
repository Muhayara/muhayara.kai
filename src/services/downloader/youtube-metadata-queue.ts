import { groupAccess, requireAccess, withGroupSignal } from "../group-access.js";
import { CommandJobs, JobCancelledError, replyGuard } from "../command-jobs.js";
import { outsideCommandPerf, queuedTask } from "../health/command-perf.js";
import { MediaJobQueue, MediaQueueFullError } from "../media-job-queue.js";
import type { analyzeYoutubeVideo } from "./providers/youtube.js";

type Metadata = Awaited<ReturnType<typeof analyzeYoutubeVideo>>;
type FetchMetadata = (signal: AbortSignal) => Promise<Metadata>;
type Subscriber = {
  start: () => void;
  resolve: (result: Metadata) => void;
  reject: (error: unknown) => void;
};
type Lookup = {
  controller: AbortController;
  subscribers: Set<Subscriber>;
  cancel?: () => boolean;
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
    return { name: "Metadata YouTube", running: this.queue.pending, queued: this.queue.size, oldestMs: this.queue.oldestMs };
  }

  lookup(url: string, fetch: FetchMetadata, onWaiting?: (id: string) => unknown, signal?: AbortSignal): Promise<Metadata> {
    requireAccess();
    if (signal?.aborted) return Promise.reject(new JobCancelledError());
    let entry = this.active.get(url);
    if (!entry) {
      if (this.queue.isFull) return Promise.reject(new MediaQueueFullError());
      // The shared fetch belongs to all subscribers. Only their tickets are group-scoped.
      entry = groupAccess.exit(() => this.enqueue(url, fetch));
    }
    if (entry.subscribers.size >= MAX_SUBSCRIBERS) return Promise.reject(new MediaQueueFullError());
    const lifetime = signal ? withGroupSignal(signal) : groupAccess.getStore()?.signal;
    return this.subscribe(url, entry, onWaiting, lifetime);
  }

  private enqueue(url: string, fetch: FetchMetadata): Lookup {
    const entry: Lookup = { controller: new AbortController(), subscribers: new Set() };
    this.active.set(url, entry);
    const result = outsideCommandPerf(() => this.queue.add(() => {
      entry.cancel = undefined;
      for (const subscriber of entry.subscribers) subscriber.start();
      return fetch(entry.controller.signal);
    }, undefined, remove => {
      entry.cancel = remove;
      return undefined;
    }));
    const settle = (deliver: (subscriber: Subscriber) => void) => {
      if (this.active.get(url) === entry) this.active.delete(url);
      for (const subscriber of entry.subscribers) deliver(subscriber);
      entry.subscribers.clear();
    };
    void result.then(value => settle(s => s.resolve(value)), error => settle(s => s.reject(error)));
    return entry;
  }

  private subscribe(url: string, entry: Lookup, onWaiting?: (id: string) => unknown, signal?: AbortSignal): Promise<Metadata> {
    // A detached caller must not be retained by the shared promise.
    return new Promise<Metadata>((resolve, reject) => {
      let receive!: (value: Metadata) => void;
      let fail = reject;
      const run = queuedTask(async () => {
        const result = await new Promise<Metadata>((ok, error) => { receive = ok; fail = error; });
        requireAccess();
        return result;
      }, "provider");
      const detach = () => {
        signal?.removeEventListener("abort", cancel);
        ticket?.finish();
      };
      const cancel = () => {
        if (!entry.subscribers.delete(subscriber)) return false;
        detach();
        const error = new JobCancelledError();
        fail(error);
        if (!entry.subscribers.size) {
          if (this.active.get(url) === entry) this.active.delete(url);
          if (entry.cancel) entry.cancel();
          else entry.controller.abort(error);
        }
        return true;
      };
      const ticket = CommandJobs.register(cancel);
      const subscriber: Subscriber = {
        start() { ticket?.start(); resolve(run()); },
        resolve(value) { detach(); receive(value); },
        reject(error) { detach(); fail(error); },
      };
      entry.subscribers.add(subscriber);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      else if (!entry.cancel) subscriber.start();
      else if (ticket && onWaiting) {
        const waiting = () => !!entry.cancel && entry.subscribers.has(subscriber);
        void outsideCommandPerf(() => Promise.resolve()
          .then(() => waiting() ? replyGuard.run(waiting, () => onWaiting(ticket.id)) : undefined)
          .catch(() => {}));
      }
    });
  }
}
