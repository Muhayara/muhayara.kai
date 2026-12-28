import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import QRCode from "qrcode";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createRedactCommand } from "../../src/commands/tools/redact.js";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { pdfPython } from "../../src/services/media/pdf.js";
import * as resources from "../../src/services/media/resources.js";
import { scanQr } from "../../src/services/media/qr.js";
import { activeTempPaths } from "../../src/services/active-temp.js";

const root = mkdtempSync(join(tmpdir(), "wa-redact-"));
const path = (name: string) => join(root, name);
const a = "100000001@s.whatsapp.net", b = "100000002@s.whatsapp.net", lid = "1234@lid";
const db = new BotDatabase(":memory:");
beforeAll(async () => {
  await QRCode.toFile(path("qr.png"), "private-qr", { width: 330 });
  execFileSync(pdfPython(), ["-I", "tests/fixtures/redact.py", root]);
  db.addWhitelistedUser({ pn: a, addedBy: a });
  db.addWhitelistedUser({ pn: b, addedBy: a });
  db.upsertJidMapping(lid, a);
});
afterEach(() => {
  expect(readdirSync(root).filter(n => /^(local_|source-)/.test(n))).toEqual([]);
  expect([...activeTempPaths()].filter(p => p.startsWith(root))).toEqual([]);
});
afterAll(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

function setup() {
  const registry = new CommandRegistry();
  const command = createRedactCommand({
    defaultPackMeta: { packName: "test", publisher: "test" },
    queueLocalMedia: (lane, task, wait) => {
      expect(lane).toBe("heavy");
      return resources.computeQueue.add(() => task(root), wait);
    },
  });
  registry.register({ ...command, cooldownMs: 0 });
  const router = new CommandRouter({ registry, store: db, accessMode: "whitelist", prefixes: ["."], antiSpamMaxPerWindow: 100 });
  const download = vi.fn(async (file: string) => {
    const filePath = path("source-" + randomUUID());
    copyFileSync(path(file), filePath);
    return { filePath, cleanup: () => rmSync(filePath, { force: true }) };
  });
  const sent = vi.fn(async (file: string): Promise<string | undefined> => {
    copyFileSync(file, path("result"));
    return "ack";
  });
  async function run(args: string, file = "", who = a, group = "", once = false, bytes = 1000) {
    const text = ".redact " + args, replies: string[] = [];
    const desc = { mediaKey: Buffer.alloc(32), viewOnce: once, fileLength: bytes };
    const quotedMessage = file.endsWith(".pdf") ? { documentMessage: { ...desc, mimetype: "application/pdf" } } :
      { imageMessage: { ...desc, mimetype: file.endsWith(".jpg") ? "image/jpeg" : "image/png" } };
    const message = file ? { extendedTextMessage: { text, contextInfo: { stanzaId: "test", quotedMessage } } } : { conversation: text };
    const ctx = normalizeInboundMessage({
      msg: { key: { id: randomUUID(), remoteJid: group || who, participant: group ? who : undefined }, message },
      botSelfJid: b, ownerNumbers: [], store: db, responder: {
        downloadMedia: () => download(file), react: async () => { },
        reply: async (_, body) => { replies.push(body); return "ok"; },
        sendMedia: async (_, media, _quoted, options) => {
          if (media.kind !== "document") throw Error("unexpected type");
          expect(options?.requireAck).toBe(true);
          expect(activeTempPaths().has(media.filePath)).toBe(true);
          replies.push(media.caption!);
          return sent(media.filePath);
        },
      }
    })!;
    await router.dispatch(ctx);
    expect(replies.join(" ")).not.toMatch(/example\.org|1234567890123456|private-|@lid|@s\.whatsapp/);
    return replies.at(-1) ?? "";
  }
  const select = async (items: string, who = a, file = "") => {
    const text = await run("pilih " + items, file, who);
    expect(text).toMatch(/konfirmasi \d{6}/);
    return text.match(/konfirmasi \d{6}/)![0];
  };
  return { run, select, sent, download };
}

it("Bot 2 denies three groups, view-once messages, oversize files and unbound codes before download", async () => {
  const { run, download, sent } = setup();
  for (const group of ["101@g.us", "102@g.us", "103@g.us"]) {
    db.addWhitelistedGroup({ jid: group, name: "test", addedBy: a });
    expect(await run("metadata", "gps.jpg", a, group)).toContain("DM pribadi");
  }
  await run("cek", "gps.jpg", a, "", true);
  expect(await run("cek", "gps.jpg", a, "", false, 16 * 1024 * 1024)).toContain("15 MiB");
  expect(await run("konfirmasi 123456", "gps.jpg")).toContain("tidak cocok");
  expect(await run("pilih 1,2")).toContain("Balas file");
  expect(download).not.toHaveBeenCalled();
  expect(sent).not.toHaveBeenCalled();
});

it("refuses work with 287 MiB available and recovers without a stale selection", async () => {
  const { run, sent } = setup();
  const MiB = 1024 * 1024;
  try {
    vi.spyOn(resources, "smallHost", "get").mockReturnValue(true);
    vi.spyOn(resources, "serviceMemory").mockReturnValue({
      limit: 768 * MiB, current: 500 * MiB, inactive: 19 * MiB,
      peak: undefined, swap: 0, oom: "0",
    });
    expect(await run("cek", "alpha.png")).toContain("Memori sedang terbatas");
    expect(await run("pilih 0 0 50 50")).toContain("Balas file asli");
    expect(sent).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
  expect(await run("cek", "alpha.png")).toContain("Pemeriksaan salinan");
});

it("checks real OCR, GPS and QR, strips photograph metadata and keeps visible pixels", async () => {
  const { run, sent } = setup();
  const jpeg = path("gps.jpg");
  const original = readFileSync(jpeg);
  const report = await run("cek", "gps.jpg");
  expect(report).toMatch(/GPS 1 .*Email 1 .*identitas 1/);
  expect(report).toContain("QR 1");
  expect(sent).not.toHaveBeenCalled();
  const cleaned = await run("metadata", "gps.jpg");
  expect(cleaned).toMatch(/GPS 0 .*Metadata 0 .*Email 1/);
  expect(cleaned).toContain("QR 1");
  const output = path("result");
  expect((await sharp(output).metadata()).exif).toBeUndefined();
  expect(await scanQr(output)).toContain("private-qr");
  expect(readFileSync(jpeg).equals(original)).toBe(true);
  expect(await run("metadata", "alpha.png")).toContain("Metadata gambar dihapus");
  expect((await sharp(output).metadata()).hasAlpha).toBe(true);
  expect(readFileSync(output).includes("private-test")).toBe(false);
}, 20000);

it("permanently replaces detected areas and rechecks the output without storing source files", async () => {
  const { run, select, sent } = setup();
  const result = await run("cek", "scan.png");
  expect(result).toContain("QR 1");
  const code = await select("semua", lid);
  expect(sent).not.toHaveBeenCalled();
  expect(await run(code, "scan.png", b)).toContain("tidak cocok");
  const out = await run(code, "scan.png");
  expect(out).toContain("Email 0");
  expect(out).toContain("identitas 0");
  expect(out).toContain("QR 0");
  expect(await scanQr(path("result"))).toContain("tidak ditemukan");
  const sample = (x: number, y: number) => sharp(path("result")).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer();
  expect([...(await sample(170, 450))]).toEqual([0, 0, 0]);
  expect([...(await sample(805, 630))]).toEqual([255, 0, 0]);
  expect(await run(code, "scan.png")).toContain("tidak cocok");
  expect(sent).toHaveBeenCalledOnce();
}, 15000);

it("keeps PDF text in metadata mode and flattens a two-page PDF including comments and attachments in mask mode", async () => {
  const { run, select } = setup();
  const metadata = await run("metadata", "doc.pdf");
  expect(metadata).toContain("Metadata 0");
  expect(metadata).toContain("Anotasi 1");
  expect(metadata).toContain("Halaman berteks 1/2");
  expect(metadata).toContain("QR 1");
  expect(await run("metadata", "attachment.pdf")).toContain("lampiran");
  const checked = await run("cek", "attachment.pdf");
  expect(checked).toContain("Lampiran 1");
  expect(checked).toContain("Anotasi 1");
  expect(checked).toContain("Email 1");
  const code = await select("1 0 0 90 40; 2 0 40 50 100");
  const masked = await run(code, "attachment.pdf");
  expect(masked).toContain("Halaman berteks 0/2");
  expect(masked).toContain("Anotasi 0 • Lampiran 0");
  expect(masked).toMatch(/Email 0 .*identitas 0/);
  expect(masked).toContain("QR 0");
  execFileSync(pdfPython(), ["-I", "-c", `
import sys,pikepdf as p,pypdfium2 as r
with p.open(sys.argv[1]) as doc:
    assert len(doc.pages)==2 and not doc.attachments and "/Info" not in doc.trailer
    assert "/Metadata" not in doc.Root
    for pg in doc.pages:
        assert "/Annots" not in pg.obj and list(pg.Resources.keys())==["/XObject"]
        assert list(pg.Resources.XObject.keys())==["/Frame"]
        assert b"BT" not in pg.Contents.read_bytes()
with r.PdfDocument(sys.argv[1]) as out:
    for pg in out:
        assert pg.get_textpage().get_text_bounded()==""
    img=out[0].render(scale=2).to_pil()
    assert img.getpixel((70,100))[:3]==(0,0,0)
    assert img.getpixel((840,640))[:3]==(255,0,0)
`, path("result")]);
}, 25000);

it("refuses signed, malformed, encrypted, oversized and animated inputs", async () => {
  const { run, sent } = setup();
  expect(await run("cek", "signed.pdf")).toContain("tanda tangan");
  expect(await run("metadata", "signed.pdf")).toContain("tanda tangan");
  expect(await run("metadata", "locked.pdf")).toContain("terenkripsi");
  expect(await run("cek", "long.pdf")).toContain("1–6");
  expect(await run("cek", "bad.pdf")).toContain("tidak terbaca");
  expect(await run("cek", "animated.png")).toContain("statis");
  expect(sent).not.toHaveBeenCalled();
}, 20000);

it("rejects reversed and off-page coordinates, binds consent to bytes and clears drafts after revocation", async () => {
  const { run, select, sent } = setup();
  expect(await run("cek", "alpha.png")).toContain("Pemeriksaan salinan");
  for (const invalid of ["1 0 0 100 101", "2 0 0 100 100", "90 0 50 30", "0 0 0 0", "1,2", "semua"]) {
    expect(await run("pilih " + invalid)).toContain("tidak valid");
  }
  const code = await select("0 0 30 20");
  expect(await run(code, "gps.jpg")).toContain("berbeda");
  expect(await run(code, "alpha.png")).toContain("tidak cocok");
  const next = await select("0 0 30 20");
  db.removeWhitelistedUser(a);
  db.addWhitelistedUser({ pn: a, addedBy: a });
  expect(await run(next, "alpha.png")).toContain("tidak cocok");
  expect(sent).not.toHaveBeenCalled();
}, 15000);

it("respects EXIF rotation, handles a missing ACK and cleans output after cancellation", async () => {
  const { run, select, sent } = setup();
  const code = await select("0 0 25 25", a, "rotated.jpg");
  sent.mockImplementationOnce(async file => { copyFileSync(file, path("result")); return undefined; });
  expect(await run(code, "rotated.jpg")).toContain("belum dikonfirmasi");
  expect(await sharp(path("result")).metadata()).toMatchObject({ width: 700, height: 960 });
  expect(await run("cek", "alpha.png")).toContain("Pemeriksaan salinan");
  await run("batal");
  expect(await run("pilih 0 0 25 25")).toContain("Balas file");
}, 15000);

it("checks a synthetic face and processes a 12 MP photo", async () => {
  const { run, select } = setup();
  expect(await run("cek", "drawing.png")).toContain("Dugaan wajah 1");
  expect(await run("pilih")).toContain("posisi sendiri");
  const code = await select("1");
  expect(await run(code, "drawing.png")).toContain("Dugaan wajah 0");
  expect(await run("metadata", "large.jpg")).toContain("Metadata gambar dihapus");
  expect(await sharp(path("result")).metadata()).toMatchObject({ width: 4000, height: 3000 });
}, 20000);

it("expires a selection after five minutes even if the user has its code", async () => {
  const { run, select, sent } = setup();
  const now = performance.now(), clock = vi.spyOn(performance, "now").mockReturnValue(now);
  try {
    expect(await run("cek", "alpha.png")).toContain("Pemeriksaan salinan");
    const code = await select("0 0 50 50");
    await new Promise(resolve => setTimeout(resolve, 10));
    clock.mockReturnValue(now + 301000);
    expect(await run(code, "alpha.png")).toContain("kedaluwarsa");
    expect(sent).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); }
});

it("reports incomplete OCR and warns if a QR remains after manual masking", async () => {
  const { run, select } = setup();
  vi.stubEnv("PATH", root);
  try {
    const result = await run("cek", "scan.png");
    expect(result).toContain("Email belum pasti");
    expect(result).toContain("OCR lokal tidak tersedia");
    const code = await select("0 0 40 25");
    expect(await run(code, "scan.png")).toContain("Masih ada temuan");
  } finally { vi.unstubAllEnvs(); }
}, 15000);
