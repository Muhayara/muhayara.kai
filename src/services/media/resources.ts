import { activeServiceBytes } from "../../utils/memory.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { MediaJobQueue, type QueueWaitListener } from "../media-job-queue.js";
import { LocalMediaError } from "./local-media.js";

const MiB = 1024 * 1024;
function read(path: string) {
  try { return readFileSync(path, "utf8").trim(); } catch { return ""; }
}
function number(path: string) {
  const raw = read(path);
  return /^\d+$/.test(raw) ? Number(raw) : undefined;
}

export function serviceMemory(root = "/sys/fs/cgroup", membership = read("/proc/self/cgroup")) {
  const group = membership.match(/^0::(\/.*)$/m)?.[1];
  if (!group || group.includes("..")) return;
  const dir = join(root, group);
  const current = number(join(dir, "memory.current"));
  if (current === undefined) return;
  return {
    current, inactive: Number(read(join(dir, "memory.stat")).match(/^inactive_file (\d+)$/m)?.[1] ?? 0),
    limit: number(join(dir, "memory.max")), peak: number(join(dir, "memory.peak")),
    swap: number(join(dir, "memory.swap.current")),
    oom: read(join(dir, "memory.events")).match(/^oom_kill (\d+)$/m)?.[1],
  };
}

const group = read("/proc/self/cgroup");
const memory = serviceMemory(undefined, group);
export const smallHost = Math.min(totalmem(), memory?.limit ?? Infinity) <= 1536 * MiB;
export const maxVideoPixels = smallHost ? 1920 * 1080 : 4096 * 2160;
export function checkVideoSize(width: number, height: number) {
  if (width * height > maxVideoPixels)
    throw new LocalMediaError("Resolusi video terlalu besar untuk diproses di server ini. Coba video hingga 1080p.");
}

// One shared slot, with re-entry for PDF validation within an existing local job.
// Network requests must never wait for another queue while holding this slot.
const lease = new AsyncLocalStorage<{ active: boolean }>();
class ComputeQueue extends MediaJobQueue {
  override add<T>(task: () => Promise<T>, onQueued?: QueueWaitListener): Promise<T> {
    if (lease.getStore()?.active) return task();
    return super.add(async () => {
      if (smallHost) {
        const usage = serviceMemory(undefined, group);
        if (usage?.limit && usage.limit - activeServiceBytes(usage) < 160 * MiB)
          throw new LocalMediaError("Memori server sedang penuh. Coba lagi setelah pekerjaan lain selesai.");
      }
      const held = { active: true };
      try { return await lease.run(held, task); }
      finally { held.active = false; }
    }, onQueued);
  }
}
export const computeQueue = new ComputeQueue(1, 5, "media");
