import { describe, expect, it } from "vitest";
import { extractTikWmMediaItems } from "../../src/services/downloader/providers/tiktok.js";
import {
  detectPlatformFromUrl,
  isAllowedPlatformUrl,
} from "../../src/services/downloader/url-guard.js";

describe("TikTok No-Watermark Downloader Guards & Parser", () => {
  it("recognizes official TikTok domains and rejects spoofed hosts", () => {
    expect(detectPlatformFromUrl("https://vt.tiktok.com/ZSjAbCdEf/")).toBe("tiktok");
    expect(detectPlatformFromUrl("https://vm.tiktok.com/ZMk123456/")).toBe("tiktok");
    expect(detectPlatformFromUrl("https://www.tiktok.com/@user/video/7400000000000000000")).toBe(
      "tiktok",
    );

    expect(isAllowedPlatformUrl("https://evil-tiktok.com/@user/video/1", "tiktok")).toBe(false);
    expect(isAllowedPlatformUrl("http://127.0.0.1/tiktok.com", "tiktok")).toBe(false);
  });

  it("extracts HD no-watermark video, relative URLs, photo slideshows, and MP3 audio", () => {
    const hdVideo = extractTikWmMediaItems({
      code: 0,
      data: {
        title: "Demo HD",
        hdplay: "/video/media/hdplay/12345.mp4",
        play: "https://v16m.tiktokcdn.com/std.mp4",
        music: "https://sf16.tiktokcdn.com/music.mp3",
      },
    });
    expect(hdVideo.items).toEqual([
      {
        url: "https://www.tikwm.com/video/media/hdplay/12345.mp4",
        kind: "video",
        ext: ".mp4",
      },
    ]);

    const audioOnly = extractTikWmMediaItems(
      {
        code: 0,
        data: {
          title: "Sound TikTok",
          music: "https://sf16.tiktokcdn.com/music.mp3",
        },
      },
      "audio",
    );
    expect(audioOnly.items).toEqual([
      {
        url: "https://sf16.tiktokcdn.com/music.mp3",
        kind: "audio",
        ext: ".mp3",
      },
    ]);

    const twentyPhotos = Array.from({ length: 20 }, (_, idx) => `https://p16.tiktokcdn.com/img_${idx}.jpeg`);
    const slideshow = extractTikWmMediaItems({
      code: 0,
      data: {
        title: "Photo Carousel",
        images: twentyPhotos,
      },
    });
    expect(slideshow.items).toHaveLength(15);
    expect(slideshow.truncatedCount).toBe(5);
    expect(slideshow.items[0]?.kind).toBe("image");
  });
});
