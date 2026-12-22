import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { JereXdKeyPool, parseJereXdTikTokPayload } from "../../src/services/downloader/jerexd-client.js";
import * as normalizer from "../../src/services/downloader/media-normalizer.js";
import { downloadInstagramMedia } from "../../src/services/downloader/providers/ig.js";
import { downloadExtendedPlatformMedia } from "../../src/services/downloader/providers/jerexd-platforms.js";
import { downloadRedditMedia } from "../../src/services/downloader/providers/reddit.js";
import { downloadTikTokMedia } from "../../src/services/downloader/providers/tiktok.js";
import { downloadTwitterMedia } from "../../src/services/downloader/providers/x.js";
import { createLogger } from "../../src/utils/logger.js";
import { downloadYoutubeMedia } from "../../src/services/downloader/providers/youtube.js";
import * as urlGuard from "../../src/services/downloader/url-guard.js";
import * as ytDlp from "../../src/services/downloader/ytdlp-runner.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { platform: "capcut", url: "https://www.capcut.com/t/sample/", primarySucceeds: true },
  { platform: "capcut", url: "https://www.capcut.com/t/sample/", primarySucceeds: false },
  { platform: "fb", url: "https://www.facebook.com/video.php?v=1", primarySucceeds: true },
  { platform: "fb", url: "https://www.facebook.com/video.php?v=1", primarySucceeds: false },
] as const)("prioritizes yt-dlp for $platform (yt-dlp succeeds: $primarySucceeds)", async ({
  platform, url, primarySucceeds,
}) => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-extended-order-"));
  try {
    const events: string[] = [];
    const pool = new JereXdKeyPool(["test-key"]);
    const fallback = platform === "capcut" ? "fetchCapcutMedia" : "fetchFacebookMedia";
    vi.spyOn(pool, fallback).mockImplementation(async () => {
      events.push("JereXD");
      return { items: [{ url: "https://media.example/video.mp4", kind: "video", ext: ".mp4" }], meta: null };
    });
    vi.spyOn(urlGuard, "streamHttpDownload").mockImplementation(async ({ destPath }) => {
      fs.writeFileSync(destPath, "fallback fixture");
      return true;
    });
    vi.spyOn(ytDlp, "hasSystemBinary").mockReturnValue(true);
    vi.spyOn(ytDlp, "runYtDlp").mockImplementation(async (args) => {
      events.push("yt-dlp");
      expect(args).not.toContain("--proto");
      if (primarySucceeds) fs.writeFileSync(path.join(jobDir, "primary.mp4"), "primary fixture");
      return { code: primarySucceeds ? 0 : 1, stdout: "", stderr: "", timedOut: false };
    });

    const result = await downloadExtendedPlatformMedia({
      platform, url, jobDir, maxBytes: 1024 * 1024, jerexdPool: pool,
    });
    expect(events).toEqual(primarySucceeds ? ["yt-dlp"] : ["yt-dlp", "JereXD"]);
    expect(result.files).toHaveLength(1);
    expect(result.errors).toEqual([]);
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
});

