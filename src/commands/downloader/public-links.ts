import { safeErrorText } from "../../utils/logger.js";
import { accessRevoked, onAccessRevoked, requireAccess } from "../../services/group-access.js";
import { workspace, TempLimitError } from "../../services/downloader/temp-budget.js";
import { randomUUID } from "node:crypto";
import { rm, stat, writeFile } from "node:fs/promises";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { DeliveryError } from "../../core/delivery.js";
import { draftKey } from "../../core/draft-key.js";
import type { BotContext, Command, OutboundMediaPayload } from "../../core/types.js";
import { tempPath } from "../../services/active-temp.js";
import { providerDelivered, providerFormat } from "../../services/downloader/provider-metrics.js";
import { MediaFireTickets } from "../../services/downloader/mediafire-tickets.js";
import { PublicFlights } from "../../services/downloader/public-flights.js";
import { CommandJobs, JobCancelledError } from "../../services/command-jobs.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { type MediaFireParts, UnsafeResumeError, resumeMediaFire, mediaFirePart, prepareMediaFire, sharedFile, teraBox } from "../../services/downloader/shared-files.js";
import { fetchSticker, renderSticker, stickerType, telegramPack, tikTokPack,
  type Pack, type StickerSource } from "../../services/downloader/sticker-packs.js";
import { FileTooLargeError } from "../../services/downloader/url-guard.js";
import { markCommandFailure, markInvalidInput, markCommandLimited } from "../../services/health/command-perf.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { readMediaInfo } from "../../services/media/media-info.js";
import type { StickerService } from "../../services/media/sticker-service.js";
import { formatQueueWait, MediaQueueFullError } from "../../services/media-job-queue.js";

export type PublicDownloads = Pick<DownloaderService, "queuePublic" | "recordDelivery" | "publicBackup" | "maxWhatsappMb" | "trackMediaFire">;
export type StickerTools = Pick<StickerService, "createSticker" | "defaultPackMeta" | "queueLocalMedia">;
type FileCmd = "mediafire" | "terabox";
type PackCmd = "ttsticker" | "telesticker";

function wait(ctx: BotContext) {
  return (ahead: number, id?: string) => ctx.reply(formatQueueWait(ahead, id));
}

async function failure(ctx: BotContext, err: unknown, limit: number, progress = "") {
  if (err instanceof JobCancelledError) throw err;
  if (err instanceof LocalMediaError && /^(Tautan tidak valid|Gunakan tautan)/.test(err.message)) markInvalidInput();
  else markCommandFailure(err);
  const message = err instanceof TempLimitError || err instanceof DeliveryError || err instanceof LocalMediaError || err instanceof MediaQueueFullError ? err.message :
    err instanceof FileTooLargeError ? `File melebihi batas ${limit} MB.` :
    "Sumber tidak dapat diakses atau format tidak cocok. Coba tautan publik lain atau ulangi nanti.";
  await ctx.reply(progress + safeErrorText(message), { linkPreview: false });
}

async function send(ctx: BotContext, payload: OutboundMediaPayload) {
  const sent = await ctx.sendMedia(payload, { requireAck: true }).catch(err => {
    if (err instanceof DeliveryError || err instanceof MediaQueueFullError || err instanceof JobCancelledError) throw err;
    return undefined;
  });
  if (!sent)
    throw new DeliveryError("unconfirmed");
}

