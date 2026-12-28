import { parseHostMemory, activeServiceBytes, hostMemory } from "../../src/utils/memory.js";
import { AdaptiveResourceGuard, memoryPressure } from "../../src/services/health/resource-guard.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, expect, it, vi } from "vitest";
import type { AppEnv } from "../../src/config/env.js";
import type { BotContext, InboundMediaDescriptor } from "../../src/core/types.js";
import { deliverFiles } from "../../src/commands/downloader/shared.js";
import { CommandJobs, JobCancelledError } from "../../src/services/command-jobs.js";
import { MediaJobQueue } from "../../src/services/media-job-queue.js";
import type { DownloaderService } from "../../src/services/downloader/downloader-service.js";
import { normalizeDownloadedFilesForWhatsApp as normalize } from "../../src/services/downloader/media-normalizer.js";
import { ResourceMonitor } from "../../src/services/health/resources.js";
import { computeQueue, serviceMemory } from "../../src/services/media/resources.js";

const dirs: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resource-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("reads service memory including descendants and tolerates an unlimited or absent cgroup", () => {
  const dir = temp();
  expect(serviceMemory(dir, "0::/")).toBeUndefined();
  for (const [key, value] of Object.entries({ current: "512", max: "max", peak: "800", events: "oom 2\noom_kill 1",
    stat: "inactive_file 64", "swap.current": "100" })) fs.writeFileSync(path.join(dir, "memory." + key), value);
  expect(serviceMemory(dir, "0::/")).toMatchObject({ current: 512, limit: undefined, swap: 100, oom: "1", peak: 800, inactive: 64 });
});

it("caches missing tools, reports optional keys without values and leaves text alone", async () => {
  const run = vi.fn(async () => "");
  const guard = new AdaptiveResourceGuard();
  guard.observe({host: 20, service: 80, cpu: 2, lag: 0});
  const monitor = new ResourceMonitor({ groqApiKey: "hiddenValue" } as AppEnv, run, guard.snapshot);
  const media = { kind: "video" } as InboundMediaDescriptor;
  expect(await monitor.check("ping", [], media)).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  await Promise.all(["pdf", "compresspdf"].map(async name => {
    expect(await monitor.check(name, ["api"], media)).toContain("pikepdf");
  }));
  expect(run).toHaveBeenCalledOnce();
  expect(await monitor.check("ssoundc", [], media)).toContain("FFmpeg");
  expect(await monitor.check("transcribe", [], media)).toContain("FFmpeg");
  expect(await monitor.check("dl", ["link"])).toContain("FFprobe");
  const report = await monitor.report([{ name: "Media", running: 1, queued: 3 }]);
  expect(report).toContain("Media 1/3");
  expect(report).toContain("Resource Guard • Tinggi (RAM layanan)");
  expect(report).toContain("Groq ✓");
  expect(report).not.toContain("hiddenValue");
});

it("shares the heavy slot, allows re-entry and only exposes the nested waiting ticket", async () => {
  const jobs = new CommandJobs();
  let release!: () => void;
  const active = computeQueue.add(async () => computeQueue.add(() => new Promise<void>(done => { release = done; })));
  const work = vi.fn(async () => {});
  const job = jobs.run("mine", ".dl", () => new MediaJobQueue(1).add(() => computeQueue.add(work)));
  try {
    const list = jobs.list("mine");
    expect(list).toHaveLength(1);
    expect(list[0]?.waiting).toBe(true);
    expect(jobs.cancel("other", list[0]!.id)).toBe("missing");
    expect(jobs.cancel("mine", list[0]!.id)).toBe("cancelled");
    await expect(job).rejects.toBeInstanceOf(JobCancelledError);
    expect(work).not.toHaveBeenCalled();
  } finally { release(); await active; }
});

it("drops truncated JPEG files while retaining other photos", async () => {
  const jobDir = temp();
  const bytes = await sharp({create:{width:500,height:500,channels:3,background:"red"}}).jpeg().toBuffer();
  const files = [bytes.subarray(0, 200), bytes.subarray(0, -90), bytes].map((data, i) => {
    const filePath = path.join(jobDir, i + ".jpg");
    fs.writeFileSync(filePath, data);
    return { filePath, kind: "image" as const };
  });
  const result = await normalize({ files, jobDir, maxBytes: 500_000 });
  expect(result.files.map(file => file.filePath)).toEqual([files[2]!.filePath]);
  expect(result.droppedReasons).toHaveLength(2);
});

it.each(["timeout", "oversize"])("delivers VP9 only as a document on %s", async mode => {
  const jobDir = temp();
  const filePath = path.join(jobDir, "source.webm");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=d=1:size=320x240:rate=12",
    "-c:v","libvpx-vp9","-threads","1","-b:v","25k",filePath]);
  const size = fs.statSync(filePath).size;
  const timer = setTimeout;
  if (mode === "timeout") vi.stubGlobal("setTimeout", (fn: () => void, ms: number) => timer(fn, ms === 120_000 ? 1 : ms));
  const result = await normalize({ files: [{ filePath, kind: "video" }], jobDir, maxBytes: mode === "timeout" ? 10_000_000 : size });
  expect(result.files[0]).toMatchObject({ filePath, documentMime: "video/webm" });
  expect(fs.readdirSync(jobDir)).toEqual(["source.webm"]);
  const sendMedia = vi.fn(async () => "sent");
  await deliverFiles({sendMedia} as unknown as BotContext, {recordDelivery: vi.fn()} as unknown as DownloaderService, "yt", result.files);
  expect(sendMedia).toHaveBeenCalledWith(expect.objectContaining({kind:"document", filePath}), {requireAck:true});
});

