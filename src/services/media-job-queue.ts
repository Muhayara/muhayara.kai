import { outsideCommandPerf, queuedTask } from "./health/command-perf.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { CommandJobs, JobCancelledError } from "./command-jobs.js";
import { downloadSignal, accessRevoked, requireAccess } from "./group-access.js";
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

export const queueNotice = new AsyncLocalStorage<{ waiting: boolean }>();
const waitNotice = new AsyncLocalStorage<QueueWaitListener>();

export class MediaWaitExpired extends Error {}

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

  get oldestMs() { return this.queue.oldestMs; }

  get isFull(): boolean {
    return this.pending >= this.concurrency && this.waitingFull();
  }

  private waitingFull(): boolean {
    if (this.maxWaiting === Infinity) return false;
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
    gate?: { ready: () => boolean; maxWaitMs: number },
    signal = downloadSignal.getStore(),
  ): Promise<T> {
    if (signal?.aborted || accessRevoked()) return Promise.reject(new JobCancelledError());
    const waiting = this.pending >= this.concurrency || (gate && !gate.ready());
    if (waiting && this.waitingFull()) return Promise.reject(new MediaQueueFullError());

    const chatId = commandChat.getStore() ?? "";
    const running = this.pending;
    // p-queue checks AbortSignal only at dequeue. Unlink here so a cancellation
    // releases capacity and settles the caller even if the active task stalls.
    const notify = onQueued ?? waitNotice.getStore();
    const execute = queuedTask(async () => {
      requireAccess();
      return notify ? waitNotice.run(notify, task) : task();
    }, this.stage);
    return new Promise<T>((resolve, reject) => {
      const notice = { waiting: true };
      let deadline: NodeJS.Timeout | undefined;
      const detach = () => {
        clearTimeout(deadline);
        signal?.removeEventListener("abort", abort);
        notice.waiting = false;
      };
      const run = async () => {
        detach();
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
      const cancel = () => {
        if (!this.queue.remove(chatId, run)) return false;
        detach();
        reject(new JobCancelledError());
        return true;
      };
      const ticket = register(cancel);
      const abort = () => { if (cancel()) ticket?.finish(); };
      signal?.addEventListener("abort", abort, { once: true });
      if (waiting && gate) {
        deadline = setTimeout(() => {
          if (!this.queue.remove(chatId, run)) return;
          detach();
          ticket?.finish();
          reject(new MediaWaitExpired());
        }, gate.maxWaitMs);
        deadline.unref();
      }
      const onPosition = waiting && notify
        ? (waiting: number) => {
            // Never wait on WhatsApp or reject a job because its notice failed.
            const ahead = running + waiting;
            void queueNotice.run(notice, () => outsideCommandPerf(() => Promise.resolve()
              .then(() => ticket ? notify(ahead, ticket.id) : notify(ahead))
              .catch(() => {})));
          }
        : undefined;
      this.queue.enqueue(run, { chatId, onPosition, ready: gate?.ready });
      this.pump();
    });
  }

  pump(): void {
    while (this.running < this.concurrency) {
      const run = this.queue.dequeue();
      if (!run) break;
      this.running++;
      void run();
    }
  }
}
