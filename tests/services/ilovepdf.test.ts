import { ApiQuota } from "../../src/services/health/quota.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createPdfApi } from "../../src/services/media/ilovepdf.js";

vi.mock("node:dns/promises", () => ({
  default: { lookup: async () => [{ address: "8.8.8.8", family: 4 }] },
}));
const root = mkdtempSync(join(tmpdir(), "wa-ilove-"));
const file = (name: string) => join(root, name);
const api = createPdfApi("test-only")!;
const output = file("result.pdf");
const compress = () => api("compress", [file("first.pdf")], output);
beforeAll(() => {
  const python = existsSync(".venv/bin/python") ? ".venv/bin/python" : "python3";
  execFileSync(python, ["-I", "tests/fixtures/pdf.py", root]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); });

function mockApi(server = "api42.ilovepdf.com") {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ token: "test.token" }))
    .mockResolvedValueOnce(Response.json({ server, task: "test_task" }))
    .mockImplementation(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", request);
  return request;
}

function withResult(response: Response) {
  return mockApi()
    .mockResolvedValueOnce(Response.json({ server_filename: "file123.pdf" }))
    .mockResolvedValueOnce(Response.json({ status: "TaskSuccess", output_filenumber: 1 }))
    .mockResolvedValueOnce(response);
}

it("authenticates, uses anonymous filenames, verifies output and deletes the task", async () => {
  const request = withResult(new Response(new Uint8Array(readFileSync(file("first.pdf")))));
  await expect(compress()).resolves.toBe(1);
  const calls = request.mock.calls;
  expect(calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/v1/auth", "/v1/start/compress", "/v1/upload", "/v1/process", "/v1/download/test_task", "/v1/task/test_task",
  ]);
  const form = calls[2]![1]?.body as FormData;
  expect((form.get("file") as File).name).toBe("input-1.pdf");
  expect(calls[2]![1]?.redirect).toBe("error");
  expect(JSON.parse(String(calls[3]![1]?.body))).toMatchObject({ compression_level: "recommended" });
  expect(calls.at(-1)?.[1]?.method).toBe("DELETE");
});

it("validates the entire batch before authentication", async () => {
  const request = mockApi();
  expect(createPdfApi("   ")).toBeUndefined();
  await expect(api("merge", [file("first.pdf"), file("signed.pdf")], output)).rejects.toThrow("tanda tangan");
  await expect(api("merge", [file("wide.pdf"), file("second.pdf")], output)).rejects.toThrow("100 halaman");
  expect(request).not.toHaveBeenCalled();
});

it("does not send files or JWT to an untrusted task host", async () => {
  const request = mockApi("api42.ilovepdf.com.invalid");
  await expect(compress()).rejects.toThrow("tidak valid");
  expect(request).toHaveBeenCalledTimes(2);
});

it("does not retry a rate limited process, even if cleanup fails", async () => {
  const request = mockApi()
    .mockResolvedValueOnce(Response.json({ server_filename: "file123.pdf" }))
    .mockResolvedValueOnce(new Response("private error", { status: 429 }))
    .mockRejectedValueOnce(new Error("cleanup failed"));
  const db = new BotDatabase(":memory:");
  try {
    const ctx = { chatId: "group", senderId: "author", msgId: "job" };
    const quota = new ApiQuota(db);
    await expect(quota.run(ctx, compress)).rejects.toThrow("Kredit atau batas");
    expect(quota.report()).toContain("iLoveAPI 1/∞ • 1");
  } finally { db.close(); }
  expect(request).toHaveBeenCalledTimes(5);
  expect(request.mock.calls.at(-1)?.[1]?.method).toBe("DELETE");
});

it("blocks download redirects even within the same host", async () => {
  const request = withResult(Response.redirect("https://api42.ilovepdf.com/unsafe"));
  await expect(compress()).rejects.toThrow("tidak valid");
  expect(request).toHaveBeenCalledTimes(6);
  expect(request.mock.calls.at(-1)?.[1]?.method).toBe("DELETE");
});

it("refuses a valid PDF with a different page count", async () => {
  withResult(new Response(new Uint8Array(readFileSync(file("wide.pdf")))));
  await expect(compress()).rejects.toThrow("Jumlah halaman");
});
