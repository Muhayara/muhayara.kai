import { proto } from "@whiskeysockets/baileys";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createQcCommand, createQcTimpaCommand } from "../../src/commands/media/qc.js";
import { IntakeFilter } from "../../src/core/intake.js";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import {
  BotDatabase,
  CONTACT_NAME_PRIORITY,
  PROFILE_NAME_PRIORITY,
  USERNAME_PRIORITY,
} from "../../src/services/db/store.js";
import type { StickerService } from "../../src/services/media/sticker-service.js";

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
    intake.markBotSent("BOT_SENT_1", "628111@s.whatsapp.net");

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

  it("silently rejects unwhitelisted groups, allows Owner bootstrap .add, and grants group whitelist context to members (Slice 2)", () => {
    const allowedGroupJid = "120363010101@g.us";
    const unknownGroupJid = "120363099999@g.us";

    db.addWhitelistedGroup({
      jid: allowedGroupJid,
      name: "Grup Riset",
      addedBy: "6281234567890@s.whatsapp.net",
    });

    const intake = new IntakeFilter({
      dmOnly: false,
      botStartedAtMs: nowMs,
      isGroupWhitelisted: (jid) => db.isGroupWhitelisted(jid),
      canOwnerBootstrapGroup: (msg) =>
        msg.key?.participant === "6281234567890@s.whatsapp.net" &&
        (msg.message as { conversation?: string } | undefined)?.conversation === ".add",
    });

    // 1. Unknown group from random member -> silently ignored with group_not_whitelisted
    expect(
      intake.accept({
        upsertType: "notify",
        msg: {
          key: {
            id: "GRP_STRANGER_1",
            remoteJid: unknownGroupJid,
            participant: "628777000111@s.whatsapp.net",
            fromMe: false,
          },
          messageTimestamp: nowSec,
          message: { conversation: ".ping" },
        },
      }),
    ).toEqual({ ok: false, reason: "group_not_whitelisted" });

    // 2. Owner typing .add directly inside unknown group -> allowed via bootstrap hook
    expect(
      intake.accept({
        upsertType: "notify",
        msg: {
          key: {
            id: "GRP_OWNER_BOOT_1",
            remoteJid: unknownGroupJid,
            participant: "6281234567890@s.whatsapp.net",
            fromMe: false,
          },
          messageTimestamp: nowSec,
          message: { conversation: ".add" },
        },
      }),
    ).toEqual({ ok: true });

    // 3. Member inside whitelisted group -> accepted and normalized with isWhitelisted=true, isOwner=false
    const memberMsg = {
      key: {
        id: "GRP_MEMBER_1",
        remoteJid: allowedGroupJid,
        participant: "628777000111@s.whatsapp.net",
        fromMe: false,
      },
      pushName: "Anggota Grup",
      messageTimestamp: nowSec,
      message: { conversation: ".ping" },
    };

    expect(intake.accept({ upsertType: "notify", msg: memberMsg })).toEqual({ ok: true });

    const ctx = normalizeInboundMessage({
      msg: memberMsg,
      ownerNumbers: ["6281234567890"],
      store: db,
      responder: {
        reply: async () => "SENT_GRP",
        react: async () => {},
      },
    });

    expect(ctx?.isGroup).toBe(true);
    expect(ctx?.isWhitelistedGroup).toBe(true);
    expect(ctx?.isWhitelisted).toBe(true);
    expect(ctx?.isOwner).toBe(false);
    expect(ctx?.chatId).toBe(allowedGroupJid);
    expect(ctx?.senderId).toBe("628777000111@s.whatsapp.net");
  });

  it("blocks duplicate WhatsApp [HD] Video / Image dual-upload child stanzas while allowing MEDIA_ALBUM captions", () => {
    const intake = new IntakeFilter({ dmOnly: true, botStartedAtMs: nowMs });

    // 1. Parent SD upload arrives first -> accepted
    expect(
      intake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "HD_PARENT_1", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
          messageTimestamp: nowSec,
          message: {
            videoMessage: { caption: ".ssound", mimetype: "video/mp4" },
          },
        },
      }),
    ).toEqual({ ok: true });

    // 2. 8 seconds later, HD child stanza arrives wrapped in associatedChildMessage (HD_VIDEO_DUAL_UPLOAD = 5) -> rejected!
    expect(
      intake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "HD_CHILD_2", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
          messageTimestamp: nowSec + 8,
          message: {
            associatedChildMessage: {
              message: {
                videoMessage: { caption: ".ssound", mimetype: "video/mp4" },
                messageContextInfo: {
                  messageAssociation: {
                    associationType: 5, // HD_VIDEO_DUAL_UPLOAD
                    parentMessageKey: { id: "HD_PARENT_1" },
                  },
                },
              },
            },
          },
        },
      }),
    ).toEqual({ ok: false, reason: "duplicate" });

    // 3. Even without associatedChildMessage wrapper, messageAssociation HD_IMAGE_DUAL_UPLOAD (10) / HEVC (19) is rejected
    expect(
      intake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "HEVC_CHILD_3", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
          messageTimestamp: nowSec + 9,
          message: {
            videoMessage: { caption: ".ssound", mimetype: "video/mp4" },
            messageContextInfo: {
              messageAssociation: {
                associationType: 19, // HEVC_VIDEO_DUAL_UPLOAD
                parentMessageKey: { id: "HD_PARENT_1" },
              },
            },
          },
        },
      }),
    ).toEqual({ ok: false, reason: "duplicate" });

    // 4. Multi-photo MEDIA_ALBUM (associationType = 1) child #0 with caption is still accepted once!
    expect(
      intake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "ALBUM_PARENT_1", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
          messageTimestamp: nowSec,
          message: {
            albumMessage: { expectedImageCount: 2 },
          },
        },
      }),
    ).toEqual({ ok: true });

    expect(
      intake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "ALBUM_ITEM_0", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false },
          messageTimestamp: nowSec,
          message: {
            associatedChildMessage: {
              message: {
                imageMessage: { caption: ".s", mimetype: "image/jpeg" },
                messageContextInfo: {
                  messageAssociation: {
                    associationType: 1, // MEDIA_ALBUM
                    parentMessageKey: { id: "ALBUM_PARENT_1" },
                    messageIndex: 0,
                  },
                },
              },
            },
          },
        },
      }),
    ).toEqual({ ok: true });
  });

  it("uses botSelfJid when fromMe is true in a DM so replying .qc to a partner never swaps in own name or leaks phone/JID", async () => {
    const myJid = "12025550110@s.whatsapp.net";
    const myLid = "999888777666@lid";
    const johnJid = "6281122334455@s.whatsapp.net";
    const johnLid = "100000000000022@lid";

    db.upsertJidMapping(johnLid, johnJid);
    // Fallback contact name masuk lebih dulu, lalu nama profil asli (notify/pushName) menimpanya
    db.upsertProfileName(johnLid, "John Kontak", { overwrite: false });
    expect(db.getProfileName(johnJid)).toBe("John Kontak");

    db.upsertProfileName(johnJid, "John Profile WA", { overwrite: true });
    expect(db.getProfileName(johnLid)).toBe("John Profile WA");
    expect(db.getProfileName(johnJid)).toBe("John Profile WA");

    // Fallback contact name baru TIDAK boleh menimpa nama profil asli yang sudah ada
    db.upsertProfileName(johnLid, "Nama Kontak Lama", { overwrite: false });
    expect(db.getProfileName(johnLid)).toBe("John Profile WA");

    const ctx = normalizeInboundMessage({
      msg: {
        key: {
          id: "SELF_DM_QC_1",
          remoteJid: johnJid,
          fromMe: true,
        },
        pushName: "$nurhafizh",
        message: {
          extendedTextMessage: {
            text: ".qc",
            contextInfo: {
              stanzaId: "JOHN_MSG_1",
              participant: johnLid,
              quotedMessage: { conversation: "Astaga" },
            },
          },
        },
      },
      ownerNumbers: ["12025550110"],
      botSelfJid: myJid,
      botSelfLid: myLid,
      botSelfName: "$nurhafizh",
      store: db,
      responder: {
        reply: async () => "SENT",
        react: async () => {},
        sendMedia: async () => "SENT_STICKER",
      },
    });

    expect(ctx).not.toBeNull();
    // senderId wajib identitas bot sendiri, BUKAN lawan chat (johnJid)
    expect(ctx?.senderId).toBe(myJid);
    expect(ctx?.chatId).toBe(johnJid);
    expect(ctx?.quoted?.senderId).toBe(johnJid);
    expect(ctx?.quoted?.senderName).toBe("John Profile WA");

    const captured: Array<{ senderName: string; text: string; theme?: string }> = [];
    const fakeStickerService = {
      createQuoteChatSticker: async (opts: { senderName: string; text: string; theme?: "dark" | "light" }) => {
        captured.push(opts);
        return { filePath: "/tmp/fake.webp", isAnimated: false, cleanup: () => {} };
      },
    } as unknown as StickerService;

    const qcCmd = createQcCommand(fakeStickerService, ".");
    const qctCmd = createQcTimpaCommand(fakeStickerService, ".");
    expect(qctCmd.aliases).toContain("qctimpa");

    await qcCmd.run(ctx!, [], "");
    expect(captured[0]).toEqual(
      expect.objectContaining({ senderName: "John Profile WA", text: "Astaga", theme: "dark" }),
    );

    // Reply + `.qc kai` (tanpa '|') harus mengubah NAMA saja, pesan tetap dari yang di-reply!
    await qcCmd.run(ctx!, ["kai"], "kai");
    expect(captured[1]).toEqual(
      expect.objectContaining({ senderName: "kai", text: "Astaga", theme: "dark" }),
    );

    // Reply + `.qc putih John Kustom` mengubah tema + nama saja, teks tetap dari reply
    await qcCmd.run(ctx!, ["putih", "John", "Kustom"], "putih John Kustom");
    expect(captured[2]).toEqual(
      expect.objectContaining({ senderName: "John Kustom", text: "Astaga", theme: "light" }),
    );

    // Reply + `.qc kai | pesan baru` mengubah nama sekaligus teks
    await qcCmd.run(ctx!, ["kai", "|", "pesan", "baru"], "kai | pesan baru");
    expect(captured[3]).toEqual(
      expect.objectContaining({ senderName: "kai", text: "pesan baru", theme: "dark" }),
    );

    // Reply + `.qct pesan timpa` / `.qctimpa` menimpa isi pesan saja tanpa mengubah foto & nama pengirim
    await qctCmd.run(ctx!, ["pesan", "timpa"], "pesan timpa");
    expect(captured[4]).toEqual(
      expect.objectContaining({ senderName: "John Profile WA", text: "pesan timpa", theme: "dark" }),
    );

    await qctCmd.run(ctx!, ["putih", "a", "|", "b"], "putih a | b");
    expect(captured[5]).toEqual(
      expect.objectContaining({ senderName: "John Profile WA", text: "a | b", theme: "light" }),
    );

    // Jika pengirim yang di-reply belum ada di DB sama sekali -> wajib 'Pengguna', TIDAK pernah bocor nomor/JID
    const strangerCtx = normalizeInboundMessage({
      msg: {
        key: {
          id: "SELF_DM_QC_2",
          remoteJid: "6287778889990@s.whatsapp.net",
          fromMe: true,
        },
        pushName: "$nurhafizh",
        message: {
          extendedTextMessage: {
            text: ".qc",
            contextInfo: {
              stanzaId: "STRANGER_MSG_1",
              participant: "555444333222111@lid",
              quotedMessage: { conversation: "Halo anonim" },
            },
          },
        },
      },
      ownerNumbers: ["12025550110"],
      botSelfJid: myJid,
      botSelfLid: myLid,
      botSelfName: "$nurhafizh",
      store: db,
      responder: {
        reply: async () => "SENT",
        react: async () => {},
        sendMedia: async () => "SENT_STICKER",
      },
    });

    await qcCmd.run(strangerCtx!, [], "");
    expect(captured[6]).toEqual(
      expect.objectContaining({ senderName: "Pengguna", text: "Halo anonim" }),
    );
    expect(captured[6]?.senderName).not.toMatch(/\d{7,}|@/);

    // Tanpa reply: `.qc santai dulu bro` pakai nama sendiri, sedangkan `.qct` tanpa reply menolak dengan bantuan
    const replies: string[] = [];
    const directCtx = normalizeInboundMessage({
      msg: {
        key: {
          id: "SELF_DIRECT_QC_1",
          remoteJid: myJid,
          fromMe: true,
        },
        pushName: "$nurhafizh",
        message: { conversation: ".qc santai dulu bro" },
      },
      ownerNumbers: ["12025550110"],
      botSelfJid: myJid,
      botSelfLid: myLid,
      botSelfName: "$nurhafizh",
      store: db,
      responder: {
        reply: async (_chatId, text) => {
          replies.push(text);
          return "SENT";
        },
        react: async () => {},
        sendMedia: async () => "SENT_STICKER",
      },
    });

    await qcCmd.run(directCtx!, ["santai", "dulu", "bro"], "santai dulu bro");
    expect(captured[7]).toEqual(
      expect.objectContaining({ senderName: "$nurhafizh", text: "santai dulu bro", theme: "dark" }),
    );

    const beforeCount = captured.length;
    await qctCmd.run(directCtx!, ["halo"], "halo");
    expect(captured.length).toBe(beforeCount);
    expect(replies.at(-1)).toContain(".qct");
  });

  it("enforces 3-tier display name priority (profile > @username > saved contact) and allows @username in .qc while blocking JIDs", async () => {
    const jamalPn = "6281299988877@s.whatsapp.net";
    const jamalLid = "444333222111000@lid";
    db.upsertJidMapping(jamalLid, jamalPn);

    // 1. Nama Kontak HP masuk duluan (priority 10)
    db.upsertProfileName(jamalPn, "Jamal", { priority: CONTACT_NAME_PRIORITY });
    expect(db.getProfileName(jamalLid)).toBe("Jamal");

    // 2. Username WA (@jamal_id) mengalahkan Nama Kontak HP (20 > 10)
    db.upsertProfileName(jamalLid, "@jamal_id", { priority: USERNAME_PRIORITY });
    expect(db.getProfileName(jamalPn)).toBe("@jamal_id");
    expect(db.getProfileName(jamalLid)).toBe("@jamal_id");

    // 3. Nama Kontak HP baru TIDAK boleh menimpa @username
    db.upsertProfileName(jamalPn, "Jamal Baru", { priority: CONTACT_NAME_PRIORITY });
    expect(db.getProfileName(jamalPn)).toBe("@jamal_id");

    // 4. Nama Profil WA asli mengalahkan @username (30 > 20)
    db.upsertProfileName(jamalPn, "Jamal Asli", { priority: PROFILE_NAME_PRIORITY });
    expect(db.getProfileName(jamalLid)).toBe("Jamal Asli");

    // 5. @username baru TIDAK boleh menimpa Nama Profil WA asli
    db.upsertProfileName(jamalLid, "@jamal_baru", { priority: USERNAME_PRIORITY });
    expect(db.getProfileName(jamalPn)).toBe("Jamal Asli");

    // 6. .qc mengizinkan @username dari resolveDisplayName (tidak dibuang jadi 'Pengguna')
    const captured: string[] = [];
    const fakeStickerService = {
      createQuoteChatSticker: async (opts: { senderName: string }) => {
        captured.push(opts.senderName);
        return { filePath: "/tmp/fake.webp", isAnimated: false, cleanup: () => {} };
      },
    } as unknown as StickerService;

    const groupCtx = normalizeInboundMessage({
      msg: {
        key: {
          id: "GRP_QC_USER_1",
          remoteJid: "100000000000021@g.us",
          fromMe: true,
        },
        pushName: "$nurhafizh",
        message: {
          extendedTextMessage: {
            text: ".qc",
            contextInfo: {
              stanzaId: "MSG_UNAME_1",
              participant: "777666555444333@lid",
              quotedMessage: { conversation: "Kecubung" },
            },
          },
        },
      },
      ownerNumbers: ["12025550110"],
      botSelfJid: "12025550110@s.whatsapp.net",
      botSelfLid: "999888777666@lid",
      botSelfName: "$nurhafizh",
      store: db,
      resolveDisplayName: async () => "@jamal_wa",
      responder: {
        reply: async () => "SENT",
        react: async () => {},
        sendMedia: async () => "SENT_STICKER",
      },
    });

    const qcCmd = createQcCommand(fakeStickerService, ".");
    await qcCmd.run(groupCtx!, [], "");
    expect(captured[0]).toBe("@jamal_wa");

    // JID mentah yang bocor dari resolver tetap diblokir -> 'Pengguna'
    const jidLeakCtx = normalizeInboundMessage({
      msg: {
        key: {
          id: "GRP_QC_JID_LEAK",
          remoteJid: "100000000000021@g.us",
          fromMe: true,
        },
        pushName: "$nurhafizh",
        message: {
          extendedTextMessage: {
            text: ".qc",
            contextInfo: {
              stanzaId: "MSG_LEAK_1",
              participant: "777666555444333@lid",
              quotedMessage: { conversation: "Tes JID" },
            },
          },
        },
      },
      ownerNumbers: ["12025550110"],
      botSelfJid: "12025550110@s.whatsapp.net",
      botSelfLid: "999888777666@lid",
      botSelfName: "$nurhafizh",
      store: db,
      resolveDisplayName: async () => "777666555444333@lid",
      responder: {
        reply: async () => "SENT",
        react: async () => {},
        sendMedia: async () => "SENT_STICKER",
      },
    });

    await qcCmd.run(jidLeakCtx!, [], "");
    expect(captured[1]).toBe("Pengguna");
  });

  it("blocks .qct/.qctimpa and .qc text-override when replying to an owner message (PN or LID), while allowing other numbers", async () => {
    const ownerPn = "12025550110@s.whatsapp.net";
    const ownerLid = "999888777666@lid";
    const friendPn = "6281122334455@s.whatsapp.net";
    const groupJid = "100000000000021@g.us";

    db.upsertProfileName(ownerPn, "$nurhafizh", { priority: PROFILE_NAME_PRIORITY });
    db.upsertProfileName(friendPn, "Jamal", { priority: PROFILE_NAME_PRIORITY });

    const rendered: Array<{ senderName: string; text: string }> = [];
    const replies: string[] = [];
    const reactions: string[] = [];
    const fakeStickerService = {
      createQuoteChatSticker: async (opts: { senderName: string; text: string }) => {
        rendered.push({ senderName: opts.senderName, text: opts.text });
        return { filePath: "/tmp/fake.webp", isAnimated: false, cleanup: () => {} };
      },
    } as unknown as StickerService;

    const qcCmd = createQcCommand(fakeStickerService, ".");
    const qctCmd = createQcTimpaCommand(fakeStickerService, ".");

    const makeReplyCtx = (quotedParticipant: string, useAsyncOwnerLookup = false) =>
      normalizeInboundMessage({
        msg: {
          key: {
            id: `QCT_TEST_${Math.random()}`,
            remoteJid: groupJid,
            participant: friendPn,
            fromMe: false,
          },
          pushName: "Jamal",
          message: {
            extendedTextMessage: {
              text: ".qct pesan palsu",
              contextInfo: {
                stanzaId: "TARGET_MSG_1",
                participant: quotedParticipant,
                quotedMessage: { conversation: "Pesan asli" },
              },
            },
          },
        },
        ownerNumbers: ["12025550110"],
        store: db,
        ...(useAsyncOwnerLookup
          ? { isOwnerJid: async (jid: string) => jid === ownerLid || jid === ownerPn }
          : {}),
        responder: {
          reply: async (_chatId, text) => {
            replies.push(text);
            return "SENT";
          },
          react: async (_chatId, _key, emoji) => {
            reactions.push(emoji);
          },
          sendMedia: async () => "SENT_STICKER",
        },
      })!;

    // 1. Reply pesan owner (via PN) dengan .qct -> DITOLAK
    const ownerPnCtx = makeReplyCtx(ownerPn);
    expect(ownerPnCtx.quoted?.isOwner).toBe(true);
    await qctCmd.run(ownerPnCtx, ["pesan", "palsu"], "pesan palsu");
    expect(rendered).toHaveLength(0);
    expect(reactions.at(-1)).toBe("🚫");
    expect(replies.at(-1)).toContain("dilindungi");

    // 2. Reply pesan owner (via LID yang di-resolve live lewat isOwnerJid) dengan .qct -> DITOLAK
    const ownerLidAsyncCtx = makeReplyCtx(ownerLid, true);
    await qctCmd.run(ownerLidAsyncCtx, ["pesan", "palsu"], "pesan palsu");
    expect(rendered).toHaveLength(0);
    expect(replies.at(-1)).toContain("dilindungi");

    db.upsertJidMapping(ownerLid, ownerPn);
    expect(makeReplyCtx(ownerLid).quoted?.isOwner).toBe(true);
    db.upsertJidMapping(ownerLid, friendPn);
    expect(makeReplyCtx(ownerLid).quoted?.isOwner).toBe(false);

    // 3. Bypass via `.qc Nama | pesan palsu` pada pesan owner -> JUGA DITOLAK
    await qcCmd.run(ownerPnCtx, ["$nurhafizh", "|", "pesan", "palsu"], "$nurhafizh | pesan palsu");
    expect(rendered).toHaveLength(0);
    expect(replies.at(-1)).toContain("dilindungi");

    // 4. Reply pesan owner dengan `.qc` asli (tanpa menimpa teks) -> TETAP BERFUNGSI
    await qcCmd.run(ownerPnCtx, [], "");
    expect(rendered).toHaveLength(1);
    expect(rendered[0]).toEqual({ senderName: "$nurhafizh", text: "Pesan asli" });

    // 5. Reply pesan nomor lain (Jamal) dengan `.qct pesan baru` -> BERFUNGSI NORMAL
    const friendCtx = makeReplyCtx(friendPn);
    expect(friendCtx.quoted?.isOwner).toBe(false);
    await qctCmd.run(friendCtx, ["pesan", "baru"], "pesan baru");
    expect(rendered).toHaveLength(2);
    expect(rendered[1]).toEqual({ senderName: "Jamal", text: "pesan baru" });
  });
});

