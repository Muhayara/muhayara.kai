import { readFileSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";
import { recentRuntime } from "../../utils/system-info.js";
import { serviceMemory } from "../media/resources.js";

const levels = ["Normal", "Sedang", "Tinggi", "Kritis"] as const;
const slots = [6, 3, 0, 0] as const;
type Reason = "RAM host" | "RAM layanan" | "CPU" | "Event loop" | "Pemulihan" | "Stabil";
type Pressure = { host: number; service: number; cpu: number; lag: number };

// On larger machines, 80% usage can still leave several GiB free. Keep the
// same free-space thresholds as a 1.5 GiB host, independently per boundary.
function pressure(total: number, available: number) {
  const budget = Math.min(total, 1536 * 1024 * 1024);
  return 100 * Math.max(0, budget - available) / budget;
}

export function memoryPressure(meminfo: string, service: { current: number; inactive: number; limit?: number } | undefined) {
  const total = Number(meminfo.match(/^MemTotal:\s+(\d+)/m)?.[1]);
  const available = Number(meminfo.match(/^MemAvailable:\s+(\d+)/m)?.[1]);
  return {
    host: total > 0 && Number.isFinite(available) ? pressure(total * 1024, available * 1024)
      : pressure(totalmem(), freemem()),
    service: service?.limit ? pressure(service.limit, service.limit - service.current + service.inactive) : 0,
  };
}

// Sample outside the command path. Host ticks include ffmpeg and other services.
function sampler() {
  let previous: { idle: number; total: number } | undefined;
  return (): Pressure => {
    let meminfo = "";
    try { meminfo = readFileSync("/proc/meminfo", "utf8"); } catch { /* portable fallback */ }
    const runtime = recentRuntime();
    let idle = 0, total = 0;
    for (const { times } of cpus()) {
      idle += times.idle;
      total += times.idle + times.user + times.nice + times.sys + times.irq;
    }
    const hostCpu = previous && total > previous.total
      ? 100 * (1 - (idle - previous.idle) / (total - previous.total)) : 0;
    previous = { idle, total };
    return { ...memoryPressure(meminfo, serviceMemory()), cpu: Math.max(hostCpu, runtime?.cpuPercent ?? 0),
      lag: runtime?.lagMs ?? 0 };
  };
}

export class AdaptiveResourceGuard {
  private severity: 0 | 1 | 2 | 3 = 0;
  private reason: Reason = "Stabil";
  private recovering = 0;
  private timer?: NodeJS.Timeout;
  private readonly sample = sampler();
  private changes = 0;
  running = 0;
  limited = 0;
  onChange?: () => void;

  constructor(private readonly log?: (snapshot: GuardSnapshot) => void) {}

  get critical() { return this.severity === 3; }
  readonly ready = () => this.running < slots[this.severity];

  readonly snapshot = () => ({
    level: levels[this.severity], reason: this.reason, slots: slots[this.severity],
    running: this.running, limited: this.limited, changes: this.changes,
  });

  observe({host, service, cpu, lag}: Pressure) {
    const ram = Math.max(host, service);
    const memory = ram >= 90 ? 3 : ram >= 75 ? 2 : ram >= 60 ? 1 : 0;
    const processor = cpu >= 95 ? 2 : cpu >= 75 ? 1 : 0;
    const delay = lag >= 100 ? 2 : lag >= 30 ? 1 : 0;
    const target = Math.max(memory, processor, delay) as 0 | 1 | 2 | 3;
    const reason = !target ? "Stabil" : target === memory ? (service >= host ? "RAM layanan" : "RAM host")
      : target === delay ? "Event loop" : "CPU";

    const before = this.severity;
    if (target < before) {
      if (++this.recovering < 3) return;
      this.severity = before === 3 ? 2 : before === 2 ? 1 : 0;
    } else {
      this.severity = target;
    }
    this.recovering = 0;
    this.reason = this.severity === target ? reason : "Pemulihan";
    if (this.severity !== before) {
      this.changes++;
      this.log?.(this.snapshot());
      this.onChange?.();
    }
  }

  start() {
    if (this.timer) return;
    const tick = () => this.observe(this.sample());
    tick();
    this.timer = setInterval(tick, 5000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

export type GuardSnapshot = ReturnType<AdaptiveResourceGuard["snapshot"]>;
