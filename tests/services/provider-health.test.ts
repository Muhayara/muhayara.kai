import { ProviderMetrics, providerFormat, providerDelivered, providerUrl } from "../../src/services/downloader/provider-metrics.js";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderHealth, retryDelay } from "../../src/services/downloader/provider-health.js";
import { JereXdKeyPool } from "../../src/services/downloader/jerexd-client.js";
import { downloadTwitterMedia } from "../../src/services/downloader/providers/x.js";
import * as urls from "../../src/services/downloader/url-guard.js";
import * as runner from "../../src/services/downloader/ytdlp-runner.js";
import { downloadYoutubeMedia } from "../../src/services/downloader/providers/youtube.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("respects Retry-After dates and seconds, even when every key is paused", async () => {
  let now = Date.UTC(2026, 10, 5);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  expect(retryDelay(new Date(now + 95000).toUTCString())).toBe(95000);
  expect(retryDelay("bad")).toBe(60000);
  const pool = new JereXdKeyPool(["fixture1", "fixture2"]);
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "180" } }))
    .mockResolvedValueOnce(Response.json({ statusCode: 429 }, { headers: { "Retry-After": "90" } }))
    .mockResolvedValueOnce(Response.json({ status: true }));
  vi.stubGlobal("fetch", fetch);
  const request = () => pool.requestJson({ path: "/api/downloader/instagram" });
  await expect(request()).rejects.toThrow("429");
  now += 89_999;
  await expect(request()).rejects.toThrow("masa tunggu");
  expect(fetch).toHaveBeenCalledTimes(2);
  now += 1;
  expect((await request()).meta.keyIndex).toBe(2);
});

it("cancels a stalled lookup, skips it during cooldown and resumes after expiry", async () => {
  const health = new ProviderHealth();
  const hanging = vi.fn((signal: AbortSignal) => new Promise<Response>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  await expect(health.json("primary", 20, hanging)).rejects.toHaveProperty("name", "TimeoutError");
  await expect(health.json("primary", 20, hanging)).rejects.toThrow("masa tunggu");
  expect(hanging).toHaveBeenCalledTimes(1);
  const good = async () => Response.json({ ok: true });
  expect(await health.json("backup", 1000, good)).toEqual({ ok: true });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31000);
  expect(await health.json("primary", 1000, good)).toEqual({ ok: true });
});

it("skips a rate limited FX endpoint across links without suppressing VX or another bot", async () => {
  const health = new ProviderHealth();
  const fetch = vi.fn(async (url: string) => url.includes("api.fx")
    ? new Response(null, { status: 429 })
    : Response.json({ media_extended: [{ type: "image", url: "https://media.example/test.jpg" }] }));
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(urls, "streamHttpDownload").mockResolvedValue(true);
  vi.spyOn(runner, "hasSystemBinary").mockReturnValue(false);
  for (const [i, instance] of [health, health, new ProviderHealth()].entries()) {
    const result = await downloadTwitterMedia({
      health: instance, url: "https://x.com/demo/status/" + (i + 1), jobDir: os.tmpdir(), maxBytes: 10000,
    });
    expect(result.files).toHaveLength(1);
  }
  expect(fetch.mock.calls.map(([url]) => new URL(url).hostname.split(".")[1]))
    .toEqual(["fxtwitter", "vxtwitter", "vxtwitter", "fxtwitter", "vxtwitter"]);
});

it("moves YouTube directly to the API after a 429, without repeating a rate limited route", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wa-yt-adapt-"));
  try {
    const pool = new JereXdKeyPool(["fixture"]);
    const local = vi.spyOn(runner, "runYtDlp").mockResolvedValue({
      code: 1, timedOut: false, stdout: "", stderr: "HTTP Error 429: Too Many Requests",
    });
    const api = vi.spyOn(pool, "fetchYoutubeMp4").mockResolvedValue({ items: [], meta: null });
    for (let i = 0; i < 2; i++) {
      const result = await downloadYoutubeMedia({
        url: "https://youtu.be/abcdef12345", quality: "720", jerexdPool: pool,
        jobDir: tmp, cookiesDir: tmp, maxWhatsappBytes: 1000000,
      });
      expect(result.errors[0]).toContain("429");
    }
    expect(local).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledTimes(2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("promotes a slower delivered route over fast empty metadata only after five results, without fanout", async () => {
  const metrics = new ProviderMetrics();
  const health = new ProviderHealth();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const order: string[] = [];
  let active = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    expect(active++).toBe(0);
    const fx = url.includes("api.fx");
    order.push(fx ? "fx" : "vx");
    await Promise.resolve();
    now += fx ? 5 : 45;
    active--;
    return Response.json(fx ? {} : { media_extended: [{ type: "image", url: "https://media.example/test.jpg" }] });
  }));
  vi.spyOn(urls, "streamHttpDownload").mockImplementation(async () => { providerUrl(); return true; });
  const request = async () => {
    const result = await metrics.run("x", async () => {
      const { files } = await downloadTwitterMedia({
        health, url: "https://x.com/demo/status/123", jobDir: os.tmpdir(), maxBytes: 10000,
      });
      providerFormat()(files[0]);
      return files[0];
    });
    expect(result).toBeDefined();
    providerDelivered(result, true);
  };
  for (let i = 0; i < 5; i++) await request();
  expect(order).toEqual(Array(5).fill(["fx", "vx"]).flat());
  order.length = 0;
  await request();
  expect(order).toEqual(["vx"]);
  expect(metrics.report(health, [])).toContain("6/6/6/6");
  expect(new ProviderMetrics().rank("x", ["fx","vx"], k => k)).toEqual(["fx","vx"]);
});
