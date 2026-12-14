import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import { expect, it, vi } from "vitest";
import { parseEnv } from "../../src/config/env.js";
import { ConnectionManager } from "../../src/core/connection.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { IntakeFilter } from "../../src/core/intake.js";
import { Sender } from "../../src/core/sender.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { lookupGold } from "../../src/services/gold-lookup.js";
import { startGoldBridge } from "../../src/services/gold.js";

function post(socketPath: string, payload: unknown): Promise<string | string[]> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, agent: false, path: "/notify", method: "POST" }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        const result = JSON.parse(body);
        resolve(result.statuses ?? result.status);
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

it("rejects arbitrary messages, retries failures, and deduplicates confirmed referrals across restarts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gold-"));
  const socket = path.join(dir, "notify.sock");
  const store = new BotDatabase(":memory:");
  let online = false;
  const send = vi.fn(async (_chatId: string, _text: string) => true).mockResolvedValueOnce(false);
  let target: string | null = null;
  const options = {
    socket, store, connected: () => online, send, ownerJid: "owner",
    resolveGroup: async () => target,
  };
  const referral = { source: "Threads", code: "Test_123456" };
  let server: http.Server | undefined;
  try {
    server = await startGoldBridge(options);
    expect(fs.statSync(socket).mode & 0o777).toBe(0o600);
    await expect(startGoldBridge(options)).rejects.toThrow("sudah aktif");
    expect(await post(socket, referral)).toBe("unavailable");
    online = true;
    expect(await post(socket, { ...referral, to: "elsewhere" })).toBe("invalid");
    expect(await post(socket, { ...referral, code: "invalid/redirect" })).toBe("invalid");
    expect(await post(socket, { notice: "arbitrary" })).toBe("invalid");
    expect(await post(socket, { ...referral, source: "Test" })).toBe("invalid");
    expect(await post(socket, referral)).toBe("send_failed");
    target = "someone@s.whatsapp.net";
    expect(await post(socket, referral)).toBe("send_failed");
    expect(send).not.toHaveBeenCalled();
    target = "123@g.us";
    expect(await post(socket, referral)).toBe("send_failed");
    expect(store.getSetting("gold.acked")).toBeNull();
    let release!: (ok: boolean) => void;
    send.mockImplementationOnce(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const alerts = Promise.all([post(socket, referral), post(socket, { ...referral, source: "Bluesky" })]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(store.getSetting("gold.acked")).toBeNull();
    release(true);
    expect((await alerts).sort()).toEqual(["duplicate", "notified"]);
    expect(send).toHaveBeenLastCalledWith("123@g.us", "*Referral Claude*\nhttps://claude.ai/referral/Test_123456");
    const codes = ["Test_123456", "GoldTest_1234", "GoldTest_5678", "GoldTest_1234", "GoldTest_9012"];
    expect(await post(socket, { codes })).toEqual(["duplicate", "notified", "notified", "duplicate", "notified"]);
    expect(send).toHaveBeenLastCalledWith("123@g.us", [
      "*Referral Claude*",
      "https://claude.ai/referral/GoldTest_1234",
      "https://claude.ai/referral/GoldTest_5678",
      "https://claude.ai/referral/GoldTest_9012",
    ].join("\n"));
    expect(await post(socket, { codes: [] })).toBe("invalid");
    expect(await post(socket, { codes: [...codes, "bad link"] })).toBe("invalid");
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = await startGoldBridge(options);
    expect(await post(socket, referral)).toBe("duplicate");
    expect(await post(socket, { codes })).toEqual(codes.map(() => "duplicate"));
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    server?.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("requires a matching WhatsApp message ACK and skips previews", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gold-sender-"));
  let error: string | undefined = "403";
  const socket = {
    ws: { isOpen: true },
    waitForMessage: async (id: string) => ({ tag: "ack", attrs: { id, class: "message", error } }),
    sendMessage: vi.fn(async (_to: string, _content: unknown, options: { messageId: string }) =>
      ({ key: { id: options.messageId } })),
  };
  const sender = new Sender(() => socket as unknown as WASocket, new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), dir);
  try {
    expect(await sender.sendGoldAlert("owner", "test")).toBe(false);
    error = undefined;
    expect(await sender.sendGoldAlert("owner", "test")).toBe(true);
    expect(socket.sendMessage.mock.calls[0]?.[1]).toEqual({ text: "test", linkPreview: null });
    socket.ws.isOpen = false;
    expect(await sender.sendGoldAlert("owner", "test")).toBe(false);
    expect(socket.sendMessage).toHaveBeenCalledTimes(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps Gold opt-in and disabled in self mode", () => {
  expect(parseEnv({ ACCESS_MODE: "self", GOLD_SOCKET: "/tmp/example" }).gold).toBeUndefined();
  expect(parseEnv({ OWNER_NUMBERS: "12345678" }).gold).toBeUndefined();
  expect(() => parseEnv({ OWNER_NUMBERS: "12345678", GOLD_SOCKET: "/tmp/example" })).toThrow("GOLD_GROUP_JID");
});

it("accepts only Info AI linked to the configured Muhayara Corp community", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gold-group-"));
  const store = new BotDatabase(":memory:");
  const logger = pino({ level: "silent" });
  const env = parseEnv({
    OWNER_NUMBERS: "12345678",
    DB_PATH: path.join(dir, "test.db"),
    GOLD_SOCKET: path.join(dir, "notify.sock"),
    GOLD_GROUP_JID: "101@g.us",
    GOLD_COMMUNITY_JID: "202@g.us",
  });
  const intake = new IntakeFilter({ dmOnly: false });
  const router = new CommandRouter({
    prefixes: ["."], accessMode: env.accessMode, registry: new CommandRegistry(), store,
  });
  try {
    for (const [linkedParent, subject, expected] of [
      ["202@g.us", "Info AI", "101@g.us"],
      ["303@g.us", "Info AI", null],
      ["202@g.us", "Info lain", null],
    ] as const) {
      const connection = new ConnectionManager({
        env, store, logger, intake, router,
        authProvider: { async load() { throw new Error("Unexpected login"); } },
      }, (getSocket) => new Sender(getSocket, intake, logger, dir));
      const groupMetadata = vi.fn(async (id: string) => id === "101@g.us"
        ? { id, subject, linkedParent, participants: [{ id: "123@lid" }] }
        : { id, subject: "Muhayara Corp", isCommunity: true, participants: [{ id: "456@lid" }] });
      const getUSyncDevices = vi.fn().mockRejectedValue(new Error("Device cache unavailable"));
      Object.assign(connection, { activeSocket: { groupMetadata, getUSyncDevices }, isConnected: true });
      await connection.warmGoldGroup();
      expect(getUSyncDevices).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) expect(getUSyncDevices).toHaveBeenCalledWith(["123@lid"], true, false);
      expect(await connection.resolveGoldGroup()).toBe(expected);
      expect(await connection.resolveGoldGroup()).toBe(expected);
      expect(groupMetadata).toHaveBeenCalledTimes(2);
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects arbitrary URLs and redirects in Gold lookups before any network request", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch");
  try {
    expect(await lookupGold({ url: "http://localhost" })).toBeNull();
    expect(await lookupGold({ shortCode: "abc?redirect=https://example.org" })).toBeNull();
    expect(await lookupGold({ tweet: "123", token: "abc" })).toBeNull();
    expect(await lookupGold({ bluesky: "other" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});
