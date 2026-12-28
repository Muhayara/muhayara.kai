import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

export interface SystemSnapshot {
  readonly hostname: string;
  readonly osPretty: string;
  readonly kernel: string;
  readonly cpuModel: string;
  readonly cpuCores: number;
  readonly cpuSpeedMhz: number;
  readonly loadAvg: readonly [number, number, number];
  readonly totalMemBytes: number;
  readonly usedMemBytes: number;
  readonly freeMemBytes: number;
  readonly usedMemPercent: number;
  readonly deviceUptimeMs: number;
  readonly batteryStatus: string;
  readonly eventLoopLagMs: number;
  readonly processCpuPercent?: number;
  readonly botCpuUserSec: number;
  readonly botCpuSystemSec: number;
  readonly botRssBytes: number;
  readonly botHeapUsedBytes: number;
  readonly botHeapTotalBytes: number;
  readonly pid: number;
  readonly nodeVersion: string;
  readonly platformArch: string;
}

let cachedDistroName: string | null = null;

function getLinuxDistroName(): string {
  if (cachedDistroName !== null) {
    return cachedDistroName;
  }
  try {
    const raw = fs.readFileSync("/etc/os-release", "utf8");
    for (const line of raw.split("\n")) {
      if (line.startsWith("PRETTY_NAME=")) {
        const val = line.slice("PRETTY_NAME=".length).trim().replace(/^["']|["']$/g, "");
        if (val) {
          cachedDistroName = val;
          return val;
        }
      }
    }
  } catch {
    // Ignore on systems without /etc/os-release
  }
  cachedDistroName = os.type();
  return cachedDistroName;
}

function readTrimmedFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
}

export function readBatteryStatus(): string {
  const powerSupplyDir = "/sys/class/power_supply";
  try {
    if (!fs.existsSync(powerSupplyDir)) {
      return "Tidak terdeteksi (Desktop/AC)";
    }
    const entries = fs.readdirSync(powerSupplyDir);
    // Mendukung laptop Linux (BAT0/BAT1) maupun Android Linux/chroot (battery/bms)
    const batDirName = entries.find(
      (name) => /^BAT\d*$/i.test(name) || name.toLowerCase() === "battery",
    );
    if (!batDirName) {
      return "Tidak ada baterai (AC Power)";
    }
    const base = path.join(powerSupplyDir, batDirName);
    const capRaw = readTrimmedFile(path.join(base, "capacity"));
    const statusRaw = readTrimmedFile(path.join(base, "status"));
    if (capRaw && /^\d+$/.test(capRaw)) {
      const pct = `${capRaw}%`;
      return statusRaw ? `${pct} (${statusRaw})` : pct;
    }
  } catch {
    // Ignore permission errors in restricted chroots
  }
  return "Tidak terdeteksi";
}

const resolution = 20;
const loopHistogram = monitorEventLoopDelay({ resolution });
type Reading = { at: number; cpuUs: number; count: number; meanNs: number };

// Completed one-second buckets, plus the live histogram. Readers never reset
// one another's measurements. Time is monotonic even if the wall clock changes.
export class RuntimeWindow {
  private readonly samples: Reading[] = [];

  push(sample: Reading) {
    this.samples.push(sample);
    while (this.samples.length > 61 || this.samples[0]!.at < sample.at - 60_000) this.samples.shift();
  }

  read(live: Reading, cores: number) {
    let baseline: Reading | undefined;
    let count = 0;
    let sumNs = 0;
    for (const row of [...this.samples, live]) {
      const age = live.at - row.at;
      if (age < 0 || age > 60_000) continue;
      baseline ??= row;
      if (age < 60_000 && row.count && Number.isFinite(row.meanNs)) {
        count += row.count;
        sumNs += row.meanNs * row.count;
      }
    }
    const elapsed = baseline ? live.at - baseline.at : 0;
    return {
      lagMs: count ? Math.max(0, sumNs / count / 1e6 - resolution) : undefined,
      // CPU as a share of available cores. Ignore very short startup spikes.
      cpuPercent: baseline && elapsed >= 5_000
        ? (live.cpuUs - baseline.cpuUs) / (elapsed * 10 * Math.max(1, cores)) : undefined,
    };
  }
}

let runtime: RuntimeWindow | undefined;
let sampler: NodeJS.Timeout | undefined;

function reading(): Reading {
  const cpu = process.cpuUsage();
  return { at: performance.now(), cpuUs: cpu.user + cpu.system, count: loopHistogram.count, meanNs: loopHistogram.mean };
}

export function startRuntimeMonitor() {
  if (sampler) return;
  const window = new RuntimeWindow();
  runtime = window;
  loopHistogram.reset();
  loopHistogram.enable();
  window.push(reading());
  sampler = setInterval(() => {
    window.push(reading());
    loopHistogram.reset();
  }, 1000);
  sampler.unref();
}

export function stopRuntimeMonitor() {
  clearInterval(sampler);
  sampler = undefined;
  runtime = undefined;
  loopHistogram.disable();
}

export function recentRuntime() {
  return runtime?.read(reading(), os.availableParallelism());
}

export async function measureEventLoopLagMs(metrics = recentRuntime()): Promise<number> {
  if (metrics?.lagMs !== undefined) return Number(metrics.lagMs.toFixed(2));

  // Fallback instan saat baru menyala (sebelum sampel histogram terkumpul)
  const start = performance.now();
  await new Promise<void>((resolve) => setImmediate(resolve));
  return Number(Math.max(0.01, performance.now() - start).toFixed(2));
}

export async function collectSystemSnapshot(): Promise<SystemSnapshot> {
  const cpus = os.cpus();
  const firstCpu = cpus[0];
  const cpuModel = firstCpu?.model?.trim() || `Generic ${os.arch()} CPU`;
  const cpuCores = cpus.length > 0 ? cpus.length : os.availableParallelism();
  const cpuSpeedMhz = firstCpu?.speed ?? 0;

  const rawLoad = os.loadavg();
  const loadAvg: readonly [number, number, number] = [
    rawLoad[0] ?? 0,
    rawLoad[1] ?? 0,
    rawLoad[2] ?? 0,
  ];

  const totalMemBytes = os.totalmem();
  const freeMemBytes = os.freemem();
  const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes);
  const usedMemPercent =
    totalMemBytes > 0 ? Math.round((usedMemBytes / totalMemBytes) * 100) : 0;

  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  const metrics = recentRuntime();
  const eventLoopLagMs = await measureEventLoopLagMs(metrics);

  return {
    hostname: os.hostname(),
    osPretty: getLinuxDistroName(),
    kernel: `${os.type()} ${os.release()}`,
    cpuModel,
    cpuCores,
    cpuSpeedMhz,
    loadAvg,
    totalMemBytes,
    usedMemBytes,
    freeMemBytes,
    usedMemPercent,
    deviceUptimeMs: os.uptime() * 1000,
    batteryStatus: readBatteryStatus(),
    eventLoopLagMs,
    processCpuPercent: metrics?.cpuPercent,
    botCpuUserSec: Number((cpu.user / 1e6).toFixed(2)),
    botCpuSystemSec: Number((cpu.system / 1e6).toFixed(2)),
    botRssBytes: mem.rss,
    botHeapUsedBytes: mem.heapUsed,
    botHeapTotalBytes: mem.heapTotal,
    pid: process.pid,
    nodeVersion: process.version,
    platformArch: `${process.platform}/${process.arch}`,
  };
}