it("distinguishes pull, fresh build, restart and same-commit rebuild", async () => {
  const { describeVersion } = await import("../../src/services/health/version.js");
  const a = { id: "first", commit: "a".repeat(40), builtAt: "2026-01-01" };
  const b = { ...a, id: "second", commit: "b".repeat(40) };
  const pull = describeVersion(b.commit, a, a, a.commit);
  expect(pull).toContain("pnpm build");
  expect(pull).not.toContain("Restart");
  const compiled = describeVersion(b.commit, b, a, a.commit);
  expect(compiled).toContain("Restart");
  expect(compiled).not.toContain("pnpm build");
  expect(describeVersion(b.commit, b, b, b.commit)).not.toContain("⚠");
  expect(describeVersion(b.commit, { ...b, id: "new" }, b)).toContain("Restart");
  expect(describeVersion()).toContain("tidak tersedia");
});

it("uses available host RAM and active cgroup memory, tolerating missing limits", () => {
  const info = "MemTotal:  1000 kB\nMemFree: 2 kB\nMemAvailable:  400 kB";
  expect(memoryPressure(info, {current: 700, inactive: 124, limit: 768})).toEqual({host:60,service:75});
  // 16 GiB laptop at 87.5% usage still has 2 GiB available.
  const laptop = "MemTotal: 16777216 kB\nMemAvailable: 2097152 kB";
  expect(memoryPressure(laptop, {current: 475, inactive: 0, limit: 768})).toMatchObject({host:0});
  expect(memoryPressure(laptop, {current: 576, inactive: 0, limit: 768}).service).toBe(75);
  expect(memoryPressure(laptop.replace("2097152", "393216"), undefined).host).toBe(75);
  expect(memoryPressure(info, undefined)).toEqual({host:60,service:0});
  expect(memoryPressure("", {current: 700, inactive: 0}).host).toBeGreaterThanOrEqual(0);
});

it("escalates immediately and requires three healthier samples per recovery step", () => {
  const log = vi.fn(), guard = new AdaptiveResourceGuard(log);
  const healthy = {host:59, service:59, cpu:74, lag:29};
  guard.observe(healthy);
  expect(guard.snapshot()).toMatchObject({slots:6,level:"Normal"});
  guard.observe({...healthy,cpu:75});
  expect(guard.snapshot()).toMatchObject({slots:3,reason:"CPU"});
  guard.observe({...healthy,lag:100});
  expect(guard.snapshot()).toMatchObject({slots:0,level:"Tinggi",reason:"Event loop"});
  guard.observe({...healthy,service:90});
  expect(guard.snapshot()).toMatchObject({slots:0,level:"Kritis",reason:"RAM layanan"});
  guard.observe(healthy);
  guard.observe(healthy);
  guard.observe({...healthy,host:91});
  for (const level of ["Tinggi","Sedang","Normal"]) {
    guard.observe(healthy);
    guard.observe(healthy);
    expect(guard.snapshot().level).not.toBe(level);
    guard.observe(healthy);
    expect(guard.snapshot().level).toBe(level);
  }
  expect(log).toHaveBeenCalledTimes(6);
});

it("samples immediately, keeps one timer and stops on shutdown", () => {
  vi.useFakeTimers();
  const guard = new AdaptiveResourceGuard();
  const observe = vi.spyOn(guard,"observe");
  try {
    guard.start();
    guard.start();
    vi.advanceTimersByTime(10000);
    guard.stop();
    vi.advanceTimersByTime(5000);
    expect(observe).toHaveBeenCalledTimes(3);
  } finally { guard.stop(); vi.useRealTimers(); }
});

it("probes attachments for PDF starts and scopes draft controls to their command", async () => {
  const probe = vi.fn(async () => "");
  const monitor = new ResourceMonitor({} as AppEnv, probe);
  const image = {kind:"image", mimetype:"image/jpeg"} as InboundMediaDescriptor;
  for (const name of ["pdf","mergepdf"]) {
    expect(await monitor.check(name,["mulai"])).toBeUndefined();
    for (const option of ["status","batal"]) expect(await monitor.check(name,[option],image)).toBeUndefined();
  }
  expect(await monitor.check("yt",["0"],image)).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
  for (const name of ["pdf","mergepdf"]) {
    for (const option of ["mulai","tambah","selesai"])
      expect(await monitor.check(name,[option],image)).toContain("pikepdf");
  }
  expect(probe).toHaveBeenCalledOnce();
  for (const option of ["mulai","batal","status"]) {
    expect(await monitor.check("tomp3",[option],image)).toContain("FFmpeg");
    expect(await monitor.check("transcribe",[option],image)).toContain("Groq");
  }
});

it("uses available RAM and matching swap units, clamping inconsistent service samples", () => {
  const input="MemTotal: 1000 kB\nMemFree: 10 kB\nMemAvailable: 400 kB\nSwapTotal: 100 kB\nSwapFree: 70 kB";
  expect(parseHostMemory(input)).toEqual({total:1024000,available:409600,used:614400,swap:{total:102400,used:30720}});
  expect(parseHostMemory(input.replace("70 kB","130 kB")).swap).toBeNull();
  expect(parseHostMemory("MemTotal: 1 kB\nMemAvailable: 2 kB").total).toBe(os.totalmem());
  expect(activeServiceBytes({current:5,inactive:8})).toBe(0);
  expect(hostMemory()).toBe(hostMemory());
});
