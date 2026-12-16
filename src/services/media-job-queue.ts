import { queuedTask } from "./health/command-perf.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { ChatQueue } from "./chat-queue.js";

// Bind the chat once at command dispatch, including jobs added after an await.
export const commandChat = new AsyncLocalStorage<string>();

export const MEDIA_QUEUE_FULL_MESSAGE = "⚠️ Antrean penuh. Coba lagi setelah pekerjaan sebelumnya selesai.";

export class MediaQueueFullError extends Error {
  constructor() {
    super(MEDIA_QUEUE_FULL_MESSAGE);
  }
}

export type QueueWaitListener = (jobsAhead: number) => unknown;

export function formatQueueWait(jobsAhead: number): string {
  return `⏳ Saat ini ada ${jobsAhead} pekerjaan di depan permintaanmu. Giliran bergantian antar-chat.`;
}

export class MediaJobQueue {
  private readonly queue: ChatQueue;

  constructor(concurrency: number, private readonly maxWaiting = 5, private readonly stage?: "media") {
    this.queue = new ChatQueue({ concurrency });
  }

  get pending(): number {
    return this.queue.pending;
  }

  get size(): number {
    return this.queue.size;
  }

  get isFull(): boolean {
    if (this.pending < this.queue.concurrency) return false;
    if (this.size >= this.maxWaiting) return true;
    // Keep the final waiting place available for another group or DM.
    const chatId = commandChat.getStore();
    return chatId !== undefined && this.maxWaiting > 1 &&
      this.queue.sizeBy({ chatId }) >= this.maxWaiting - 1;
  }

  add<T>(task: () => Promise<T>, onQueued?: QueueWaitListener): Promise<T | void> {
    if (this.isFull) return Promise.reject(new MediaQueueFullError());

    const chatId = commandChat.getStore() ?? "";
    const running = this.pending;
    const onPosition = running >= this.queue.concurrency && onQueued
      ? (waiting: number) => {
          // The notification must never block processing or reject the job.
          void Promise.resolve().then(() => onQueued(running + waiting)).catch(() => {});
        }
      : undefined;
    // A waiting task may be started from the previous command’s async context.
    return this.queue.add(queuedTask(task, this.stage), { chatId, onPosition });
  }
}
