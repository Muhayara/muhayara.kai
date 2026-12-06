import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAiCommand } from "../../src/commands/ai/ai.js";
import { createAiModelCommand } from "../../src/commands/ai/aimodel.js";
import { parseEnv } from "../../src/config/env.js";
import type { BotContext } from "../../src/core/types.js";
import {
  AiService,
  normalizeGeminiModelId,
  type InteractionClientLike,
  type InteractionContentBlock,
} from "../../src/services/ai/ai-service.js";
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
    }> = [];

    let failPrevIdOnce = false;
    let counter = 0;

    const fakeClient: InteractionClientLike = {
      interactions: {
        async create(req) {
          calls.push(req);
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
    expect(calls[0]?.previous_interaction_id).toBeUndefined();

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
    expect(replies.at(-1)).toContain("gemini-4-carbon");

    await aiModelCmd.run(wlCtx, ["gemini-4-argon"], "gemini-4-argon");
    expect(replies.at(-1)).toContain("Hanya *Owner*");
    expect(ai.getActiveModel()).toBe("gemini-4-hydrogen");

    const ownerCtx: BotContext = { ...wlCtx, isOwner: true };
    await aiModelCmd.run(ownerCtx, ["gemini-4-argon"], "gemini-4-argon");
    expect(ai.getActiveModel()).toBe("gemini-4-argon");

    await aiCmd.run(ownerCtx, ["reset"], "reset");
    expect(replies.at(-1)).toMatch(/reset|Belum ada sesi/i);
  });
});