it.each(["savefromins", "RapidAPI"])("combines the first Instagram photo with audio found via %s", async (fallback) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-ig-audio-"));
  try {
    const photo = path.join(dir, "source.jpg");
    const audio = path.join(dir, "source.m4a");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=s=64x64:c=blue", "-frames:v", "1", photo]);
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", audio]);
    const pool = new JereXdKeyPool(["test-key"]);
    const photoUrl = "https://media.example/photo.jpg";
    const audioUrl = "https://media.example/sound.m4a";
    const lookup = vi.spyOn(pool, "fetchInstagramMedia")
      .mockResolvedValueOnce({ items: [{ url: photoUrl, ext: ".jpg", kind: "image" }], audioUrl: null, meta: null })
      .mockResolvedValueOnce({ items: [], audioUrl: fallback === "savefromins" ? audioUrl : null, meta: null });
    const requests = vi.fn(async () => Response.json({ audio_url: audioUrl }));
    vi.stubGlobal("fetch", requests);
    const downloads = vi.spyOn(urlGuard, "streamHttpDownload").mockImplementation(async ({ url, destPath }) => {
      fs.copyFileSync(url === photoUrl ? photo : audio, destPath);
      return true;
    });

    const outcome = await downloadInstagramMedia({
      url: "https://www.instagram.com/p/Test123/",
      jobDir: dir,
      maxBytes: 1024 * 1024,
      rapidApiKey: "test-key",
      jerexdPool: pool,
      cookiesDir: path.join(dir, "missing-cookies"),
    });

    expect(lookup.mock.calls.map((args) => args[1])).toEqual(["instagram", "savefromins"]);
    expect(requests).toHaveBeenCalledTimes(fallback === "RapidAPI" ? 1 : 0);
    expect(downloads.mock.calls.map(([request]) => request.url)).toEqual([photoUrl, audioUrl]);
    expect(outcome.errors).toEqual([]);
    expect(outcome.files.map((file) => file.kind)).toEqual(["image", "video"]);
    const mp4 = outcome.files[1]!;
    expect(mp4.filePath).toMatch(/\.mp4$/);
    const probe = await normalizer.probeMediaFile(mp4.filePath);
    expect(probe?.streams).toEqual(expect.arrayContaining([
      expect.objectContaining({ codec_type: "video", codec_name: "h264" }),
      expect.objectContaining({ codec_type: "audio", codec_name: "aac" }),
    ]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it("uses YouTube cookies only after public yt-dlp and JereXD fail", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-yt-order-"));
  try {
    const cookiesDir = path.join(dir, "cookies");
    const jobDir = path.join(dir, "job");
    fs.mkdirSync(cookiesDir);
    fs.mkdirSync(jobDir);
    fs.writeFileSync(path.join(cookiesDir, "youtube_cookies.txt"), "# cookie fixture");
    const events: string[] = [];
    const pool = new JereXdKeyPool(["test-key"]);
    vi.spyOn(pool, "fetchYoutubeMp4").mockImplementation(async () => {
      events.push("JereXD");
      return { items: [], meta: null };
    });
    vi.spyOn(ytDlp, "runYtDlp").mockImplementation(async (args) => {
      const authenticated = args.includes("--cookies");
      events.push(authenticated ? "cookie" : "public");
      return { code: 1, stdout: "", stderr: "Sign in", timedOut: false };
    });

    await downloadYoutubeMedia({
      url: "https://youtu.be/example123", quality: "720",
      jobDir, cookiesDir, jerexdPool: pool, maxWhatsappBytes: 1024 * 1024,
    });
    expect(events).toEqual(["public", "JereXD", "cookie"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["tikwm", "jerexd", "ig", "cap", "empty-tikwm", "empty-jerexd"])("retains original album positions after transfer failures or limits (%s)", async provider => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-album-"));
  try {
    const pool = new JereXdKeyPool(["test-key"]);
    const items = Array.from({ length: provider === "cap" ? 17 : 3 }, (_, i) => ({
      url: "https://media.example/" + (i + 1) + ".jpg", kind: "image" as const, ext: ".jpg" as const,
    }));
    const images = items.map(item => item.url);
    if (provider.startsWith("empty-")) images[1] = "";
    const fromJere = provider.endsWith("jerexd");
    vi.spyOn(pool, "fetchTikTokMedia").mockResolvedValue({ ...parseJereXdTikTokPayload({ images }), meta: null });
    vi.spyOn(pool, "fetchInstagramMedia").mockResolvedValue({
      items: [...items.slice(0, 2), { url: "https://media.example/3.mp4", kind: "video", ext: ".mp4" }],
      audioUrl: null, meta: null,
    });
    vi.spyOn(urlGuard, "assertSafePublicUrl").mockResolvedValue(new URL("https://www.tikwm.com/api/"));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(fromJere ? { code: -1 }
      : { code: 0, data: { images } })));
    vi.spyOn(urlGuard, "streamHttpDownload").mockImplementation(async ({ url, destPath }) => {
      if (provider !== "cap" && url.endsWith("/2.jpg")) throw new Error("timeout");
      fs.writeFileSync(destPath, "fixture");
      return true;
    });
    const params = { jobDir, maxBytes: 1024 * 1024, jerexdPool: pool, cookiesDir: jobDir, logger: createLogger("silent") };
    const result = provider === "ig"
      ? await downloadInstagramMedia({ ...params, rapidApiKey: "", url: "https://www.instagram.com/p/Test123/" })
      : await downloadTikTokMedia({ ...params, url: "https://www.tiktok.com/@test/photo/1" });
    expect(result.album).toEqual(provider === "cap" ? { requested: 15, skipped: 2 } : { requested: 3, skipped: 0 });
    expect(result.files.map(f => f.sourceIndex)).toEqual(provider === "cap" ? Array.from({ length: 15 }, (_, i) => i + 1) : [1, 3]);
    expect(pool.fetchTikTokMedia).toHaveBeenCalledTimes(fromJere ? 1 : 0);
  } finally { fs.rmSync(jobDir, { recursive: true, force: true }); }
});

it.each([true, false])("checks a compatible TikTok alternative before replacing the original (audio retained: %s)", async (hasAudio) => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-tiktok-format-"));
  try {
    vi.spyOn(urlGuard, "assertSafePublicUrl").mockResolvedValue(new URL("https://www.tikwm.com/api/"));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: 0, data: { hdplay: "/video/hd.mp4" } })));
    vi.spyOn(urlGuard, "streamHttpDownload").mockImplementation(async ({ destPath }) => {
      fs.writeFileSync(destPath, "HD fixture");
      return true;
    });
    const audio = { codec_type: "audio", codec_name: "aac" };
    vi.spyOn(normalizer, "probeMediaFile")
      .mockResolvedValueOnce({
        format: { duration: "300" },
        streams: [{ codec_type: "video", codec_name: "hevc", width: 720, height: 1280 }, audio],
      })
      .mockResolvedValueOnce({
        format: { duration: "300" },
        streams: [
          { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 576, height: 1024 },
          ...(hasAudio ? [audio] : []),
        ],
      });
    const lookup = vi.spyOn(ytDlp, "runYtDlp").mockImplementation(async () => {
      fs.writeFileSync(path.join(jobDir, "yt-compatible", "tt_ytdlp_01.mp4"), "alternate fixture");
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    });
    const result = await downloadTikTokMedia({
      url: "https://www.tiktok.com/@test/video/1", logger: createLogger("silent"),
      jobDir, maxBytes: 1024 * 1024, cookiesDir: jobDir,
    });
    const [args, timeout] = lookup.mock.calls[0]!;
    expect(args).not.toContain("--cookies");
    expect(timeout).toBe(15_000);
    expect(result.album).toBeUndefined();
    expect(result.files[0]?.filePath.includes("yt-compatible")).toBe(hasAudio);
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
});

