import PQueue from "p-queue";

export const MEDIA_QUEUE_FULL_MESSAGE = "⚠️ Antrean penuh. Coba lagi setelah pekerjaan sebelumnya selesai.";

export class MediaQueueFullError extends Error {
  constructor() {
    super(MEDIA_QUEUE_FULL_MESSAGE);
  }
}

export type QueueWaitListener = (jobsAhead: number) => unknown;

export function formatQueueWait(jobsAhead: number): string {
  return `⏳ Ada ${jobsAhead} pekerjaan di depan permintaanmu.`;
}

export class MediaJobQueue {
  private readonly queue: PQueue;

  constructor(concurrency: number, private readonly maxWaiting = 5) {
    this.queue = new PQueue({ concurrency });
  }

  get pending(): number {
    return this.queue.pending;
  }

  get size(): number {
    return this.queue.size;
  }

  get isFull(): boolean {
    return this.pending >= this.queue.concurrency && this.size >= this.maxWaiting;
  }

  add<T>(task: () => Promise<T>, onQueued?: QueueWaitListener): Promise<T | void> {
    if (this.isFull) return Promise.reject(new MediaQueueFullError());

    const mustWait = this.pending >= this.queue.concurrency;
    const jobsAhead = this.pending + this.size;
    const result = this.queue.add(task);
    if (mustWait && onQueued) {
      // A delayed or failed WhatsApp reply must never hold a processing slot.
      void Promise.resolve().then(() => onQueued(jobsAhead)).catch(() => {});
    }
    return result;
  }
}
