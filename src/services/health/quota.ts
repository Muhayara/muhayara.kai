import { currentTrace, markCommandLimited } from "./command-perf.js";
import { requireAccess } from "../group-access.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { AppEnv } from "../../config/env.js";
import type { BotContext } from "../../core/types.js";
import type { BotDatabase } from "../db/store.js";
import { LocalMediaError } from "../media/local-media.js";

const names = { cloudconvert: "CloudConvert", groq: "Groq", iloveapi: "iLoveAPI", gemini: "Gemini" };
type Service = keyof typeof names;
const services = Object.keys(names) as Service[];
const day = (ms: number) => new Date(ms + 7 * 3600_000).toISOString().slice(0, 10);
type Caller = Pick<BotContext, "chatId" | "senderId" | "msgId">;
const messageKey = (ctx: Caller) => JSON.stringify([ctx.chatId, ctx.senderId, ctx.msgId || randomUUID()]);
const requestHash = (id: string, service: Service, step: string) =>
  createHash("sha256").update(JSON.stringify([id, service, step])).digest("hex");
const duplicate = "Permintaan ini sudah diproses. Periksa chat sebelum mencoba lagi.";
const scope = new AsyncLocalStorage<{ quota: ApiQuota; id: string }>();

export function reserveRequest(service: Service, step = "main") {
  requireAccess();
  const trace = currentTrace();
  if (trace) trace.api = names[service];
  const current = scope.getStore();
  if (current) current.quota.reserve(service, current.id, step);
}

export function rateLimited(service: Service, retry?: string | null) {
  const now = Date.now();
  const trace = currentTrace();
  if (trace) trace.code = "http_429";
  const seconds = Number(retry);
  const after = seconds > 0 ? seconds * 1000 : retry ? Date.parse(retry) - now : NaN;
  const delay = Number.isFinite(after) && after > 0 ? Math.min(after, 86400_000) : 60_000;
  scope.getStore()?.quota.store.noteApiLimit(service, day(now), now + delay);
  return now + delay;
}

export class ApiQuota {
  constructor(readonly store: BotDatabase, private readonly limits?: AppEnv["dailyLimits"]) {}

  run<T>(ctx: Caller, task: () => Promise<T>) {
    const id = messageKey(ctx);
    return scope.run({ quota: this, id }, task);
  }

  private issue(service: Service, now: number) {
    const { attempts, retryAt } = this.store.quotaUsage(service, day(now));
    const limit = this.limits?.[service] ?? 0;
    if (retryAt > now) return names[service] + " sedang dibatasi. Coba lagi dalam " + Math.ceil((retryAt - now) / 1000) + " detik.";
    if (limit && attempts >= limit) return "Batas harian " + names[service] + " tercapai. Coba lagi setelah 00.00 WIB.";
  }

  // Quick rejection before downloading a file. The transaction at submission is authoritative.
  check(name: string, args: string[], media: boolean, ctx?: Caller) {
    const check = (service: Service) => {
      const now = Date.now();
      if (ctx?.msgId && this.store.hasApiReservation(requestHash(messageKey(ctx), service, "main"), now)) return duplicate;
      return this.issue(service, now);
    };
    const first = args[0]?.toLowerCase();
    if (name === "receipt" && first === "api" && args.length === 1 && media) return check("gemini");
    if (name === "compress" && media) return check("cloudconvert");
    if (name === "transcribe" && media) return check("groq");
    if (["compresspdf", "pdf", "mergepdf"].includes(name) && args.at(-1)?.toLowerCase() === "api")
      return check("iloveapi");
    if (name === "ytsummary" && args.length) {
      const plain = first === "transcript";
      const audio = args[plain ? 1 : 0]?.toLowerCase() === "audio";
      return (!plain ? check("gemini") : undefined) ?? (audio ? check("groq") : undefined);
    }
    if ((name === "ai" && (args.length || media) && !["reset", "clear", "baru"].includes(first ?? "")) ||
        (name === "imgprompt" && media) || name === "tr") return check("gemini");
  }

  reserve(service: Service, id: string, step: string) {
    const now = Date.now();
    const hash = requestHash(id, service, step);
    const status = this.store.reserveApi(service, day(now), hash, this.limits?.[service] ?? 0, now);
    if (status === "reserved") return;
    markCommandLimited();
    throw new LocalMediaError(status === "duplicate"
      ? duplicate
      : this.issue(service, now) ?? "Kuota sedang terbatas.");
  }

  report(now = Date.now()) {
    const today = day(now);
    return [
      "*Kuota proyek • " + today + " WIB*",
      "Perkiraan permintaan / batas harian • HTTP 429 • waktu tunggu",
      ...services.map(service => {
        const { attempts, limited, retryAt } = this.store.quotaUsage(service, today);
        const wait = retryAt > now ? Math.ceil((retryAt - now) / 1000) + " dtk" : "–";
        return names[service] + " " + attempts + "/" + (this.limits?.[service] || "∞") + " • " + limited + " • " + wait;
      }),
      "Reset 00.00 WIB. ∞ berarti hanya dipantau.",
      "Termasuk percobaan gagal atau belum terkonfirmasi. Saldo dan kredit aktual tersedia di dashboard provider.",
    ].join("\n");
  }
}