export function fileCommand(name: FileCmd, dl: PublicDownloads, prefix: string): Command {
  let splitting = false;
  const tickets = new MediaFireTickets();
  const flights = new PublicFlights();
  const usage = name === "terabox" ? "terabox [api] <URL>" : "mediafire <URL> | mediafire lanjut <kode>";
  const command: Command = {
    name, category: "downloader", permission: "whitelist", cooldownMs: 4000, usage,
    description: name === "mediafire" ? "Unduh file publik MediaFire. File besar dibagi otomatis. Lanjutkan bagian terputus dengan kode. Saat verifikasi Cloudflare, ID file dapat diteruskan ke Prexzy, DavidCyrilTech, BTCH dan terakhir JereXD." :
      "Unduh satu file publik TeraBox. Opsi api mengizinkan cadangan JereXD.",
    async run(ctx, args) {
      const resume = name === "mediafire" && args[0]?.toLowerCase() === "lanjut";
      const api = name === "terabox" && args[0] === "api";
      const link = args[api || resume ? 1 : 0];
      if (args.length !== (api || resume ? 2 : 1) || !link) { markInvalidInput(); await ctx.reply("Gunakan " + prefix + usage); return; }
      const max = dl.maxWhatsappMb * 1024 * 1024;
      if (resume && splitting) {
        markCommandFailure();
        await ctx.reply("Ada transfer MediaFire besar yang masih berjalan. Simpan kode dan coba lagi nanti.");
        return;
      }
      const owner = draftKey(ctx);
      const code = z.string().regex(/^[a-f0-9]{12}$/).safeParse(link);
      const saved = resume && code.success ? tickets.take(owner, code.data) : undefined;
      if (resume && !saved) {
        markInvalidInput();
        await ctx.reply("Kode lanjutan tidak tersedia untukmu di chat ini atau sudah kedaluwarsa.");
        return;
      }
      const receipt = {};
      let plan: MediaFireParts | undefined;
      let confirmed = saved?.confirmed ?? 0;
      let total = 1;
      let ownsSlot = !!saved;
      if (ownsSlot) splitting = true;
      CommandJobs.progress("metadata");
      const pathFor = (root: string) => tempPath(root, "public_" + randomUUID() + ".bin");
      const deliver = async (payload: OutboundMediaPayload) => {
        requireAccess();
        CommandJobs.progress("konfirmasi", confirmed, total, estimate());
        await send(ctx, payload);
        confirmed++;
      };
      let elapsed = 0, samples = 0;
      const estimate = () => samples >= 2 ? elapsed / samples * (total - confirmed) : undefined;
      if (saved) total = Math.ceil(saved.bytes / saved.partBytes);
      try {
        const fetchFile = async (sendFile: typeof deliver, sharing?: { requested(): boolean; verified: boolean }) => {
          const result = await dl.queuePublic(async root => {
            if (saved) return resumeMediaFire(saved, max, dl.publicBackup.bind(dl));
            if (name === "mediafire") return prepareMediaFire(link, pathFor(root), max, dl.publicBackup.bind(dl), sharing);
            const source = await teraBox(link, max, api ? dl.publicBackup.bind(dl) : undefined, prefix);
            return sharedFile(source, pathFor(root), max);
          }, wait(ctx), async payload => {
            if (payload.kind === "document") {
              providerFormat()(receipt);
              await sendFile(payload);
            }
          });
          if (result.kind === "parts") plan = result;
        };
        if (name === "mediafire" && !resume) await flights.run(link, deliver, fetchFile);
        else await fetchFile(deliver);
        if (plan) {
          if (!ownsSlot && splitting) throw new LocalMediaError("Ada transfer MediaFire besar yang masih berjalan. Coba lagi nanti.");
          splitting = ownsSlot = true;
          total = plan.total;
          const notice = await ctx.reply(
            (saved ? `MediaFire • Melanjutkan bagian ${confirmed + 1}/${total}. ` :
              `MediaFire • ${(plan.info.bytes / 1048576).toFixed(1)} MiB dibagi menjadi ${total} bagian. `) +
            "Tunggu semua bagian sebelum menggabungkan. Jangan ubah nama file.",
            { linkPreview: false },
          );
          if (!notice) throw new LocalMediaError("Pemberitahuan gagal dikirim. Transfer dibatalkan.");
          while (confirmed < total) {
            requireAccess();
            const start = performance.now();
            const next: MediaFireParts = { ...plan, digest: plan.digest.copy() };
            CommandJobs.progress("unduh", confirmed, total, estimate());
            await dl.queuePublic(root => mediaFirePart(next, confirmed, pathFor(root)), () => {}, deliver);
            // Commit only after ACK. A truncated response cannot poison the saved prefix.
            plan = next;
            elapsed += performance.now() - start;
            samples++;
          }
        }
        if (plan) providerFormat()(receipt);
        providerDelivered(receipt, true);
        dl.recordDelivery(ctx.senderId, name, confirmed, total, false);
      } catch (err) {
        if (accessRevoked()) return;
        if (err instanceof DeliveryError) providerDelivered(receipt, false);
        else if (!(err instanceof MediaQueueFullError || err instanceof JobCancelledError || err instanceof TempLimitError)) {
          providerFormat()();
        }
        if (ownsSlot && confirmed < total) dl.recordDelivery(ctx.senderId, name, confirmed, total, true);
        let progress = ownsSlot ? `${confirmed}/${total} bagian terkonfirmasi. Transfer terhenti. Jangan gabungkan bagian yang belum lengkap.\n` : "";
        const uncertain = err instanceof DeliveryError && err.status === "unconfirmed";
        if (ownsSlot && confirmed && confirmed < total && !uncertain &&
            !(err instanceof UnsafeResumeError || err instanceof JobCancelledError)) {
          const id = plan ? tickets.offer(owner, plan, confirmed) : saved && tickets.issue(owner, saved);
          if (id) progress += `Lanjut bagian ${confirmed + 1} dalam 15 menit dengan ${prefix}mediafire lanjut ${id}.\n`;
        }
        const status = err instanceof Error && /^HTTP (403|404|410|429)$/.exec(err.message)?.[1];
        if (status) {
          markCommandFailure(err);
          await ctx.reply(progress + (status === "429" ? "Sumber membatasi permintaan (HTTP 429). Coba lagi nanti." :
            `Akses CDN gagal (HTTP ${status}). Tautan unduh mungkin kedaluwarsa.`), { linkPreview: false });
          return;
        }
        await failure(ctx, err, dl.maxWhatsappMb, progress);
      } finally {
        if (ownsSlot) splitting = false;
      }
    },
  };
  if (name !== "mediafire") return command;
  return { ...command, run: (ctx, args, raw) => dl.trackMediaFire(() => command.run(ctx, args, raw)) };
}

