// Register the whole operation, including work that resumes after a queue slot is released.
export class InFlight {
  private readonly pending = new Set<Promise<unknown>>();

  track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task);
    const finish = () => this.pending.delete(task);
    void task.then(finish, finish);
    return task;
  }

  async idle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}

export async function withinDeadline(task: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
  });
  try { return await Promise.race([task.then(() => true), expired]); }
  finally { clearTimeout(timer); }
}
