import PQueue, { type QueueAddOptions } from "p-queue";

interface ChatOptions extends QueueAddOptions {
  chatId: string;
  ready?: () => boolean;
  onPosition?: (waitingAhead: number) => void;
}

type Run = () => Promise<unknown>;
type Job = { id?: string; run: Run; entered: number; ready?: () => boolean };

// Map insertion order is the turn order. Move the last chat to the back
// when selecting, so a new chat can go next even during a long burst.
class Turns {
  readonly chats = new Map<string, Job[]>();
  private lastChat?: string;

  take(ignoreGate = false): Job | undefined {
    if (this.lastChat !== undefined && this.chats.size > 1) {
      const previous = this.chats.get(this.lastChat);
      if (previous) {
        this.chats.delete(this.lastChat);
        this.chats.set(this.lastChat, previous);
      }
    }
    for (const [chatId, jobs] of this.chats) {
      // A paused transcode must not block a light request, even in the same chat.
      const index = ignoreGate ? 0 : jobs.findIndex(job => !job.ready || job.ready());
      if (index < 0) continue;
      this.lastChat = chatId;
      const job = jobs.splice(index, 1)[0];
      if (!jobs.length) this.chats.delete(chatId);
      return job;
    }
    return undefined;
  }

  // Only bounded media queues request a snapshot. Later arrivals can change it.
  position(target: Job): number {
    const copy = new Turns();
    copy.lastChat = this.lastChat;
    for (const [chatId, jobs] of this.chats) copy.chats.set(chatId, [...jobs]);
    let ahead = 0;
    while (copy.chats.size && copy.take(true) !== target) ahead++;
    return ahead;
  }
}

// p-queue handles concurrency, interval limits and completion. Each priority
// gets its own rotation so reactions never change the turn for replies.
export class ChatRotation {
  private readonly levels = new Map<number, Turns>();
  size = 0;

  get oldestMs() {
    if (!this.size) return 0;
    const now = performance.now();
    let since = now;
    // FIFO within each priority and chat. Rotation order need not be age order.
    for (const turns of this.levels.values()) {
      for (const jobs of turns.chats.values()) since = Math.min(since, jobs[0]!.entered);
    }
    return Math.floor(now-since);
  }

  enqueue(run: Run, options: Partial<ChatOptions> = {}): void {
    const { chatId = "", priority = 0, id, onPosition } = options;
    let turns = this.levels.get(priority);
    if (!turns) {
      turns = new Turns();
      this.levels.set(priority, turns);
    }
    const job = { run, id, ready: options.ready, entered: performance.now() };
    const jobs = turns.chats.get(chatId);
    if (jobs) jobs.push(job);
    else turns.chats.set(chatId, [job]);
    this.size++;
    onPosition?.(turns.position(job));
  }

  dequeue(): Run | undefined {
    let highest = -Infinity;
    for (const [priority, turns] of this.levels) {
      if (turns.chats.size && priority > highest) highest = priority;
    }
    const job = this.levels.get(highest)?.take();
    if (job) this.size--;
    return job?.run;
  }

  filter(options: Partial<ChatOptions>): Run[] {
    const result: Run[] = [];
    for (const [priority, turns] of this.levels) {
      if (options.priority !== undefined && priority !== options.priority) continue;
      for (const [chatId, jobs] of turns.chats) {
        if (options.chatId === undefined || chatId === options.chatId) {
          for (const job of jobs) result.push(job.run);
        }
      }
    }
    return result;
  }

  remove(chatId: string, run: Run, priority = 0): boolean {
    const turns = this.levels.get(priority);
    const jobs = turns?.chats.get(chatId);
    if (!turns || !jobs) return false;
    const index = jobs.findIndex(job => job.run === run);
    if (index < 0) return false;
    jobs.splice(index, 1);
    if (!jobs.length) turns.chats.delete(chatId);
    this.size--;
    return true;
  }

  setPriority(id: string, priority: number): void {
    for (const [level, turns] of this.levels) {
      for (const [chatId, jobs] of turns.chats) {
        const index = jobs.findIndex((job) => job.id === id);
        if (index < 0) continue;
        const run = jobs[index]!.run;
        this.remove(chatId, run, level);
        this.enqueue(run, { id, priority, chatId });
        return;
      }
    }
    throw new ReferenceError("Pekerjaan tidak ditemukan.");
  }
}

export class ChatQueue extends PQueue<ChatRotation, ChatOptions> {
  private readonly current: () => ChatRotation;
  get oldestMs() { return this.current().oldestMs; }

  constructor(options: { concurrency: number; interval?: number; intervalCap?: number }) {
    // PQueue owns the rotation and replaces it on clear().
    let current: ChatRotation;
    super({ ...options, queueClass: class extends ChatRotation {
      constructor() { super(); current = this; }
    } });
    this.current = () => current;
  }
}