it("isolates repeated IDs, album parents and bot replies per chat including mapped DMs", () => {
  const pn = "10000001@s.whatsapp.net", lid = "123@lid";
  let mapped = false;
  const intake = new IntakeFilter({ dmOnly: false, isGroupWhitelisted: () => true,
    alternatePeer: id => !mapped ? null : id === pn ? lid : id === lid ? pn : null });
  const accept = (remoteJid: string, id: string, message: Record<string,unknown> = { conversation: ".ping" }, remoteJidAlt?: string) =>
    intake.accept({ upsertType: "notify", msg: { key: { remoteJid, id, remoteJidAlt }, message } });
  const a = "1@g.us", b = "2@g.us";
  expect(accept(a, "shared").ok).toBe(true);
  expect(accept(b, "shared").ok).toBe(true);
  expect(accept(a, "shared")).toEqual({ ok: false, reason: "duplicate" });
  expect(accept(a, "parent").ok).toBe(true);
  expect(accept(b, "parent", { albumMessage: { expectedImageCount: 2 } }).ok).toBe(true);
  const child = { messageContextInfo: { messageAssociation: { associationType: 1, parentMessageKey: { id: "parent" } } } };
  expect(accept(a, "child", child)).toEqual({ ok: false, reason: "duplicate" });
  expect(accept(b, "child", child).ok).toBe(true);
  intake.markBotSent("out", a);
  expect(accept(a, "out")).toEqual({ ok: false, reason: "self_echo" });
  expect(accept(b, "out").ok).toBe(true);
  expect(accept("123:2@lid", "dm").ok).toBe(true);
  mapped = true;
  expect(accept(pn, "dm").ok).toBe(false);
  intake.markBotSent("echo", pn);
  expect(accept(lid, "echo").ok).toBe(false);
  mapped = false;
  expect(accept(lid, "alt", undefined, pn).ok).toBe(true);
  expect(accept(pn, "alt").ok).toBe(false);
});