it.each(["compatible", "missing audio", "wrong duration", "timeout"])(
  "tries H.264 before the TikWM CDN for long videos and falls back once (%s)",
  async (outcome) => {
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-tiktok-early-format-"));
    try {
      const events: string[] = [];
      vi.spyOn(urlGuard, "assertSafePublicUrl").mockResolvedValue(new URL("https://www.tikwm.com/api/"));
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({
        code: 0, data: { duration: 304, hdplay: "/video/hd.mp4" },
      })));
      vi.spyOn(urlGuard, "streamHttpDownload").mockImplementation(async ({ destPath }) => {
        events.push("TikWM CDN");
        fs.writeFileSync(destPath, "HD fixture");
        return true;
      });
      vi.spyOn(normalizer, "probeMediaFile").mockResolvedValue({
        format: { duration: outcome === "wrong duration" ? "40" : "304.3" },
        streams: [
          { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 576, height: 1116 },
          ...(outcome === "missing audio" ? [] : [{ codec_type: "audio", codec_name: "aac" }]),
        ],
      });
      const ytDownload = vi.spyOn(ytDlp, "runYtDlp").mockImplementation(async () => {
        events.push("H.264");
        if (outcome === "timeout") return { code: null, stdout: "", stderr: "", timedOut: true };
        fs.writeFileSync(path.join(jobDir, "yt-compatible", "tt_ytdlp_01.mp4"), "alternate fixture");
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      });
      const result = await downloadTikTokMedia({
        url: "https://www.tiktok.com/@test/video/1", logger: createLogger("silent"),
        jobDir, maxBytes: 1024 * 1024, cookiesDir: jobDir,
      });
      const compatible = outcome === "compatible";
      expect(events).toEqual(compatible ? ["H.264"] : ["H.264", "TikWM CDN"]);
      expect(ytDownload).toHaveBeenCalledOnce();
      expect(result.album).toBeUndefined();
    expect(result.files[0]?.filePath.includes("yt-compatible")).toBe(compatible);
    } finally {
      fs.rmSync(jobDir, { recursive: true, force: true });
    }
  },
);