async function sendSticker(ctx: BotContext, dl: PublicDownloads, tools: StickerTools, token: string, item: StickerSource) {
  await dl.queuePublic(async root => {
    const file = tempPath(root, "pack_" + randomUUID() + ".bin");
    await fetchSticker(item, token, file);
    return file;
  }, wait(ctx), async input => {
    const job = workspace.getStore()!;
    job.stage = "normalize";
    const files: string[] = [];
    try {
      if (await stickerType(input) === "webm") {
        const info = await readMediaInfo(input);
        const video = info.streams.find(t => t.codec_type === "video");
        if (!video || !["vp8", "vp9"].includes(video.codec_name) || video.width > 1024 ||
            video.height > 1024 || info.format.duration > 10) throw new LocalMediaError("WebM tidak sesuai format stiker.");
        const out = await tools.createSticker({ actorId: ctx.senderId, inputPath: input, forceAnimated: true, onQueued: wait(ctx) });
        files.push(out.filePath);
        job.stage = "ready";
        job.claim(out.filePath, (await stat(out.filePath)).size);
        await send(ctx, { kind: "sticker", filePath: out.filePath, isAnimated: true });
      } else {
        const payload = await tools.queueLocalMedia("heavy", async root => {
          const filePath = tempPath(root, "pack_" + randomUUID() + ".webp");
          files.push(filePath);
          const { webp, animated } = await renderSticker(input, tools.defaultPackMeta);
          job.stage = "ready";
          job.claim(filePath, webp.length);
          await writeFile(filePath, webp, { flag: "wx", mode: 0o600 });
          return { kind: "sticker" as const, filePath, isAnimated: animated };
        }, wait(ctx));
        await send(ctx, payload);
      }
    } finally {
      await Promise.all(files.map(file => rm(file, { force: true })));
    }
  });
}

