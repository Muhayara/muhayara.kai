import { DeliveryError } from "../../src/core/delivery.js";
import { EventEmitter } from "node:events";
import { createPlayCommand } from "../../src/commands/downloader/play.js";
import { createSpotifyCommand } from "../../src/commands/downloader/spotify.js";
import type { WASocket } from "@whiskeysockets/baileys";
import { Sender } from "../../src/core/sender.js";
import { IntakeFilter } from "../../src/core/intake.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseEnv } from "../../src/config/env.js";
import { DownloaderService } from "../../src/services/downloader/downloader-service.js";
import * as normalizer from "../../src/services/downloader/media-normalizer.js";
import * as playProvider from "../../src/services/downloader/providers/jerexd-platforms.js";
import * as xProvider from "../../src/services/downloader/providers/x.js";
import { createLogger } from "../../src/utils/logger.js";
import { createDlCommand } from "../../src/commands/downloader/dl.js";
import { createMystatsCommand } from "../../src/commands/downloader/mystats.js";
import type { BotContext, OutboundMediaPayload } from "../../src/core/types.js";
import {
  isMetaDashOnlyTrackUrl,
  JereXdKeyPool,
  parseJereXdAudioTrackPayload,
  parseJereXdFacebookPayload,
  parseJereXdGenericPayload,
  parseJereXdInstagramPayload,
  parseJereXdTikTokPayload,
} from "../../src/services/downloader/jerexd-client.js";
import {
  normalizeDownloadedFilesForWhatsApp,
  probeMediaFile,
} from "../../src/services/downloader/media-normalizer.js";
import {
  buildInstagramCdnCandidates,
  classifyInstagramPost,
  extractIgMusicTrack,
  parseInstagramPrimaryJson,
  parseInstagramV1MediaInfo,
  parseNetscapeInstagramCookies,
  shortcodeToInstagramMediaId,
} from "../../src/services/downloader/providers/ig.js";
import { extractRedditPostItems } from "../../src/services/downloader/providers/reddit.js";
import { extractFxTwitterMedia } from "../../src/services/downloader/providers/x.js";
import type { DownloadOutcome, DownloadPlatform } from "../../src/services/downloader/types.js";
import {
  detectPlatformFromUrl,
  extractUrlsFromText,
  FileTooLargeError,
  isAllowedPlatformUrl,
  isPrivateOrReservedIp,
  readProviderJson,
  safeFetchFollowingRedirects,
  streamHttpDownload,
} from "../../src/services/downloader/url-guard.js";
import { BotDatabase } from "../../src/services/db/store.js";