it("tries VxTwitter when FxTwitter returns no usable media", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ tweet: { media: { all: [] } } }))
    .mockResolvedValueOnce(Response.json({ media_extended: [null, { type: "video", url: "https://media.example/video.mp4" }] })));
  const download = vi.spyOn(urlGuard, "streamHttpDownload").mockResolvedValue(true);
  const result = await downloadTwitterMedia({
    url: "https://x.com/test/status/123", jobDir: os.tmpdir(), maxBytes: 1024 * 1024,
  });
  expect(download).toHaveBeenCalledOnce();
  expect(result.files).toHaveLength(1);
});

it("tries the standard TikWM video when downloading the HD version times out", async () => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-tiktok-cdn-"));
  try {
    vi.spyOn(urlGuard, "assertSafePublicUrl").mockResolvedValue(new URL("https://www.tikwm.com/api/"));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      code: 0, data: { hdplay: "/hd.mp4", play: "/standard.mp4" },
    })));
    const media = vi.spyOn(urlGuard, "streamHttpDownload")
      .mockRejectedValueOnce(new DOMException("fixture", "TimeoutError"))
      .mockImplementationOnce(async ({ destPath }) => {
        fs.writeFileSync(destPath, "standard fixture");
        return true;
      });
    vi.spyOn(normalizer, "probeMediaFile").mockResolvedValue(null);
    const result = await downloadTikTokMedia({
      url: "https://www.tiktok.com/@test/video/1", logger: createLogger("silent"),
      jobDir, maxBytes: 1024 * 1024, cookiesDir: jobDir,
    });
    expect(media.mock.calls.map(([request]) => [request.url, request.timeoutMs])).toEqual([
      ["https://www.tikwm.com/hd.mp4", 15_000], ["https://www.tikwm.com/standard.mp4", 15_000],
    ]);
    expect(result.files).toHaveLength(1);
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
});

it.each(["ig", "tiktok", "cap"])("preserves incomplete yt-dlp outcomes for %s", async platform => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-partial-"));
  try {
    vi.spyOn(urlGuard, "assertSafePublicUrl").mockImplementation(async url => new URL(url));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
    vi.spyOn(ytDlp, "hasSystemBinary").mockReturnValue(true);
    vi.spyOn(ytDlp, "runYtDlp").mockImplementation(async args => {
      const dir = path.dirname(args[args.indexOf("-o") + 1]!);
      for (let n = 1; n <= (platform === "cap" ? 17 : 2); n++) {
        fs.writeFileSync(path.join(dir, "tt_ytdlp_" + n + ".jpg"), "fixture");
      }
      return { code: platform === "cap" ? 0 : 1, stdout: "", stderr: "internal info", timedOut: false };
    });
    const params = { jobDir, maxBytes: 1024 * 1024, cookiesDir: jobDir, logger: createLogger("silent") };
    const result = platform === "ig"
      ? await downloadInstagramMedia({ ...params, rapidApiKey: "", url: "https://www.instagram.com/p/Test123/" })
      : await downloadTikTokMedia({ ...params, url: "https://www.tiktok.com/@test/photo/1" });
    if (platform === "cap") expect(result.album).toEqual({ requested: 15, skipped: 2 });
    else {
      expect(result.files).toHaveLength(2);
      expect(result.errors.join(" ")).toContain("belum menyelesaikan");
      expect(result.errors.join(" ")).not.toContain("internal info");
    }
  } finally { fs.rmSync(jobDir, { recursive: true, force: true }); }
});

