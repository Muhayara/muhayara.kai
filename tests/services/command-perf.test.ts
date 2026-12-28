import { afterEach, expect, it, vi } from "vitest";
import { CommandPerf, markCommandFailure, markFirstResponse, measure, preparationNotice } from "../../src/services/health/command-perf.js";
import { MediaJobQueue } from "../../src/services/media-job-queue.js";

afterEach(() => { vi.restoreAllMocks(); });

it("uses only recent successful interactive first responses for the five-minute P95", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const perf = new CommandPerf();
  const sample = (name: string, delay: number, fail = false) => perf.track(name, async () => {
    await preparationNotice(async () => markFirstResponse());
    now += delay;
    markFirstResponse();
    if (fail) markCommandFailure();
  });
  await sample("dl", 30_000);
  await sample("info", 9000, true);
  for (let i = 1; i <= 19; i++) await sample("ping", i * 100);
  expect(perf.recentResponseP95Ms()).toBeUndefined();
  await sample("help", 8000);
  expect(perf.recentResponseP95Ms()).toBe(1900);
  now += 300_000;
  expect(perf.recentResponseP95Ms()).toBeUndefined();
  expect(perf.report(".", "ping")).toContain("19 • 0");
});

it("reports nearest-rank P50/P95 for the last 100 commands, counting handled and thrown failures", async () => {
  const perf = new CommandPerf();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  await perf.track("dl", async () => { now += 9999; });
  for (let i = 1; i <= 100; i++) {
    await perf.track("dl", async () => {
      now += i;
      if (i === 10) markCommandFailure();
      if (i === 50) throw new Error("sensitive");
    }).catch(() => {});
  }
  const report = perf.report(".");
  expect(report).toContain("*.dl* 50 ms / 95 ms • 100 • 2");
  expect(report).not.toContain("sensitive");
  expect(perf.report(".", "other")).toContain("Belum ada");
});

it("binds queued work to its own command and ignores late detached events", async () => {
  const perf = new CommandPerf();
  const queue = new MediaJobQueue(1);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const first = perf.track("s", () => queue.add(() => measure("media", () => wait)));
  const second = perf.track("dl", () => queue.add(() => measure("provider", async () => {
    markCommandFailure();
  })));
  release();
  await Promise.all([first, second]);
  expect(perf.report(".", "s")).toContain("Proses media");
  expect(perf.report(".", "s")).not.toContain("Provider");
  expect(perf.report(".", "dl")).toContain("Provider");
  expect(perf.report(".", "dl")).toContain("Antrean");
  expect(perf.report(".", "dl")).toContain("• 1 • 1");
  expect(perf.report(".", "dl")).not.toContain("Proses media");
  let late!: () => void;
  const delayed = new Promise<void>(resolve => { late = resolve; });
  await perf.track("ping", async () => { void measure("send", () => delayed); });
  late();
  await delayed;
  expect(perf.report(".", "ping")).not.toContain("Kirim WhatsApp");
});

it("measures the first answer from intake and excludes the queue notice and later replies", async () => {
  const perf = new CommandPerf();
  let now = 30;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const queue = new MediaJobQueue(1);
  let release!: () => void;
  const busy = queue.add(() => new Promise<void>(resolve => { release = resolve; }));
  await perf.track("dl", async () => {
    const work = queue.add(async () => {
      now = 180;
      markFirstResponse();
      now = 210;
      markFirstResponse();
    }, () => {
      markFirstResponse();
      release();
    });
    await work;
    now = 330;
  }, 10);
  await busy;
  const report = perf.report(".", "dl");
  expect(report).toContain("Balasan pertama sejak pesan masuk · 170 ms / 170 ms (1)");
  expect(report).toContain("*.dl* 300 ms / 300 ms • 1 • 0");
});