describe("Multi-Platform Downloader Guards & Parsers", () => {
  it("does not forward credentials across origins during a media redirect", async () => {
    const cookies: Array<string | null> = [];
    const mockFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      cookies.push(new Headers(options?.headers).get("cookie"));
      return String(url).startsWith("https://1.1.1.1/")
        ? new Response(null, { status: 302, headers: { location: "https://8.8.8.8/media" } })
        : new Response("ok");
    });
    try {
      const { response } = await safeFetchFollowingRedirects("https://1.1.1.1/media", {
        headers: { Cookie: "session=fixture" },
      });
      expect(await response.text()).toBe("ok");
      expect(cookies).toEqual(["session=fixture", null]);
    } finally {
      mockFetch.mockRestore();
    }
  });

  it("rejects provider JSON above its byte budget even without a Content-Length header", async () => {
    await expect(readProviderJson(new Response('{"data":"oversized"}'), 10)).rejects.toThrow("melebihi batas");
    await expect(readProviderJson(new Response('{"ok":true}'), 24)).resolves.toEqual({ ok: true });
  });

  it.each(["interrupted", "too-large"])("cleans up a partial %s transfer", async (mode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-download-"));
    const destPath = path.join(dir, "media.mp4");
    const connectionError = new Error("connection lost");
    let delivered = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!delivered) {
          delivered = true;
          controller.enqueue(new Uint8Array(1024));
          return;
        }
        await nextTurn();
        if (mode === "interrupted") {
          controller.error(connectionError);
          return;
        }
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(body));
    try {
      const transfer = streamHttpDownload({ url: "https://1.1.1.1/media.mp4", destPath, maxBytes: 1536 });
      if (mode === "interrupted") {
        await expect(transfer).rejects.toBe(connectionError);
      } else {
        await expect(transfer).rejects.toBeInstanceOf(FileTooLargeError);
      }
      expect(fs.existsSync(destPath)).toBe(false);
    } finally {
      fetchMock.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates official domains per platform and blocks SSRF / spoofed query URLs", () => {
    expect(detectPlatformFromUrl("https://www.instagram.com/reel/ABC123/")).toBe("ig");
    expect(detectPlatformFromUrl("https://www.tiktok.com/@user/video/123")).toBe("tiktok");
    expect(detectPlatformFromUrl("https://youtu.be/dQw4w9WgXcQ")).toBe("yt");
    expect(detectPlatformFromUrl("https://x.com/user/status/1234567890")).toBe("x");
    expect(detectPlatformFromUrl("https://old.reddit.com/r/linux/comments/abc/title/")).toBe("reddit");
    expect(detectPlatformFromUrl("https://www.facebook.com/reel/123456789/")).toBe("fb");
    expect(detectPlatformFromUrl("https://fb.watch/abcXYZ/")).toBe("fb");
    expect(detectPlatformFromUrl("https://www.threads.net/@zuck/post/C9abc")).toBe("threads");
    expect(detectPlatformFromUrl("https://www.threads.com/@zuck/post/C9abc")).toBe("threads");
    expect(detectPlatformFromUrl("https://id.pinterest.com/pin/123456789/")).toBe("pin");
    expect(detectPlatformFromUrl("https://pin.it/3xyzAbc")).toBe("pin");
    expect(detectPlatformFromUrl("https://www.capcut.com/t/Zs8abc/")).toBe("capcut");
    expect(detectPlatformFromUrl("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT")).toBe("spotify");
    expect(detectPlatformFromUrl("https://soundcloud.com/artist/track-name")).toBe("soundcloud");

    // Spoofed / SSRF attempts must be rejected
    expect(detectPlatformFromUrl("https://evil.com/?url=https://instagram.com/p/123")).toBeNull();
    expect(isAllowedPlatformUrl("file:///etc/passwd", "yt")).toBe(false);
    expect(isAllowedPlatformUrl("https://user:pass@www.youtube.com/watch?v=123", "yt")).toBe(false);
    expect(isAllowedPlatformUrl("http://127.0.0.1:8080/watch?v=123", "yt")).toBe(false);

    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.10")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("172.20.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("2001:db8::1")).toBe(true);
    expect(isPrivateOrReservedIp("ff02::1")).toBe(true);
    expect(isPrivateOrReservedIp("198.18.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("2606:4700:4700::1111")).toBe(false);
    expect(isPrivateOrReservedIp("1.1.1.1")).toBe(false);
  });

  it("extracts up to 5 clean URLs from message text", () => {
    const urls = extractUrlsFromText(
      "Cek ini https://x.com/a/status/1 dan https://youtu.be/abc123def45!",
    );
    expect(urls).toEqual(["https://x.com/a/status/1", "https://youtu.be/abc123def45"]);
  });

  it("builds Meta Anycast CDN fallback candidates preserving query signatures", () => {
    const raw =
      "https://instagram.fcgk18-1.fna.fbcdn.net/v/t51.2885-15/img.jpg?_nc_ht=instagram.fcgk18-1.fna.fbcdn.net&oh=deadbeef";
    const candidates = buildInstagramCdnCandidates(raw);

    expect(candidates[0]).toBe(raw);
    expect(candidates).toContain(
      "https://scontent.cdninstagram.com/v/t51.2885-15/img.jpg?_nc_ht=instagram.fcgk18-1.fna.fbcdn.net&oh=deadbeef",
    );
    expect(candidates).toContain(
      "https://scontent.cdninstagram.com/v/t51.2885-15/img.jpg?_nc_ht=scontent.cdninstagram.com&oh=deadbeef",
    );
  });

  it("parses Instagram carousel and X highest-bitrate video + animated GIFs", () => {
    const igMedia = parseInstagramPrimaryJson({
      status: true,
      edge_sidecar_to_children: {
        edges: [
          { node: { is_video: true, video_url: "https://scontent.cdninstagram.com/vid.mp4" } },
          {
            node: {
              is_video: false,
              display_resources: [
                { src: "https://scontent.cdninstagram.com/low.jpg" },
                { src: "https://scontent.cdninstagram.com/high.jpg" },
              ],
            },
          },
        ],
      },
    });
    expect(igMedia).toEqual([
      { url: "https://scontent.cdninstagram.com/vid.mp4", ext: ".mp4", kind: "video" },
      { url: "https://scontent.cdninstagram.com/high.jpg", ext: ".jpg", kind: "image" },
    ]);

    const xMedia = extractFxTwitterMedia({
      media: {
        all: [
          {
            type: "video",
            variants: [
              { bitrate: 832000, url: "https://video.twimg.com/med.mp4" },
              { bitrate: 2176000, url: "https://video.twimg.com/hd.mp4" },
            ],
          },
          {
            type: "animated_gif",
            url: "https://video.twimg.com/tweet_video/anim.mp4",
          },
        ],
      },
    });
    expect(xMedia).toEqual([
      { url: "https://video.twimg.com/hd.mp4", ext: ".mp4", kind: "video", isGif: false },
      { url: "https://video.twimg.com/tweet_video/anim.mp4", ext: ".mp4", kind: "video", isGif: true },
    ]);
  });

  it("parses Reddit DASH video+audio and gallery items safely", () => {
    const dashPost = extractRedditPostItems({
      media: {
        reddit_video: {
          fallback_url: "https://v.redd.it/xyz123/DASH_720.mp4",
          dash_url: "https://v.redd.it/xyz123/DASHPlaylist.mpd",
          has_audio: true,
        },
      },
    });
    expect(dashPost.items).toEqual([
      {
        url: "https://v.redd.it/xyz123/DASH_720.mp4",
        dashUrl: "https://v.redd.it/xyz123/DASHPlaylist.mpd",
        ext: ".mp4",
        kind: "video",
      },
    ]);

    const galleryPost = extractRedditPostItems({
      gallery_data: { items: [{ media_id: "img1" }] },
      media_metadata: {
        img1: { s: { u: "https://preview.redd.it/img1.jpg?width=1080&amp;auto=webp" } },
      },
    });
    expect(galleryPost.items[0]?.url).toBe("https://preview.redd.it/img1.jpg?width=1080&auto=webp");
  });

  it("distinguishes plain Instagram image, image_with_audio (music_metadata), and video_with_audio", () => {
    // 1. Shortcode -> exact numeric media_id conversion
    expect(shortcodeToInstagramMediaId("Df2PNMUOzA2")).toBe("4032477393632047158");

    // 2. Plain image post (no music) -> "image"
    const plainPhoto = parseInstagramV1MediaInfo({
      items: [
        {
          media_type: 1,
          image_versions2: {
            candidates: [{ url: "https://scontent.cdninstagram.com/photo.jpg", width: 1080, height: 1080 }],
          },
          music_metadata: null,
        },
      ],
    });
    expect(plainPhoto.classification).toBe("image");
    expect(plainPhoto.music).toBeNull();

    // 3. Photo post with background music -> "image_with_audio" + exact start/duration window
    const photoWithMusic = parseInstagramV1MediaInfo({
      items: [
        {
          media_type: 1,
          image_versions2: {
            candidates: [{ url: "https://scontent.cdninstagram.com/sun_cat.jpg", width: 1080, height: 1080 }],
          },
          music_metadata: {
            music_info: {
              music_asset_info: {
                progressive_download_url: "https://scontent.cdninstagram.com/v/t50/song.m4a",
                title: "Morning Sun",
                display_artist: "Cat Choir",
              },
              music_consumption_info: {
                audio_asset_start_time_in_ms: 14_500,
                overlap_duration_in_ms: 25_000,
              },
            },
          },
        },
      ],
    });
    expect(photoWithMusic.classification).toBe("image_with_audio");
    expect(photoWithMusic.music).toEqual({
      audioUrl: "https://scontent.cdninstagram.com/v/t50/song.m4a",
      startMs: 14_500,
      durationMs: 25_000,
      title: "Morning Sun",
      artist: "Cat Choir",
    });

    // 4. Video / Reel post -> "video_with_audio"
    const videoReel = parseInstagramV1MediaInfo({
      items: [
        {
          media_type: 2,
          video_versions: [{ url: "https://scontent.cdninstagram.com/reel.mp4" }],
        },
      ],
    });
    expect(videoReel.classification).toBe("video_with_audio");
    expect(classifyInstagramPost(videoReel.items, extractIgMusicTrack({ audio_url: "https://a/b.m4a" }))).toBe(
      "video_with_audio",
    );

    // 5. Netscape ig_cookies.txt parser (#HttpOnly_ + sessionid + csrftoken)
    const futureExp = Math.floor(Date.now() / 1000) + 86_400;
    const cookieParsed = parseNetscapeInstagramCookies(
      [
        "# Netscape HTTP Cookie File",
        `#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t${futureExp}\tsessionid\t12345%3Aabc%3A2`,
        `.instagram.com\tTRUE\t/\tTRUE\t${futureExp}\tcsrftoken\tcsrf_tok_99`,
      ].join("\n"),
    );
    expect(cookieParsed?.hasSession).toBe(true);
    expect(cookieParsed?.csrfToken).toBe("csrf_tok_99");
  });
});

