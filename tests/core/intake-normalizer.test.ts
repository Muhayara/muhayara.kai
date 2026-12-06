import { proto } from "@whiskeysockets/baileys";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IntakeFilter } from "../../src/core/intake.js";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import { BotDatabase } from "../../src/services/db/store.js";

describe("IntakeFilter & normalizeInboundMessage (Slice 1 DM-Only)", () => {
  let db: BotDatabase;
  const nowMs = 1_765_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  beforeEach(() => {
    db = new BotDatabase(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  it("rejects non-notify history syncs, status broadcasts, and group chats when dmOnly is true", () => {
    const intake = new IntakeFilter({ dmOnly: true, botStartedAtMs: nowMs });

    expect(
      intake.accept({
        upsertType: "append",
        msg: { key: { id: "m1", remoteJid: "628111@s.whatsapp.net" }, message: { conversation: "!ping" }, messageTimestamp: nowSec },
      }),
    ).toEqual({ ok: false, reason: "not_notify" });

    expect(
      intake.accept({
        upsertType: "notify",
        msg: { key: { id: "m2", remoteJid: "status@broadcast" }, message: { conversation: "hi" }, messageTimestamp: nowSec },
      }),
    ).toEqual({ ok: false, reason: "ignored_chat" });

    expect(
      intake.accept({
        upsertType: "notify",
        msg: { key: { id: "m3", remoteJid: "120363000000@g.us" }, message: { conversation: "!ping" }, messageTimestamp: nowSec },
      }),
    ).toEqual({ ok: false, reason: "group_disabled" });
  });

  it("blocks bot self-sent message IDs, deduplicates repeated IDs, and tolerates 60s clock skew on Long timestamps", () => {
    const intake = new IntakeFilter({ dmOnly: true, botStartedAtMs: nowMs, clockSkewGraceMs: 60_000 });
    intake.markBotSent("BOT_SENT_1");

    expect(
      intake.accept({
        upsertType: "notify",
        msg: { key: { id: "BOT_SENT_1", remoteJid: "628111@s.whatsapp.net", fromMe: true }, message: { conversation: "!ping" }, messageTimestamp: nowSec },
      }),
    ).toEqual({ ok: false, reason: "self_echo" });

    // Protobuf Long-like timestamp 30s behind botStartedAtMs (within 60s grace)
    const msg = {
      key: { id: "USER_MSG_1", remoteJid: "628111@s.whatsapp.net", fromMe: false },
      message: { conversation: "!ping" },
      messageTimestamp: { low: nowSec - 30, high: 0, unsigned: true },
    };

    expect(intake.accept({ upsertType: "notify", msg })).toEqual({ ok: true });
    expect(intake.accept({ upsertType: "notify", msg })).toEqual({ ok: false, reason: "duplicate" });
  });

  it("unwraps nested ephemeral messages and resolves @lid DM sender to canonical PN for Owner/Whitelist", () => {
    db.upsertJidMapping("778899@lid", "6281234567890@s.whatsapp.net");
    const replies: string[] = [];

    const ctx = normalizeInboundMessage({
      msg: {
        key: {
          id: "MSG_LID_1",
          remoteJid: "778899:4@lid",
          fromMe: false,
        },
        pushName: "Kai",
        message: {
          ephemeralMessage: {
            message: {
              extendedTextMessage: {
                text: "!ping sekarang",
                contextInfo: {
                  stanzaId: "QUOTED_1",
                  participant: "628999888777@s.whatsapp.net",
                  quotedMessage: { conversation: "halo sebelumnya" },
                },
              },
            },
          },
        },
      },
      ownerNumbers: ["6281234567890"],
      store: db,
      responder: {
        reply: async (_chatId, text) => {
          replies.push(text);
          return "SENT_1";
        },
        react: async () => {},
      },
    });

    expect(ctx).not.toBeNull();
    expect(ctx?.senderId).toBe("6281234567890@s.whatsapp.net");
    expect(ctx?.senderLid).toBe("778899@lid");
    expect(ctx?.isOwner).toBe(true);
    expect(ctx?.isWhitelisted).toBe(true);
    expect(ctx?.text).toBe("!ping sekarang");
    expect(ctx?.quoted?.text).toBe("halo sebelumnya");
  });

  it("handles real Baileys proto.Message instances where prototype defines protocolMessage=null and conversation=''", () => {
    const intake = new IntakeFilter({ dmOnly: true, botStartedAtMs: nowMs });

    const realExtendedProto = proto.Message.fromObject({
      extendedTextMessage: {
        text: "!ping",
      },
    }) as unknown as Record<string, unknown>;

    const inboundMsg = {
      key: { id: "PROTO_MSG_1", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
      messageTimestamp: nowSec,
      message: realExtendedProto,
    };

    expect(intake.accept({ upsertType: "notify", msg: inboundMsg })).toEqual({ ok: true });

    const ctx = normalizeInboundMessage({
      msg: inboundMsg,
      ownerNumbers: ["6281234567890"],
      store: db,
      responder: {
        reply: async () => "SENT_PROTO",
        react: async () => {},
      },
    });

    expect(ctx?.text).toBe("!ping");
    expect(ctx?.isOwner).toBe(true);

    // Real protocolMessage (e.g. REVOKE / APP_STATE_SYNC_KEY_SHARE) must still be rejected
    const realProtocolOnly = proto.Message.fromObject({
      protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE },
    }) as unknown as Record<string, unknown>;

    expect(
      intake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "PROTO_REV_1", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
          messageTimestamp: nowSec,
          message: realProtocolOnly,
        },
      }),
    ).toEqual({ ok: false, reason: "empty_message" });
  });
});
