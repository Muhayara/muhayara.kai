import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAiCommand } from "../../src/commands/ai/ai.js";
import { createAiModelCommand } from "../../src/commands/ai/aimodel.js";
import { parseEnv } from "../../src/config/env.js";
import type { BotContext } from "../../src/core/types.js";
import {
  AiService,
  normalizeGeminiModelId,
  resolveThinkingLevelForModel,
  type InteractionClientLike,
  type InteractionContentBlock,
  type InteractionRequestOptions,
} from "../../src/services/ai/ai-service.js";
import { createIpv4KeepAliveFetch } from "../../src/services/ai/ipv4-fetch.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { createLogger } from "../../src/utils/logger.js";

describe("Gemini Interactions API Service (.ai & .aimodel + Vision)", () => {
  let db: BotDatabase;
  let tmpDir: string;

  beforeEach(() => {
    db = new BotDatabase(":memory:");
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-ai-test-"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("replaces deprecated legacy Gemini model IDs with gemini-4-hydrogen", () => {
    expect(normalizeGeminiModelId("gemini-2.5-flash")).toEqual({
      model: "gemini-4-hydrogen",
      substitutedFrom: "gemini-2.5-flash",
    });
    expect(normalizeGeminiModelId("gemini-2.0-flash")).toEqual({
      model: "gemini-4-hydrogen",
      substitutedFrom: "gemini-2.0-flash",
    });
    expect(normalizeGeminiModelId("gemini-3.5-flash-lite")).toEqual({
      model: "gemini-3.5-flash-lite",
      substitutedFrom: null,
    });
  });

  it("maintains stateful previous_interaction_id across turns, supports Vision images, and recovers expired sessions", async () => {
    const calls: Array<{
      model: string;
      input: string | readonly InteractionContentBlock[];
      previous_interaction_id?: string;
      generation_config?: { readonly thinking_level?: string };
      options?: InteractionRequestOptions;
    }> = [];

    let failPrevIdOnce = false;
    let counter = 0;

    const fakeClient: InteractionClientLike = {
      interactions: {
        async create(req, options) {
          calls.push({ ...req, options });
          if (failPrevIdOnce && req.previous_interaction_id) {
            failPrevIdOnce = false;
            throw new Error("Interaction expired after 24h retention");
          }
          counter += 1;
          return {
            id: `inter_${counter}`,
            output_text: `Jawaban ke-${counter} dari ${req.model}`,
          };
        },
      },
    };

    const env = parseEnv({
      OWNER_NUMBERS: "6281234567890",
      GEMINI_API_KEY: "AIzaSyFakeTestKey1234567890",
      GEMINI_MODEL: "gemini-4-hydrogen",
    });

    const ai = new AiService(env, db, createLogger("silent"), undefined, fakeClient);

    // Turn 1: Text
    const r1 = await ai.ask({
      chatId: "6281234567890@s.whatsapp.net",
      actorId: "6281234567890@s.whatsapp.net",
      actorName: "Kai",
      prompt: "Halo, nama saya Kai.",
    });
    expect(r1.answer).toBe("Jawaban ke-1 dari gemini-4-hydrogen");
    expect(r1.thinkingLevel).toBe("low");
    expect(calls[0]?.previous_interaction_id).toBeUndefined();
    expect(calls[0]?.generation_config).toEqual({ thinking_level: "low" });
    expect(calls[0]?.options).toEqual({ timeout: 45_000, maxRetries: 0 });

    // Turn 2: Vision + multi-turn previous_interaction_id
    const imgPath = path.join(tmpDir, "router.png");
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const r2 = await ai.ask({
      chatId: "6281234567890@s.whatsapp.net",
      actorId: "6281234567890@s.whatsapp.net",
      actorName: "Kai",
      prompt: "Port berapa yang menyala di foto ini?",
      imageFilePath: imgPath,
      imageMimeType: "image/png",
    });
    expect(r2.usedVision).toBe(true);
    expect(calls[1]?.previous_interaction_id).toBe("inter_1");
    expect(Array.isArray(calls[1]?.input)).toBe(true);
    const blocks = calls[1]?.input as readonly InteractionContentBlock[];
    expect(blocks[1]).toMatchObject({ type: "image", mime_type: "image/png" });

    // Turn 3: Expired previous_interaction_id auto-recovery
    failPrevIdOnce = true;
    const r3 = await ai.ask({
      chatId: "6281234567890@s.whatsapp.net",
      actorId: "6281234567890@s.whatsapp.net",
      actorName: "Kai",
      prompt: "Lanjut pertanyaan baru",
    });
    expect(r3.sessionResetRecovered).toBe(true);
    expect(r3.answer).toBe("Jawaban ke-3 dari gemini-4-hydrogen");

    // Verify .aimodel permissions (whitelist can view list, only Owner can switch model)
    const replies: string[] = [];
    const aiModelCmd = createAiModelCommand(ai, ".");
    const aiCmd = createAiCommand(ai, ".");

    const wlCtx: BotContext = {
      raw: { key: { id: "a1", remoteJid: "628555@s.whatsapp.net" } },
      msgId: "a1",
      chatId: "628555@s.whatsapp.net",
      senderId: "628555@s.whatsapp.net",
      senderPn: "628555@s.whatsapp.net",
      senderLid: null,
      pushName: "Friend",
      isGroup: false,
      isOwner: false,
      isWhitelisted: true,
      text: ".aimodel",
      quoted: null,
      mentions: [],
      reply: async (t) => {
        replies.push(t);
        return "sent";
      },
      react: async () => {},
      sendMedia: async () => undefined,
    };

    await aiModelCmd.run(wlCtx, [], "");
    expect(replies.at(-1)).toContain("gemini-4-hydrogen");
    expect(replies.at(-1)).toContain("gemini-3.8-flash");
    expect(replies.at(-1)).toContain("gemini-4-carbon");

    await aiModelCmd.run(wlCtx, ["gemini-4-argon"], "gemini-4-argon");
    expect(replies.at(-1)).toContain("Hanya *Owner*");
    expect(ai.getActiveModel()).toBe("gemini-4-hydrogen");

    const ownerCtx: BotContext = { ...wlCtx, isOwner: true };
    await aiModelCmd.run(ownerCtx, ["gemini-3.8-flash"], "gemini-3.8-flash");
    expect(ai.getActiveModel()).toBe("gemini-3.8-flash");
    expect(replies.at(-1)).toContain("gemini-3.8-flash");

    await aiModelCmd.run(ownerCtx, ["think", "medium"], "think medium");
    expect(ai.getThinkingLevel()).toBe("medium");
    expect(ai.getEffectiveThinkingLevel()).toBe("medium");

    // Switching model starts a fresh interaction instead of carrying previous model's thought signature
    await ai.ask({
      chatId: "6281234567890@s.whatsapp.net",
      actorId: "6281234567890@s.whatsapp.net",
      actorName: "Kai",
      prompt: "Tes setelah ganti model ke gemini-3.8-flash",
    });
    expect(calls.at(-1)?.previous_interaction_id).toBeUndefined();

    // `.aimodel fast` shortcut sets gemini-3.5-flash-lite + minimal
    await aiModelCmd.run(ownerCtx, ["fast"], "fast");
    expect(ai.getActiveModel()).toBe("gemini-3.5-flash-lite");
    expect(ai.getEffectiveThinkingLevel()).toBe("minimal");

    await aiCmd.run(ownerCtx, ["reset"], "reset");
    expect(replies.at(-1)).toMatch(/reset|Belum ada sesi/i);
  });

  it("clamps incompatible thinking_level per model and fails fast on timeouts without double recovery retry", async () => {
    expect(resolveThinkingLevelForModel("gemini-4-hydrogen", "minimal")).toBe("low");
    expect(resolveThinkingLevelForModel("gemini-3.8-flash", "minimal")).toBe("low");
    expect(resolveThinkingLevelForModel("gemini-3.8-flash", "xhigh")).toBe("high");
    expect(resolveThinkingLevelForModel("gemini-3.5-flash-lite", "minimal")).toBe("minimal");
    expect(normalizeGeminiModelId("gemini-3.8-flash")).toEqual({
      model: "gemini-3.8-flash",
      substitutedFrom: null,
    });

    let callCount = 0;
    const timeoutClient: InteractionClientLike = {
      interactions: {
        async create() {
          callCount += 1;
          if (callCount === 1) {
            return { id: "inter_seed", output_text: "Siap!" };
          }
          const err = new Error("Request timed out");
          err.name = "RequestTimeoutError";
          throw err;
        },
      },
    };

    const env = parseEnv({
      OWNER_NUMBERS: "6281234567890",
      GEMINI_API_KEY: "AIzaSyFakeTestKey1234567890",
      GEMINI_MODEL: "gemini-4-hydrogen",
      GEMINI_TIMEOUT_MS: "25000",
    });

    const ai = new AiService(env, db, createLogger("silent"), undefined, timeoutClient);
    await ai.ask({
      chatId: "6281234567890@s.whatsapp.net",
      actorId: "6281234567890@s.whatsapp.net",
      actorName: "Kai",
      prompt: "halo",
    });

    await expect(
      ai.ask({
        chatId: "6281234567890@s.whatsapp.net",
        actorId: "6281234567890@s.whatsapp.net",
        actorName: "Kai",
        prompt: "halo lagi",
      }),
    ).rejects.toThrow(/Waktu tunggu ke server Gemini.*25 detik/);

    // Must NOT retry cleanly a second time when failure was a timeout
    expect(callCount).toBe(2);
  });

  it("executes IPv4 keep-alive fetch with gzip response decompression cleanly", async () => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { hello?: string };
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, echo: parsed.hello })));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(gz);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const customFetch = createIpv4KeepAliveFetch();
      const resp = await customFetch(`http://127.0.0.1:${addr.port}/v1/interactions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hello: "cepat" }),
      });
      expect(resp.status).toBe(200);
      const json = (await resp.json()) as { ok: boolean; echo: string };
      expect(json).toEqual({ ok: true, echo: "cepat" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it("bounds AI wire and decoded sizes, preserves codecs and does not retry failed requests", async () => {
  const text = Buffer.from('{"ok":true}');
  const big = Buffer.alloc(8 * 1024 * 1024 + 1, 32);
  const encodings = new Map([
    ["/br", zlib.brotliCompressSync(text)], ["/deflate", zlib.deflateSync(text)],
    ["/raw", zlib.deflateRawSync(text)], ["/gzip", zlib.gzipSync(big)],
  ]);
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    const route = req.url!;
    calls.push(route);
    if (route === "/cut") {
      res.writeHead(200, { "content-length": 500 });
      res.write("x");
      setImmediate(() => res.destroy());
    } else if (route === "/hold") {
      res.write("partial");
    } else if (route === "/big") res.end(big);
    else if (route === "/chunks") { res.write(big); res.end(); }
    else {
      res.setHeader("content-encoding", route === "/raw" ? "deflate" : route.slice(1));
      res.end(encodings.get(route));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + (server.address() as {port: number}).port;
    const fetchAI = createIpv4KeepAliveFetch();
    for (const route of ["/br", "/deflate", "/raw"]) {
      const result = await fetchAI(url + route);
      expect(result.headers.has("content-encoding")).toBe(false);
      expect(await result.json()).toEqual({ ok: true });
    }
    for (const route of ["/big", "/chunks", "/gzip", "/cut", "/hold"]) {
      await expect(fetchAI(url + route, { signal: AbortSignal.timeout(route === "/hold" ? 100 : 2000) }))
        .rejects.toThrow(route === "/big" || route === "/chunks" ? /8 MiB/ : /./);
    }
    expect(calls).toHaveLength(8);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