describe("Downloader Commands (.dl & .mystats) Integration", () => {
  let db: BotDatabase;
  let delivery: DownloaderService;
  let workDir: string;

  beforeEach(() => {
    db = new BotDatabase(":memory:");
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-delivery-"));
    for (const file of ["a.jpg", "b.jpg", "sample.jpg"]) fs.writeFileSync(path.join(workDir, file), "fixture");
    delivery = new DownloaderService(parseEnv({ OWNER_NUMBERS: "12345678", DB_PATH: path.join(workDir, "test.db") }),
      db, createLogger("silent"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("holds the downloader queue slot through normalization for both .dl and .play", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-dl-queue-"));
    try {
      const env = parseEnv({
        OWNER_NUMBERS: "628000000000",
        DB_PATH: path.join(tmpDir, "bot.db"),
        DOWNLOAD_CONCURRENCY: "1",
      });
      const service = new DownloaderService(env, db, createLogger("silent"));
      const file = { kind: "audio" as const, filePath: path.join(tmpDir, "sample.mp3") };
      const result = { files: [file], errors: [] };
      vi.spyOn(xProvider, "downloadTwitterMedia").mockResolvedValue(result);
      vi.spyOn(playProvider, "searchAndDownloadSong").mockResolvedValue({ ...result, trackMeta: null });
      const events: string[] = [];
      vi.spyOn(normalizer, "normalizeDownloadedFilesForWhatsApp").mockImplementation(async () => {
        events.push("start");
        expect(service.getQueueStats().running).toBe(1);
        await nextTurn();
        events.push("end");
        return { files: [file], droppedReasons: [] };
      });

      const results = await Promise.all([
        service.download({ userId: "user", platform: "x", url: "https://x.com/test/status/1" }),
        service.playSong({ userId: "user", query: "sample" }),
      ]);
      expect(events).toEqual(["start", "end", "start", "end"]);
      expect(db.getUserDownloadStats("user")).toEqual([]);
      for (const outcome of results) {
        expect(outcome.files).toEqual([file]);
        await outcome.cleanup();
      }
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function makeCtx(
    replies: string[],
    sentMedia: OutboundMediaPayload[],
    onSendMedia?: (media: OutboundMediaPayload) => Promise<string | undefined>,
  ): BotContext {
    return {
      raw: { key: { id: "m_dl", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false } },
      msgId: "m_dl",
      chatId: "6281234567890@s.whatsapp.net",
      senderId: "6281234567890@s.whatsapp.net",
      senderPn: "6281234567890@s.whatsapp.net",
      senderLid: null,
      pushName: "Kai",
      isGroup: false,
      isOwner: true,
      isWhitelisted: true,
      text: ".dl https://x.com/user/status/999999",
      quoted: null,
      mentions: [],
      reply: async (text) => {
        replies.push(text);
        return "r1";
      },
      react: async () => {},
      sendMedia:
        onSendMedia ??
        (async (media) => {
          sentMedia.push(media);
          return "m1";
        }),
    };
  }

  it("shows personal shares using three wide bars and compact bars for other platforms", async () => {
    const replies: string[] = [];
    const ctx = makeCtx(replies, []);
    db.incrementDownloadStat("another", "reddit");
    for (const [platform, count] of Object.entries({ mediafire: 1, yt: 3, tiktok: 8, ig: 5, spotify: 2, terabox: 1 })) {
      for (let i = 0; i < count; i++) db.incrementDownloadStat(ctx.senderId, platform);
    }
    await createMystatsCommand(db, "Muhayara.Kai", ".").run(ctx, [], "");
    const out = replies[0]!;
    expect(out).toContain("✧```Muhayara.Kai```");
    expect(out).toContain("> Total: 20 unduhan\n> Platform: 6\n> Favorit: TikTok");
    expect(out).toContain("```Top Platforms```\n\n1. TikTok — `8x`\n████████░░░░░░░░░░░░ 40%");
    expect(out.match(/^[█░]{20} /gm)).toHaveLength(3);
    expect(out).toContain("```Other Platforms```\nSpotify: `2x`\n▰▱▱▱▱▱▱▱▱▱ 10%");
    expect(out.match(/^[▰▱]{10} /gm)).toHaveLength(3);
    expect(out).toContain("MediaFire: `1x`");
    expect(out).toContain("TeraBox: `1x`");
    expect(out).toContain("```Your Profile```\nNama: `Kai`\nRole: `Owner`");
    expect(out).not.toContain("Reddit");
  });

  it("handles empty history, one platform and ties without empty sections", async () => {
    const replies: string[] = [];
    const ctx = { ...makeCtx(replies, []), isGroup: true, isOwner: false };
    const cmd = createMystatsCommand(db, "Bot Tes", "!");
    await cmd.run(ctx, [], "");
    expect(replies[0]).toContain("> 0 unduhan berhasil");
    expect(replies[0]).toContain("*`!dl　<link>`*");
    expect(replies[0]).not.toContain("Top Platforms");
    for (const platform of ["yt", "ig", "fb"]) {
      db.incrementDownloadStat(ctx.senderId, platform);
      await cmd.run(ctx, [], "");
      expect(replies.at(-1)).not.toContain("Other Platforms");
    }
    expect(replies[1]).toContain("█".repeat(20) + " 100%");
    expect(replies[2]).toContain("1. Instagram — `1x`");
    expect(replies[3]).toContain("Role: `Whitelist`");
    expect(replies[3]).toContain("⌕ `!help dl`\n⌗ `!menu downloader`\n\n© Bot Tes");
  });

  it("tells .dl users how many downloads are ahead and rejects overflow without starting a provider", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-dl-capacity-"));
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const jobs: Promise<unknown>[] = [];
    try {
      const env = parseEnv({
        OWNER_NUMBERS: "628000000000",
        DB_PATH: path.join(tmpDir, "bot.db"),
        DOWNLOAD_CONCURRENCY: "1",
      });
      const service = new DownloaderService(env, db, createLogger("silent"));
      const provider = vi.spyOn(xProvider, "downloadTwitterMedia").mockImplementation(async () => {
        await blocker;
        return { files: [], errors: ["stub"] };
      });
      const url = "https://x.com/test/status/1";
      const download = () => service.download({ userId: "test", platform: "x", url })
        .then((outcome) => outcome.cleanup());
      jobs.push(download());

      const dl = createDlCommand(service);
      const waitingReplies: string[] = [];
      jobs.push(dl.run(makeCtx(waitingReplies, []), [], url));
      await vi.waitFor(() => expect(waitingReplies).toEqual([expect.stringContaining("1 pekerjaan di depan")]));

      for (let i = 0; i < 4; i++) jobs.push(download());
      const fullReplies: string[] = [];
      await dl.run(makeCtx(fullReplies, []), [], `${url} https://x.com/test/status/2`);
      expect(fullReplies).toEqual([expect.stringContaining("Antrean penuh")]);
      expect(service.getQueueStats()).toMatchObject({ running: 1, queued: 5 });
      expect(provider).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.allSettled(jobs);
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each(["disconnect", "deadline"])("frees stalled upload and text slots on %s, ignoring late ACKs", async mode => {
    vi.useFakeTimers();
    try {
      const ws = Object.assign(new EventEmitter(), { isOpen: true });
      let release!: (result: { key: { id: string } }) => void;
      const pending = new Promise<{ key: { id: string } }>(resolve => { release = resolve; });
      const send = vi.fn((_chat: string, _message: unknown, _options: { messageId: string }) => pending);
      let socket = { ws, sendMessage: send } as unknown as WASocket;
      const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), createLogger("silent"), workDir);
      const text = sender.reply("a@g.us", "old");
      const upload = sender.sendMedia("a@g.us", { kind: "image", filePath: path.join(workDir, "a.jpg") }, undefined, { requireAck: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(2);
      const fresh = vi.fn(async () => ({ key: { id: "new" } }));
      socket = { ws: Object.assign(new EventEmitter(), { isOpen: true }), sendMessage: fresh } as unknown as WASocket;
      const reply = sender.reply("b@g.us", "next");
      const next = sender.sendMedia("b@g.us", { kind: "image", filePath: path.join(workDir, "b.jpg") });
      if (mode === "disconnect") ws.emit("close");
      else {
        await vi.advanceTimersByTimeAsync(15_001);
        expect(fresh).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(105_000);
      }
      expect(await Promise.all([text, upload, reply, next])).toEqual([undefined, undefined, "new", "new"]);
      expect(ws.eventNames()).toEqual([]);
      const id = send.mock.calls[1]![2].messageId;
      release({ key: { id } });
      ws.emit("TAG:" + id, { tag: "ack", attrs: { class: "message", id } });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(fresh).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledTimes(2);
      expect(sender.getQueueStats().every(q => !q.running && !q.queued)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it.each(["ack", "negative", "wrong id", "disconnect", "timeout", "missing result"])(
    "counts only a confirmed server ACK and cleans up listeners (%s)", async mode => {
      const ws = Object.assign(new EventEmitter(), { isOpen: true });
      const socket = {
        ws,
        async sendMessage(_chat: string, _data: unknown, { messageId }: { messageId: string }) {
          expect(db.getUserDownloadStats(ctx.senderId)).toEqual([]);
          if (mode === "disconnect") ws.emit("close");
          else if (mode !== "timeout") ws.emit("TAG:" + messageId, {
            tag: "ack", attrs: { class: "message", id: mode === "wrong id" ? "wrong" : messageId,
              error: mode === "negative" ? "403" : undefined },
          });
          if (mode !== "missing result") return { key: { id: messageId } };
        },
      } as unknown as WASocket;
      const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), createLogger("silent"), workDir);
      const ctx = makeCtx([], []);
      const cleanup = vi.fn(async () => {});
      vi.spyOn(delivery, "download").mockResolvedValue({
        files: [{ kind: "image", filePath: path.join(workDir, "sample.jpg") }], errors: [], cleanup,
      });
      vi.useFakeTimers();
      try {
        const job = createDlCommand(delivery).run({
          ...ctx, sendMedia: (media, options) => sender.sendMedia(ctx.chatId, media, undefined, options),
        }, [], ctx.text);
        await vi.advanceTimersByTimeAsync(10_001);
        await job;
        expect(db.getUserDownloadStats(ctx.senderId)).toHaveLength(mode === "ack" ? 1 : 0);
        expect(ws.eventNames()).toEqual([]);
        expect(cleanup).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

  it.each(["accepted", "rejected", "missing", "deadline"])("drains pending ACKs on shutdown without replay (%s)", async mode => {
    const ws = Object.assign(new EventEmitter(), { isOpen: true });
    let id = "";
    const sendMessage = vi.fn(async (_chat: string, _data: unknown, options: { messageId: string }) => {
      id = options.messageId;
      return { key: { id } };
    });
    const socket = { ws, sendMessage } as unknown as WASocket;
    const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), createLogger("silent"), workDir);
    const ctx = makeCtx([], []);
    const cleanup = vi.fn(async () => {});
    vi.spyOn(delivery, "download").mockResolvedValue({
      files: [{ kind: "image", filePath: path.join(workDir, "sample.jpg") }], errors: [], cleanup,
    });
    vi.useFakeTimers();
    try {
      const job = createDlCommand(delivery).run({
        ...ctx, sendMedia: (media, options) => sender.sendMedia(ctx.chatId, media, undefined, options),
      }, [], ctx.text);
      await vi.advanceTimersByTimeAsync(1);
      expect(id).toBeTruthy();
      expect(sender.getQueueStats().every(q => !q.running && !q.queued)).toBe(true);
      let done = false;
      const drained = sender.drain(mode === "deadline" ? 50 : 12000).then(ok => { done = true; return ok; });
      await vi.advanceTimersByTimeAsync(20);
      expect(done).toBe(false);
      expect(sender.mediaCapacity.snapshot().outstanding).toBe(1);
      expect(db.getUserDownloadStats(ctx.senderId)).toEqual([]);
      const ack = () => ws.emit("TAG:" + id, { tag: "ack", attrs: {
        class: "message", id, error: mode === "rejected" ? "403" : undefined,
      } });
      if (mode === "deadline") {
        await vi.advanceTimersByTimeAsync(31);
        expect(await drained).toBe(false);
        ws.emit("close");
      } else if (mode === "missing") await vi.advanceTimersByTimeAsync(10_001);
      else ack();
      expect(await drained).toBe(mode !== "deadline");
      ack();
      await job;
      expect(db.getUserDownloadStats(ctx.senderId)[0]?.count ?? 0).toBe(mode === "accepted" ? 1 : 0);
      expect(sender.mediaCapacity.snapshot().outstanding).toBe(0);
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(ws.eventNames()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each(["complete", "transfer", "ack", "rejected", "cap", "all lost"])("counts only complete albums and reports original indices (%s)", async mode => {
    const positions = mode === "transfer" ? [1, 3] : mode === "all lost" ? [] : [1, 2, 3];
    const cleanup = vi.fn(async () => {});
    const files = positions.map(sourceIndex => ({ sourceIndex, kind: "image" as const, filePath: sourceIndex + ".jpg" }));
    vi.spyOn(delivery, "download").mockResolvedValue({
      files, errors: [], album: { requested: 3, skipped: mode === "cap" ? 2 : 0 }, cleanup,
    });
    const send = vi.fn<BotContext["sendMedia"]>().mockResolvedValue("ok");
    if (mode === "ack") send.mockResolvedValueOnce("ok").mockResolvedValueOnce(undefined);
    if (mode === "rejected") send.mockResolvedValueOnce("ok").mockRejectedValueOnce(new DeliveryError("rejected"));
    const replies: string[] = [];
    const ctx = makeCtx(replies, [], send);
    await createDlCommand(delivery).run(ctx, [], "https://www.tiktok.com/@test/photo/1");
    expect(db.getUserDownloadStats(ctx.senderId)[0]?.count ?? 0).toBe(mode === "complete" ? 1 : 0);
    expect(cleanup).toHaveBeenCalledOnce();
    const report = replies.join(" ");
    if (mode === "transfer") expect(report).toMatch(/2 dari 3[\s\S]*nomor 2/);
    if (mode === "cap") expect(report).toMatch(/3 dari 5[\s\S]*batas slideshow/);
    if (mode === "all lost") expect(report).toContain("nomor 1, 2, 3");
    if (mode === "ack" || mode === "rejected") {
      expect(send).toHaveBeenCalledTimes(2);
      expect(report).toContain(mode === "ack" ? "Belum dikonfirmasi" : "Ditolak");
      expect(report).toContain("Belum dikirim • nomor 3");
    }
  });

  it("does not count partial albums, thrown uploads or missing ACKs, and counts document fallback once", async () => {
    const file = { kind: "video" as const, filePath: "video.mp4", sizeBytes: 75 * 1024 * 1024 };
    const cleanup = vi.fn(async () => {});
    const download = vi.spyOn(delivery, "download").mockResolvedValue({ files: [file, file], errors: [], cleanup });
    const cmd = createDlCommand(delivery);
    const send = vi.fn<BotContext["sendMedia"]>().mockResolvedValueOnce("one").mockResolvedValueOnce(undefined);
    const ctx = makeCtx([], [], send);
    await cmd.run(ctx, [], ctx.text);
    expect(send).toHaveBeenCalledTimes(2);
    expect(db.getUserDownloadStats(ctx.senderId)).toEqual([]);
    download.mockResolvedValue({ files: [file], errors: [], cleanup });
    send.mockRejectedValue(new Error("upload failed"));
    await expect(cmd.run(ctx, [], ctx.text)).rejects.toThrow("upload failed");
    expect(db.getUserDownloadStats(ctx.senderId)).toEqual([]);
    send.mockRejectedValueOnce(new DeliveryError("rejected")).mockResolvedValueOnce("doc");
    await cmd.run(ctx, [], ctx.text);
    expect(send.mock.calls.at(-1)?.[0].kind).toBe("document");
    expect(db.getUserDownloadStats(ctx.senderId)[0]?.count).toBe(1);
    expect(cleanup).toHaveBeenCalledTimes(3);
    download.mockResolvedValue({ files: [file], errors: ["partial"], cleanup });
    send.mockResolvedValue("confirmed");
    await cmd.run(ctx, [], ctx.text);
    expect(db.getUserDownloadStats(ctx.senderId)[0]?.count).toBe(1);
    download.mockResolvedValue({ files: [file, file], errors: [], cleanup });
    await cmd.run(ctx, [], ctx.text);
    expect(db.getUserDownloadStats(ctx.senderId)[0]?.count).toBe(2);
  });

  it("counts .play and Spotify search only after the audio is confirmed", async () => {
    const cleanup = vi.fn(async () => {});
    vi.spyOn(delivery, "playSong").mockResolvedValue({
      trackMeta: null, files: [{ kind: "audio", filePath: "music.mp3" }], errors: [], cleanup,
    });
    for (const command of [createPlayCommand(delivery), createSpotifyCommand(delivery)]) {
      const ctx = makeCtx([], [], async () => undefined);
      const count = () => db.getUserDownloadStats(ctx.senderId)[0]?.count ?? 0;
      const before = count();
      await command.run(ctx, [], "song");
      expect(count()).toBe(before);
      await command.run(makeCtx([], []), [], "song");
      expect(count()).toBe(before + 1);
    }
    expect(cleanup).toHaveBeenCalledTimes(4);
  });

  it("streams downloaded media, cleans up temp directory in finally, and records stats for .mystats", async () => {
    let cleanedUp = false;
    const sentMedia: OutboundMediaPayload[] = [];
    const replies: string[] = [];

    const fakeService = {
      recordDelivery: delivery.recordDelivery.bind(delivery),
      async download(params: { userId: string; platform: DownloadPlatform; url: string }): Promise<DownloadOutcome> {
        return {
          files: [
            {
              filePath: "/tmp/fake_x_1.mp4",
              kind: "video",
              sizeBytes: 12 * 1024 * 1024,
              isGif: false,
            },
          ],
          errors: [],
          async cleanup() {
            cleanedUp = true;
          },
        };
      },
    };

    const dlCmd = createDlCommand(fakeService as never);
    const mystatsCmd = createMystatsCommand(db, "Muhayara.Kai", ".");
    const ctx = makeCtx(replies, sentMedia);

    await dlCmd.run(ctx, ["https://x.com/user/status/999999"], "https://x.com/user/status/999999");

    expect(sentMedia).toHaveLength(1);
    expect(sentMedia[0]).toMatchObject({ kind: "video", filePath: "/tmp/fake_x_1.mp4" });
    expect(cleanedUp).toBe(true);

    await mystatsCmd.run(ctx, [], "");
    expect(replies.at(-1)).toMatch(/Twitter\/X.*1x/i);
  });

  it("uploads videos > 50 MB directly to WhatsApp (inline up to 100 MB, document > 100 MB) without Gofile", async () => {
    const sentMedia: OutboundMediaPayload[] = [];
    const replies: string[] = [];

    const fakeService = {
      recordDelivery: delivery.recordDelivery.bind(delivery),
      async download(): Promise<DownloadOutcome> {
        return {
          files: [
            {
              filePath: "/tmp/yt_75mb.mp4",
              kind: "video",
              sizeBytes: 75 * 1024 * 1024,
              fileName: "Video75MB.mp4",
            },
            {
              filePath: "/tmp/yt_130mb.mp4",
              kind: "video",
              sizeBytes: 130 * 1024 * 1024,
              fileName: "Video130MB.mp4",
            },
          ],
          errors: [],
          async cleanup() {},
        };
      },
    };

    const dlCmd = createDlCommand(fakeService as never);
    const ctx = makeCtx(replies, sentMedia);

    await dlCmd.run(ctx, ["https://youtu.be/dQw4w9WgXcQ"], "https://youtu.be/dQw4w9WgXcQ");

    expect(sentMedia).toHaveLength(2);
    expect(sentMedia[0]).toMatchObject({ kind: "video", filePath: "/tmp/yt_75mb.mp4" });
    expect(sentMedia[1]).toMatchObject({
      kind: "document",
      filePath: "/tmp/yt_130mb.mp4",
      fileName: "Video130MB.mp4",
      mimetype: "video/mp4",
    });
  });

  it("rotates dual JereXD API keys round-robin, fails over automatically on 429/401, and parses IG & TikTok payloads", async () => {
    const igParsed = parseJereXdInstagramPayload({
      statusCode: 200,
      status: true,
      result: {
        media: [
          { type: "picture", format: "jpg", url: "https://scontent.cdninstagram.com/pic1.jpg" },
          { type: "audio", format: "mp3", url: "https://scontent.cdninstagram.com/song1.mp3" },
        ],
      },
    });
    expect(igParsed.items).toEqual([
      { url: "https://scontent.cdninstagram.com/pic1.jpg", kind: "image", ext: ".jpg" },
    ]);
    expect(igParsed.audioUrl).toBe("https://scontent.cdninstagram.com/song1.mp3");

    const ttVideo = parseJereXdTikTokPayload({
      status: true,
      links: [
        { label: "Watermark", url: "https://cdn.tiktok.com/wm.mp4" },
        { label: "No Watermark", url: "https://cdn.tiktok.com/nowm.mp4" },
        { label: "Audio", url: "https://cdn.tiktok.com/aud.mp3" },
      ],
    });
    expect(ttVideo.items).toEqual([
      { url: "https://cdn.tiktok.com/nowm.mp4", kind: "video", ext: ".mp4" },
    ]);
    const ttAudio = parseJereXdTikTokPayload(
      {
        status: true,
        links: [{ label: "Audio", url: "https://cdn.tiktok.com/aud.mp3" }],
      },
      "audio",
    );
    expect(ttAudio.items).toEqual([
      { url: "https://cdn.tiktok.com/aud.mp3", kind: "audio", ext: ".mp3" },
    ]);

    // Spin up local HTTP mock to verify round-robin + 429 failover across 2 keys
    const hitKeys: string[] = [];
    let failKey1With429 = false;
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const apikey = reqUrl.searchParams.get("apikey") ?? "";
      hitKeys.push(apikey);

      if (failKey1With429 && apikey === "KEY_ACC_1") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: false, error: "rate_limited" }));
        return;
      }

      res.writeHead(200, {
        "Content-Type": "application/json",
        "x-ratelimit-limit": "60",
        "x-ratelimit-remaining": "58",
      });
      res.end(
        JSON.stringify({
          status: true,
          links: [{ label: "No Watermark", url: "https://cdn.tiktok.com/ok.mp4" }],
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const pool = new JereXdKeyPool(
        ["KEY_ACC_1", "KEY_ACC_2"],
        undefined,
        `http://127.0.0.1:${port}`,
      );

      // Call 1 uses KEY_ACC_1, Call 2 rotates to KEY_ACC_2
      const r1 = await pool.fetchTikTokMedia("https://www.tiktok.com/@a/video/1");
      const r2 = await pool.fetchTikTokMedia("https://www.tiktok.com/@a/video/2");
      expect(r1.meta?.keyIndex).toBe(1);
      expect(r2.meta?.keyIndex).toBe(2);
      expect(hitKeys).toEqual(["KEY_ACC_1", "KEY_ACC_2"]);

      // Call 3 starts on KEY_ACC_1 -> hits 429 -> transparently fails over to KEY_ACC_2!
      failKey1With429 = true;
      const r3 = await pool.fetchTikTokMedia("https://www.tiktok.com/@a/video/3");
      expect(r3.meta?.keyIndex).toBe(2);
      expect(r3.items).toHaveLength(1);
      expect(hitKeys).toEqual(["KEY_ACC_1", "KEY_ACC_2", "KEY_ACC_1", "KEY_ACC_2"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("parses JereXD Facebook, Pinterest, Spotify/Play audio payloads and saves binary PNG from removebg", async () => {
    const fbItems = parseJereXdFacebookPayload({
      status: true,
      title: "FB Reel Test",
      video_hd: "https://video.xx.fbcdn.net/v/hd_reel.mp4",
      video_sd: "https://video.xx.fbcdn.net/v/sd_reel.mp4",
    });
    expect(fbItems).toEqual([
      {
        url: "https://video.xx.fbcdn.net/v/hd_reel.mp4",
        kind: "video",
        ext: ".mp4",
        title: "FB Reel Test",
      },
    ]);

    const pinItems = parseJereXdGenericPayload(
      {
        status: true,
        data: {
          url: "https://www.pinterest.com/pin/123/",
          downloads: [
            {
              direct_url: "https://i.pinimg.com/originals/ab/cd/ef.jpg",
              format: "JPG",
              quality: "HD",
            },
            {
              direct_url: "https://i.pinimg.com/736x/ab/cd/ef.jpg",
              format: "JPG",
              quality: "736x",
            },
          ],
        },
      },
      "image",
    );
    expect(pinItems).toEqual([
      { url: "https://i.pinimg.com/originals/ab/cd/ef.jpg", kind: "image", ext: ".jpg" },
    ]);

    const spotifyTrack = parseJereXdAudioTrackPayload({
      status: true,
      title: "Bohemian Rhapsody",
      artist: "Queen",
      duration: "05:55",
      downloadUrl: "https://cdn.jerexd.my.id/dl/queen.mp3",
    });
    expect(spotifyTrack).toEqual({
      title: "Bohemian Rhapsody",
      artist: "Queen",
      duration: "05:55",
      downloadUrl: "https://cdn.jerexd.my.id/dl/queen.mp3",
    });

    const playTrack = parseJereXdAudioTrackPayload({
      status: true,
      result: {
        title: "Numb",
        channel: "Linkin Park",
        duration: "03:07",
        download_url: "https://cdn.jerexd.my.id/dl/numb.mp3",
        url: "https://www.youtube.com/watch?v=kXYiU_JCYtU",
      },
    });
    expect(playTrack?.artist).toBe("Linkin Park");
    expect(playTrack?.downloadUrl).toBe("https://cdn.jerexd.my.id/dl/numb.mp3");

    // Verify multipart binary PNG handling for /api/tools/removebg
    const fakePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-jerexd-nobg-"));
    const inputImg = path.join(tmpDir, "in.png");
    const outputImg = path.join(tmpDir, "out.png");
    fs.writeFileSync(inputImg, fakePngBytes);

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(fakePngBytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const pool = new JereXdKeyPool(["KEY_TEST_1"], undefined, `http://127.0.0.1:${port}`);
      const res = await pool.removeImageBackground({
        inputFilePath: inputImg,
        destPngPath: outputImg,
      });
      expect(res.filePath).toBe(outputImg);
      expect(fs.readFileSync(outputImg).equals(fakePngBytes)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks Meta DASH VP9 video-only segments, parses proxy token IG reels, and normalizes VP9/WebP/HTML files for WhatsApp", async () => {
    const dashVp9Url =
      "https://instagram.fymq1-2.fna.fbcdn.net/o1/v/t2/f2/m367/AQPdIF0g.mp4?efg=eyJ2ZW5jb2RlX3RhZyI6ImlnLXhwdmRzLmNsaXBzLmlnd3d3LUMzLmRhc2hfcjJldmV2cDktcjFnZW4ydnA5X3E5MCJ9";
    const progressiveH264Url =
      "https://instagram.fsgn5-7.fna.fbcdn.net/o1/v/t2/f2/m86/AQOIiDNp.mp4?efg=eyJ2ZW5jb2RlX3RhZyI6Inhwdl9wcm9ncmVzc2l2ZS5JTlNUQUdSQU0uQzMuQzMuNzIwLmRhc2hfYmFzZWxpbmVfMV92MSJ9";

    expect(isMetaDashOnlyTrackUrl(dashVp9Url)).toBe(true);
    expect(isMetaDashOnlyTrackUrl(progressiveH264Url)).toBe(false);

    // savefromins DASH-only payload must yield 0 playable items so IG falls back to progressive H.264+AAC
    const dashOnlyParsed = parseJereXdInstagramPayload({
      status: true,
      result: {
        urls: [dashVp9Url],
        media: [{ type: "video", format: "mp4", url: dashVp9Url }],
      },
    });
    expect(dashOnlyParsed.items).toEqual([]);

    // /api/downloader/instagram proxy token URLs: [videoToken, sf=mp3 audioToken]
    const proxyParsed = parseJereXdInstagramPayload({
      status: true,
      result: {
        urls: [
          "https://dl.tiktokio.com/download?token=atHsRx0cccHM6Ly9pbnN0YWdyYW0uZmJjZG4ubmV0L28xL3YvdDIvZjIvbTg2L3ZpZDI0Lm1wND9hPTE=",
          "https://dl.tiktokio.com/download?token=atHsRx0caudio&sf=mp3&s=https%3A%2F%2Fwww.instagram.com%2Freel%2FDc0yLSwT-ez%2F",
        ],
      },
    });
    expect(proxyParsed.items).toEqual([
      {
        url: "https://dl.tiktokio.com/download?token=atHsRx0cccHM6Ly9pbnN0YWdyYW0uZmJjZG4ubmV0L28xL3YvdDIvZjIvbTg2L3ZpZDI0Lm1wND9hPTE=",
        kind: "video",
        ext: ".mp4",
      },
    ]);
    expect(proxyParsed.audioUrl).toContain("sf=mp3");

    // End-to-end media-normalizer check: VP9 MP4 -> H.264 MP4, WebP photo -> JPEG, HTML fake MP4 -> dropped
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-norm-"));
    try {
      const vp9Mp4 = path.join(tmpDir, "vp9_sample.mp4");
      execFileSync("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=1:size=320x320:rate=15",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
        "-c:v",
        "libvpx-vp9",
        "-b:v",
        "200k",
        "-c:a",
        "libopus",
        vp9Mp4,
      ]);

      const webpDisguisedAsJpg = path.join(tmpDir, "ig_photo.jpg");
      execFileSync("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=256x256:d=0.1",
        "-frames:v",
        "1",
        "-c:v",
        "libwebp",
        "-f",
        "webp",
        webpDisguisedAsJpg,
      ]);

      const htmlDisguisedAsMp4 = path.join(tmpDir, "broken.mp4");
      fs.writeFileSync(
        htmlDisguisedAsMp4,
        "<!DOCTYPE html><html><head><title>403 Forbidden</title></head><body>Access Denied because CDN token expired with extra padding bytes to exceed 128 byte minimum check.</body></html>",
      );

      const normalized = await normalizeDownloadedFilesForWhatsApp({
        files: [
          { filePath: vp9Mp4, kind: "video" },
          { filePath: webpDisguisedAsJpg, kind: "image" },
          { filePath: htmlDisguisedAsMp4, kind: "video" },
        ],
        jobDir: tmpDir,
        maxBytes: 50 * 1024 * 1024,
      });

      expect(normalized.files).toHaveLength(2);
      expect(normalized.droppedReasons.length).toBeGreaterThanOrEqual(1);

      const videoProbe = await probeMediaFile(normalized.files[0]!.filePath);
      const vStream = videoProbe?.streams?.find((s) => s.codec_type === "video");
      const aStream = videoProbe?.streams?.find((s) => s.codec_type === "audio");
      expect(vStream?.codec_name).toBe("h264");
      expect(vStream?.pix_fmt).toBe("yuv420p");
      expect(aStream?.codec_name).toBe("aac");

      const imgProbe = await probeMediaFile(normalized.files[1]!.filePath);
      expect(imgProbe?.streams?.[0]?.codec_name).toBe("mjpeg");
      expect(normalized.files[1]!.filePath.endsWith(".jpg")).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
