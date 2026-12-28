import { readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";

export function parseHostMemory(text: string) {
  const total = Number(/^MemTotal:\s+(\d+)/m.exec(text)?.[1]) * 1024;
  const available = Number(/^MemAvailable:\s+(\d+)/m.exec(text)?.[1]) * 1024;
  const swapTotal = Number(/^SwapTotal:\s+(\d+)/m.exec(text)?.[1]) * 1024;
  const swapFree = Number(/^SwapFree:\s+(\d+)/m.exec(text)?.[1]) * 1024;
  const swap = Number.isSafeInteger(swapTotal) && swapFree <= swapTotal
    ? { total: swapTotal, used: swapTotal - swapFree } : null;
  if (Number.isSafeInteger(total) && total > 0 && available <= total)
    return { total, available, used: total - available, swap };
  // Fall back as a pair, never combine a Linux value with a different OS sample.
  const capacity = totalmem();
  const free = Math.min(capacity, freemem());
  return { total: capacity, available: free, used: capacity - free, swap };
}

let sample: { at: number; value: ReturnType<typeof parseHostMemory> } | undefined;
export function hostMemory() {
  const at = performance.now();
  if (sample && at >= sample.at && at - sample.at < 1000) return sample.value;
  let text = "";
  if (process.platform === "linux") {
    try { text = readFileSync("/proc/meminfo", "utf8"); } catch { /* OS fallback */ }
  }
  sample = { at, value: parseHostMemory(text) };
  return sample.value;
}

// cgroup files are read separately. Cache counters can briefly exceed current usage.
export function activeServiceBytes(mem: { current: number; inactive: number }) {
  return Math.max(0, mem.current - Math.max(0, mem.inactive));
}