it.each(["tiktok", "reddit"])("tries configured %s cookies after public downloads fail", async (platform) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-cookie-order-"));
  try {
    const events: string[] = [];
    vi.spyOn(urlGuard, "assertSafePublicUrl").mockImplementation(async (url) => new URL(url));
    vi.spyOn(ytDlp, "hasSystemBinary").mockReturnValue(true);
    vi.spyOn(ytDlp, "runYtDlp").mockImplementation(async (args) => {
      events.push(args.includes("--cookies") ? "yt-cookies" : "yt-public");
      return { code: 1, stdout: "", stderr: "Sign in", timedOut: false };
    });
    vi.stubGlobal("fetch", vi.fn(async () => {
      events.push(platform === "tiktok" ? "TikWM" : "proxy");
      return new Response("", { status: 502 });
    }));
    const common = { jobDir: dir, cookiesDir: dir, maxBytes: 1024 * 1024 };

    if (platform === "tiktok") {
      fs.writeFileSync(path.join(dir, "tiktok_cookies.txt"), "# cookie fixture");
      const pool = new JereXdKeyPool(["test-key"]);
      vi.spyOn(pool, "fetchTikTokMedia").mockImplementation(async () => {
        events.push("JereXD");
        return { items: [], truncatedCount: 0, meta: null };
      });
      await downloadTikTokMedia({
        ...common, url: "https://www.tiktok.com/@test/video/1",
        jerexdPool: pool, logger: createLogger("silent"),
      });
      expect(events).toEqual(["TikWM", "JereXD", "yt-public", "yt-cookies"]);
    } else {
      fs.writeFileSync(path.join(dir, "reddit_cookies.json"), JSON.stringify([{ name: "test", value: "fixture" }]));
      vi.spyOn(urlGuard, "safeFetchFollowingRedirects").mockImplementation(async (_url, options) => {
        events.push(new Headers(options?.headers).has("cookie") ? "reddit-cookies" : "reddit-public");
        throw new Error("Instabilitas sintetis");
      });
      await downloadRedditMedia({
        ...common, url: "https://www.reddit.com/r/test/comments/abc/example",
        proxyUrl: "https://worker.example/lookup", proxySecret: "",
      });
      expect(events).toEqual(["reddit-public", "proxy", "yt-public", "reddit-cookies"]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("distinguishes YouTube bot checks, login and age restrictions", async () => {
  const { friendlyYoutubeError } = await import("../../src/services/downloader/providers/youtube.js");
  expect(friendlyYoutubeError("Sign in to confirm you’re not a bot")).toContain("anti-bot");
  expect(friendlyYoutubeError("Sign in to confirm your age")).toContain("usia");
  expect(friendlyYoutubeError("Sign in")).not.toContain("usia");
  expect(friendlyYoutubeError("HTTP 429")).toContain("429");
});

it.each([360, 1080])("checks the actual JereXD video height (%i) after public bot challenges", async height => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-yt-quality-"));
  try {
    const pool = new JereXdKeyPool(["test-key"]);
    const api = vi.spyOn(pool, "fetchYoutubeMp4").mockResolvedValue({
      items: [{ url: "https://media.example/test.mp4", kind: "video", ext: ".mp4" }], meta: null,
    });
    const local = vi.spyOn(ytDlp, "runYtDlp").mockResolvedValue({
      code: 1, stdout: "", stderr: "Sign in to confirm you're not a bot", timedOut: false,
    });
    vi.spyOn(ytDlp, "hasSystemBinary").mockReturnValue(true);
    vi.spyOn(urlGuard, "streamHttpDownload").mockImplementation(async ({destPath}) => {
      fs.writeFileSync(destPath, "video");
      return true;
    });
    vi.spyOn(normalizer, "probeMediaFile").mockResolvedValue({
      format: { duration: "29" },
      streams: [{codec_type: "audio"}, {codec_type: "video", height, width: 1920}],
    });
    const result = await downloadYoutubeMedia({
      url: "https://youtu.be/abcdef12345?si=tracking", quality: "1080",
      jobDir, cookiesDir: jobDir, jerexdPool: pool, maxWhatsappBytes: 10000,
    });
    expect(local).toHaveBeenCalledTimes(2);
    expect(local.mock.calls[1]?.[0]).toContain("bv*+ba/b");
    expect(api).toHaveBeenCalledWith("https://www.youtube.com/watch?v=abcdef12345", "1080");
    expect(result.files).toHaveLength(height === 1080 ? 1 : 0);
    if (height === 360) expect(result.errors[0]).toContain("360p");
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
});
