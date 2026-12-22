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
  const monitor = new ResourceMonitor({ groqApiKey: "hiddenValue" } as AppEnv, run);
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
