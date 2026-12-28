import { afterEach, expect, it, vi } from "vitest";
import { ProviderMetrics, beginProvider, measuredYtDlp, supplementOnly } from "../../src/services/downloader/provider-metrics.js";
import { ProviderHealth } from "../../src/services/downloader/provider-health.js";
import { JereXdKeyPool } from "../../src/services/downloader/jerexd-client.js";
import * as runner from "../../src/services/downloader/ytdlp-runner.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("counts real key attempts, redacts inputs and expires cooldown without probing", async () => {
  const metrics = new ProviderMetrics();
  const pool = new JereXdKeyPool(["fixture1", "fixture2"]);
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "80" } }))
    .mockResolvedValueOnce(Response.json({ status: true }));
  vi.stubGlobal("fetch", fetch);
  const report = () => metrics.report(pool.health, pool.cooldowns());
  expect(report()).toContain("Belum ada");
  await metrics.run("ig", () => pool.requestJson({ path: "/api/downloader/instagram", query: { url: "fixture" } }));
  expect(report()).toContain("2/1 (1× 429) · 1 · —");
  expect(report()).toContain("1 akun, terdekat 80 dtk");
  expect(metrics.snapshot(pool.health, pool.cooldowns(), pool.size)[0]?.cooldown).toBe(0);
  expect(metrics.snapshot(pool.health, [46000,65000], pool.size)[0]).toMatchObject({
    cooldown:46000, causes:[{code:"http_429",count:1}],
  });
  expect(report()).not.toMatch(/fixture|apikey|https/);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 81000);
  expect(report()).not.toContain("Cooldown JereXD");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("isolates concurrent lookups and counts skipped routes only as fallback triggers", async () => {
  const metrics = new ProviderMetrics();
  const health = new ProviderHealth();
  const stalled = vi.fn(async () => { throw new DOMException("fixture", "TimeoutError"); });
  const good = async () => Response.json({ ok: true });
  const run = () => metrics.run("x", async () => {
    await health.json("fx", 1000, stalled).catch(() => health.json("vx", 1000, good));
  });
  await Promise.all([run(), metrics.run("tiktok", () => health.json("tikwm", 1000, good))]);
  await run();
  const report = metrics.report(health, []);
  expect(report).toMatch(/FxTwitter .*1\/1 \(1× timeout\) · 0 · 30 dtk/);
  expect(report).toMatch(/VxTwitter .*2\/0 · 2 · —/);
  expect(report).toMatch(/TikWM .*1\/0 · 0 · —/);
  expect(stalled).toHaveBeenCalledTimes(1);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31000);
  await metrics.run("x", () => health.json("fx", 1000, good));
  expect(metrics.report(health, [])).toMatch(/FxTwitter .*2\/1 .* · 0 · —/);
});

it("limits history, computes percentiles and hides raw process errors", async () => {
  const metrics = new ProviderMetrics();
  const health = new ProviderHealth();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  for (let i = 0; i <= 100; i++) {
    await metrics.run("x", async () => {
      const finish = beginProvider("fx");
      now += i;
      finish?.(i === 0 ? "fixture" : undefined);
    });
  }
  vi.spyOn(runner, "runYtDlp").mockResolvedValue({ code: 1, timedOut: false, stdout: "", stderr: "HTTP Error 429 https://fixture" });
  await metrics.run("metadata", () => measuredYtDlp("yt-public", ["fixture"]));
  health.pause("yt-rate", 60000);
  const report = metrics.report(health, []);
  expect(report).toContain("FxTwitter · 50/95 · 100/0");
  expect(report).toMatch(/yt-dlp publik .*1\/1 \(1× 429\) · 0 · 60 dtk/);
  expect(report).not.toContain("fixture");
});

it("distinguishes empty responses from supplementary audio requests", async () => {
  const metrics = new ProviderMetrics();
  await metrics.run("ig", async () => {
    beginProvider("/api/downloader/instagram")?.();
    beginProvider("/api/downloader/savefromins")?.();
    supplementOnly();
    beginProvider("ig-v1")?.();
  });
  const report = metrics.report(new ProviderHealth(), []);
  expect(report).toMatch(/instagram .*1\/1 \(1× tanpa hasil\)/);
  expect(report).toMatch(/savefromins .*1\/0 · 1/);
  expect(report).toMatch(/Instagram V1 .*1\/0 · 0/);
});
