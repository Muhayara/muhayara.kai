import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { z } from "zod";
import { lookupGold } from "./gold-lookup.js";
import { isGroupJid } from "../utils/jid.js";
import type { BotDatabase } from "./db/store.js";

const notices = {
  threads_login: "Sesi Threads terputus. Login ulang lewat menu Gold nomor 7.",
};

const referralCode = z.string().regex(/^[a-zA-Z0-9_-]{8,32}$/);
const payloadSchema = z.union([
  z.object({ codes: z.array(referralCode).min(1).max(10) }).strict(),
  // Compatibility with single-link clients. Never include the source in chat.
  z.object({
    code: referralCode,
    source: z.enum(["Threads", "Bluesky"]),
  }).strict(),
  z.object({ notice: z.literal("threads_login") }).strict(),
]);

interface GoldOptions {
  socket: string;
  store: Pick<BotDatabase, "getSetting" | "setSetting">;
  connected: () => boolean;
  ownerJid: string;
  resolveGroup: () => Promise<string | null>;
  send: (chatId: string, text: string) => Promise<boolean>;
}

function formatReferral(codes: readonly string[]): string {
  return ["*Referral Claude*", ...codes.map(code => `https://claude.ai/referral/${code}`)].join("\n");
}

async function prepareSocket(socket: string): Promise<void> {
  const dir = path.dirname(socket);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = fs.lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077)) {
    throw new Error("Direktori GOLD_SOCKET harus privat (0700) dan milik pengguna bot.");
  }
  const stale = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (!stale) return;
  if (!stale.isSocket() || stale.uid !== parent.uid) throw new Error("GOLD_SOCKET sudah dipakai.");
  const probe = net.connect(socket);
  try {
    await once(probe, "connect");
    throw new Error("Gold sudah aktif pada socket ini.");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw err;
    if (fs.lstatSync(socket).ino === stale.ino) fs.unlinkSync(socket);
  } finally {
    probe.destroy();
  }
}

export async function startGoldBridge(options: GoldOptions): Promise<http.Server> {
  const socket = path.resolve(options.socket);
  await prepareSocket(socket);
  const pending = new Map<string, Promise<boolean>>();
  const persisted = options.store.getSetting("gold.acked") ?? "[]";
  const confirmed = new Set(z.array(z.string()).parse(JSON.parse(persisted)));

  async function deliver(payload: z.infer<typeof payloadSchema>) {
    const notice = "notice" in payload ? payload.notice : undefined;
    const codes = "codes" in payload ? payload.codes : "code" in payload ? [payload.code] : [];
    const keys = notice ? [notice] : codes.map(code => createHash("sha256").update(code).digest("hex"));
    const fresh = new Map<string, number>();
    const results = new Map<string, Promise<string>>();
    for (const [index, key] of keys.entries()) {
      if (results.has(key) || fresh.has(key)) continue;
      const active = pending.get(key);
      if (confirmed.has(key)) results.set(key, Promise.resolve("duplicate"));
      else if (active) results.set(key, active.then(ok => ok ? "duplicate" : "send_failed"));
      else fresh.set(key, index);
    }

    if (fresh.size) {
      const available = options.connected() && new Set(pending.values()).size < 8;
      if (!available) {
        for (const key of fresh.keys()) results.set(key, Promise.resolve("unavailable"));
      } else {
        const sending = (async () => {
          if (notice) return options.send(options.ownerJid, `Gold • ${notices[notice]}`);
          const target = await options.resolveGroup();
          if (!target || !isGroupJid(target)) return false;
          const accepted = await options.send(target, formatReferral([...fresh.values()].map(i => codes[i]!)));
          if (accepted) {
            for (const key of fresh.keys()) confirmed.add(key);
            while (confirmed.size > 1024) confirmed.delete(confirmed.values().next().value!);
            options.store.setSetting("gold.acked", JSON.stringify([...confirmed]));
          }
          return accepted;
        })().finally(() => {
          for (const key of fresh.keys()) pending.delete(key);
        });
        const status = sending.then(ok => ok ? "notified" : "send_failed");
        for (const key of fresh.keys()) {
          pending.set(key, sending);
          results.set(key, status);
        }
      }
    }

    const statuses = await Promise.all(keys.map(async (key, index) => {
      const status = await results.get(key)!;
      return status === "notified" && fresh.get(key) !== index ? "duplicate" : status;
    }));
    return "codes" in payload ? { statuses } : { status: statuses[0] };
  }

  const server = http.createServer({ maxHeaderSize: 2048, requestTimeout: 5000 }, async (req, res) => {
    function reply(status: string, code = 200) {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status }));
    }
    try {
      if (req.method === "GET" && req.url === "/health") {
        if (!options.connected()) return reply("offline");
        return reply(await options.resolveGroup() ? "ready" : "group_unavailable");
      }
      if (req.method === "GET" && req.url === "/preview") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: formatReferral(["GoldTest_1234"]) }));
        return;
      }
      if (req.method !== "POST" || (req.url !== "/notify" && req.url !== "/lookup")) return reply("invalid", 404);
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 512) return reply("invalid", 413);
      }
      const payload: unknown = JSON.parse(body);
      if (req.url === "/lookup") {
        const lookup = await lookupGold(payload);
        if (!lookup) return reply("invalid", 400);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(lookup));
        return;
      }
      const parsed = payloadSchema.safeParse(payload);
      if (!parsed.success) return reply("invalid", 400);
      const result = await deliver(parsed.data);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (err) {
      if (err instanceof SyntaxError) return reply("invalid", 400);
      reply("send_failed", 503);
    }
  });
  server.maxConnections = 24;
  server.keepAliveTimeout = 65_000;
  server.listen(socket);
  await once(server, "listening");
  fs.chmodSync(socket, 0o600);
  return server;
}