const indexes = z.array(z.string().regex(/^[1-9]\d{0,2}$/).transform(Number)).min(1).max(5);
export function packCommand(name: PackCmd, dl: PublicDownloads, tools: StickerTools, prefix: string, token = ""): Command {
  const packs = new LRUCache<string, { pack: Pack; detach: () => void }>({
    max: 80, ttl: 300000, ttlAutopurge: true, dispose: entry => entry.detach(),
  });
  const busy = new Set<string>();
  const tg = name === "telesticker";
  const usage = name + (tg ? " [api]" : "") + " <URL> | " + name + " 1 2 3";
  return {
    name, usage, category: "downloader", permission: "whitelist", cooldownMs: 2000,
    description: tg ? "Pilih stiker paket Telegram. Opsi api memakai JereXD." : "Pilih stiker dari komentar video TikTok publik.",
    async run(ctx, args) {
      const key = draftKey(ctx);
      if (busy.has(key)) { markCommandLimited(); await ctx.reply("Permintaan paket sebelumnya masih berjalan."); return; }
      const api = tg && args[0] === "api";
      const raw = args[api ? 1 : 0];
      if (!raw) { markInvalidInput(); await ctx.reply("Gunakan " + prefix + usage); return; }
      let confirmed = 0;
      busy.add(key);
      try {
        if (/^https?:\/\//i.test(raw) && args.length === (api ? 2 : 1)) {
          packs.delete(key);
          if (tg && !api && !token) {
            markCommandFailure("belum dikonfigurasi");
            await ctx.reply(`Token Telegram belum disetel. Untuk memakai JereXD, gunakan ${prefix}telesticker api <URL>.`);
            return;
          }
          const pack = await dl.queuePublic(() => tg
            ? telegramPack(raw, token, api ? dl.publicBackup.bind(dl) : undefined)
            : tikTokPack(raw), wait(ctx));
          requireAccess();
          packs.set(key, { pack, detach: onAccessRevoked(() => packs.delete(key)) });
          await ctx.reply(`${pack.origin} • ${pack.items.length} stiker tersedia.` +
            (pack.skipped ? ` Dilewati ${pack.skipped} stiker TGS/format lain.` : "") +
            `\nPilih nomor 1–${pack.items.length}, maksimal 5 sekaligus. Contoh ${prefix}${name} 1${pack.items.length > 1 ? " 2" : ""}. Berlaku 5 menit.`);
          return;
        }
        const parsed = indexes.safeParse(args);
        if (!parsed.success) { markInvalidInput(); await ctx.reply("Gunakan " + prefix + usage + ". Maksimal 5 nomor berbeda."); return; }
        const pack = packs.get(key)?.pack;
        if (!pack) { markInvalidInput(); await ctx.reply(`Belum ada paket aktif di chat ini. Gunakan ${prefix}${name} <URL>.`); return; }
        const ids = parsed.data;
        if (new Set(ids).size !== ids.length || ids.some(n => n > pack.items.length)) {
          markInvalidInput();
          await ctx.reply(`Pilih nomor berbeda dalam rentang 1–${pack.items.length}.`); return;
        }
        try {
          for (const n of ids) {
            await sendSticker(ctx, dl, tools, token, pack.items[n - 1]!);
            confirmed++;
          }
        } finally {
          dl.recordDelivery(ctx.senderId, name, confirmed, ids.length, confirmed !== ids.length);
        }
      } catch (err) {
        const partial = confirmed > 0 ? `${confirmed} dari ${args.length} stiker terkonfirmasi. Berhenti di nomor ${args[confirmed]}. ` : "";
        await failure(ctx, err, 5, partial);
      }
      finally { busy.delete(key); }
    },
  };
}
