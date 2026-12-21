import { ApiQuota } from "../../src/services/health/quota.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudConvert } from "../../src/services/media/cloudconvert.js";

vi.mock("node:dns/promises", () => ({
  default: { lookup: async () => [{ address: "8.8.8.8", family: 4 }] },
}));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wa-cloud-test-"));
  writeFileSync(join(root, "private.jpg"), "synthetic");
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const storage = "https://cloudconvert-files.s3.eu-central-1.amazonaws.com";
const run = () => cloudConvert("test-key", join(root, "private.jpg"), join(root, "result.jpg"), {
  engine: "imagemagick", input_format: "jpg", output_format: "jpg", strip: true, quality: 78,
}, 9);

function create(url = storage + "/upload") {
  return Response.json({ data: { id: "job123", status: "waiting", tasks: [{
    operation: "import/upload", result: { form: { url, parameters: { key: "signed", acl: "private" } } },
  }] } });
}
function finish(url = storage + "/result", size?: number) {
  return Response.json({ data: { id: "job123", status: "finished", tasks: [{
    operation: "export/url", result: { files: [{ url, size }] },
  }] } });
}
function mock(...responses: Response[]) {
  const request = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
  for (const response of responses) request.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", request);
  return request;
}

it("streams an anonymous file last and keeps the bearer token off both storage calls", async () => {
  const fetcher = mock(create(), new Response(null, { status: 201 }), finish(), new Response(Buffer.from("result")));
  await expect(run()).resolves.toBe(true);
  const calls = fetcher.mock.calls;
  expect(calls.map(c => c[1]?.method)).toEqual(["POST", "POST", "GET", "GET", "DELETE"]);
  expect(calls[0]![1]?.redirect).toBe("error");
  const form = calls[1]![1]?.body as FormData;
  expect(Array.from(form.keys())).toEqual(["key", "acl", "file"]);
  expect((form.get("file") as File).name).toBe("input.jpg");
  for (const [i, [, opts]] of calls.entries()) {
    expect(new Headers(opts?.headers).get("authorization")).toBe([1, 3].includes(i) ? null : "Bearer test-key");
  }
  expect(readFileSync(join(root, "result.jpg"), "utf8")).toBe("result");
});

it.each([401, 402, 403, 422, 429, 500])("redacts HTTP %i failures without repeating job creation", async status => {
  const fetcher = mock(new Response("private response", { status }));
  await expect(run()).rejects.toThrow(/^(?!.*private).*CloudConvert/);
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each(["https://other.s3.eu-central-1.amazonaws.com/upload", "http://upload.cloudconvert.com",
  "https://cloudconvert.com.invalid/upload", "https://user@upload.cloudconvert.com"])(
  "rejects an invalid storage destination %s before transfer", async url => {
    const fetcher = mock(create(url));
    await expect(run()).rejects.toThrow("tidak valid");
    expect(fetcher.mock.calls.map(c => c[1]?.method)).toEqual(["POST", "DELETE"]);
  });

it("rejects substituted download URLs and still deletes the job", async () => {
  const fetcher = mock(create(), new Response(), finish("https://example.invalid/test"));
  await expect(run()).rejects.toThrow("tidak valid");
  expect(fetcher.mock.calls.map(c => c[1]?.method)).toEqual(["POST", "POST", "GET", "DELETE"]);
});

it("skips a known larger result", async () => {
  const fetcher = mock(create(), new Response(), finish(undefined, 10));
  await expect(run()).resolves.toBe(false);
  expect(fetcher.mock.calls.at(-1)?.[1]?.method).toBe("DELETE");
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("caps the actual response and deletes the job when size is missing", async () => {
  const fetcher = mock(create(), new Response(), finish(), new Response(Buffer.from("0123456789")));
  await expect(run()).resolves.toBe(false);
  expect(fetcher.mock.calls.at(-1)?.[1]?.method).toBe("DELETE");
});

it("rejects an upload redirect without resending the file", async () => {
  const fetcher = mock(create(), Response.redirect("https://example.invalid"));
  await expect(run()).rejects.toThrow("CloudConvert");
  expect(fetcher.mock.calls.map(c => c[1]?.method)).toEqual(["POST", "POST", "DELETE"]);
});

it("reserves one CloudConvert job across duplicate messages and observes HTTP 429", async () => {
  const db = new BotDatabase(":memory:");
  try {
    const quota = new ApiQuota(db);
    const ctx = { chatId: "room", senderId: "user", msgId: "job" };
    const request = mock(new Response("busy", { status: 429, headers: { "retry-after": "35" } }));
    const jobs = await Promise.allSettled([quota.run(ctx, run), quota.run(ctx, run)]);
    expect(jobs.every(j => j.status === "rejected")).toBe(true);
    expect(request).toHaveBeenCalledOnce();
    expect(quota.report()).toMatch(/CloudConvert 1\/∞ • 1 • 3[45] dtk/);
    expect(quota.check("compress", [], true, { ...ctx, chatId: "other" })).toContain("dibatasi");
  } finally { db.close(); }
});
