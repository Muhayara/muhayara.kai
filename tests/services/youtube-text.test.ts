import { expect, it, vi } from "vitest";
import { youtubeText } from "../../src/services/ai/youtube-text.js";
import { runYtDlp } from "../../src/services/downloader/ytdlp-runner.js";
import { safeFetchFollowingRedirects, streamHttpDownload } from "../../src/services/downloader/url-guard.js";

vi.mock("../../src/services/downloader/ytdlp-runner.js", async importOriginal => ({
  ...await importOriginal<object>(), runYtDlp: vi.fn(),
}));
vi.mock("../../src/services/downloader/url-guard.js", async importOriginal => ({
  ...await importOriginal<object>(), assertSafePublicUrl: vi.fn(), safeFetchFollowingRedirects: vi.fn(),
  streamHttpDownload: vi.fn(),
}));

const manual = "https://www.youtube.com/manual";
const auto = "https://www.youtube.com/automatic";
function respond(data: object) {
  vi.mocked(runYtDlp).mockResolvedValueOnce({ stdout: JSON.stringify(data), code: 0, stderr: "", timedOut: false });
}
function captions(url: string, status = 200) {
  vi.mocked(safeFetchFollowingRedirects).mockResolvedValueOnce({ response: Response.json({
    events: [{ segs: [{ utf8: "test" }] }],
  }, { status }), finalUrl: url });
}
const tracks = { duration: 150, subtitles: { en: [{ url: manual, ext: "json3" }] },
  automatic_captions: { id: [{ url: auto, ext: "json3" }] } };

it("tries manual before automatic and caches the transcript across URL aliases", async () => {
  respond(tracks);
  captions(manual, 403);
  captions(auto);
  expect(await youtubeText("https://youtu.be/11111111111")).toBe("test");
  expect(await youtubeText("https://youtube.com/watch?v=11111111111")).toBe("test");
  expect(vi.mocked(safeFetchFollowingRedirects).mock.calls.map(call => call[0])).toEqual([manual, auto]);
  expect(runYtDlp).toHaveBeenCalledOnce();
});

it("retries missing captions once without downloading media", async () => {
  respond({ duration: 80 });
  respond(tracks);
  captions(manual);
  expect(await youtubeText("https://youtu.be/22222222222")).toBe("test");
  expect(streamHttpDownload).not.toHaveBeenCalled();
});

it("refuses a long audio download or a non-Google video host", async () => {
  for (const duration of [301, 100]) {
    respond({ duration, url: "https://localhost/audio" });
    await expect(youtubeText("https://youtu.be/33333333333", "audio")).rejects.toThrow();
  }
  expect(streamHttpDownload).not.toHaveBeenCalled();
});

it("stops on rate limit", async () => {
  respond(tracks);
  captions(manual, 429);
  await expect(youtubeText("https://youtu.be/44444444444")).rejects.toThrow("membatasi");
});
