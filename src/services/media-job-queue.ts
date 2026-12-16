import { outsideCommandPerf, queuedTask } from "./health/command-perf.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { CommandJobs, JobCancelledError } from "./command-jobs.js";
import { ChatRotation } from "./chat-queue.js";

// Bind the chat once at command dispatch, including jobs added after an await.
export const commandChat = new AsyncLocalStorage<string>();

export const MEDIA_QUEUE_FULL_MESSAGE = "⚠️ Antrean penuh. Coba lagi setelah pekerjaan sebelumnya selesai.";

export class MediaQueueFullError extends Error {
  constructor() {
    super(MEDIA_QUEUE_FULL_MESSAGE);
  }
}

export type QueueWaitListener = (jobsAhead: number, id?: string) => unknown;

export function formatQueueWait(jobsAhead: number, id?: string): string {
  const job = id ? `Pekerjaan #${id}. ` : "";
  return `⏳ ${job}Saat ini ada ${jobsAhead} pekerjaan di depan permintaanmu. Giliran bergantian antar-chat.`;
}

export class MediaJobQueue {
  private readonly queue = new ChatRotation();
  private running = 0;

  constructor(
    private readonly concurrency: number,
    private readonly maxWaiting = 5,
    private readonly stage?: "media" | "provider",
  ) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("Concurrency tidak valid.");
  }

  get pending(): number {
    return this.running;
  }

  get size(): number {
    return this.queue.size;
  }

  get isFull(): boolean {
    if (this.pending < this.concurrency || this.maxWaiting === Infinity) return false;
    if (this.size >= this.maxWaiting) return true;
    // Keep the final waiting place available for another group or DM.
    const chatId = commandChat.getStore();
    return chatId !== undefined && this.maxWaiting > 1 &&
      this.queue.filter({ chatId }).length >= this.maxWaiting - 1;
  }

  add<T>(
    task: () => Promise<T>,
    onQueued?: QueueWaitListener,
    // A shared lookup owns a separate ticket for each caller.
    register: typeof CommandJobs.register = CommandJobs.register,
  ): Promise<T> {
    if (this.isFull) return Promise.reject(new MediaQueueFullError());

    const chatId = commandChat.getStore() ?? "";
    const running = this.pending;
    // p-queue checks AbortSignal only at dequeue. Unlink here so a cancellation
    // releases capacity and settles the caller even if the active task stalls.
    const execute = queuedTask(task, this.stage);
    return new Promise<T>((resolve, reject) => {
      const run = async () => {
        ticket?.start();
        try {
          resolve(await execute());
        } catch (err) {
          reject(err);
        } finally {
          ticket?.finish();
          this.running--;
          this.pump();
        }
      };
      const ticket = register(() => {
        if (!this.queue.remove(chatId, run)) return false;
        reject(new JobCancelledError());
        return true;
      });
      const onPosition = running >= this.concurrency && onQueued
        ? (waiting: number) => {
            // Never wait on WhatsApp or reject a job because its notice failed.
            const ahead = running + waiting;
            void outsideCommandPerf(() => Promise.resolve()
              .then(() => ticket ? onQueued(ahead, ticket.id) : onQueued(ahead))
              .catch(() => {}));
          }
        : undefined;
      this.queue.enqueue(run, { chatId, onPosition });
      this.pump();
    });
  }

  private pump(): void {
    while (this.running < this.concurrency) {
      const run = this.queue.dequeue();
      if (!run) break;
      this.running++;
      void run();
    }
  }
}
