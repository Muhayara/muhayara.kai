import { expect, it, vi } from "vitest";
import { YoutubeMetadataQueue } from "../../src/services/downloader/youtube-metadata-queue.js";
import { MediaQueueFullError } from "../../src/services/media-job-queue.js";

const info = { title: "fixture", url: "fixture", options: [], unverified: true } as const;

it("bounds unique lookups while allowing a duplicate through a full queue", async () => {
  const queue = new YoutubeMetadataQueue(2);
  let running = 0;
  let peak = 0;
  const fetch = vi.fn(async () => {
    peak = Math.max(peak, ++running);
    await new Promise<void>(resolve => setImmediate(resolve));
    running--;
    return info;
  });
  const tasks = Array.from({ length: 7 }, (_, i) => queue.lookup(String(i), fetch));
  tasks.push(queue.lookup("6", fetch));
  expect(queue.stats()).toMatchObject({ running: 2, queued: 5 });
  await expect(queue.lookup("overflow", fetch)).rejects.toBeInstanceOf(MediaQueueFullError);
  await Promise.all(tasks);
  expect(peak).toBe(2);
  expect(fetch).toHaveBeenCalledTimes(7);
  expect(queue.stats()).toMatchObject({ running: 0, queued: 0 });
});

it("shares a timeout once, releases capacity and accepts a fresh attempt", async () => {
  const queue = new YoutubeMetadataQueue(1);
  const fetch = vi.fn(async () => info).mockRejectedValueOnce(new Error("timeout"));
  const results = await Promise.allSettled([queue.lookup("a", fetch), queue.lookup("a", fetch)]);
  expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(queue.stats()).toMatchObject({ running: 0, queued: 0 });
  await expect(queue.lookup("a", fetch)).resolves.toEqual(info);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("limits callers per video without occupying extra slots and resets after completion", async () => {
  const queue = new YoutubeMetadataQueue(1);
  const fetch = vi.fn(async () => info);
  const batch = Array.from({ length: 64 }, () => queue.lookup("popular", fetch));
  await expect(queue.lookup("popular", fetch)).rejects.toBeInstanceOf(MediaQueueFullError);
  await Promise.all(batch);
  expect(fetch).toHaveBeenCalledOnce();
  await expect(queue.lookup("popular", fetch)).resolves.toEqual(info);
  expect(fetch).toHaveBeenCalledTimes(2);
});
