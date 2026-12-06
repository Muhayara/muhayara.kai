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

const loopHistogram = monitorEventLoopDelay({ resolution: 20 });
loopHistogram.enable();

export async function measureEventLoopLagMs(): Promise<number> {
  const meanNs = loopHistogram.mean;
  if (Number.isFinite(meanNs) && meanNs > 0) {
    const lagMs = Math.max(0, meanNs / 1e6 - 20);
    return Number(lagMs.toFixed(2));
  }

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
  const eventLoopLagMs = await measureEventLoopLagMs();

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
