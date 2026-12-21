import { expect, it } from "vitest";
import { prettyFactory } from "pino-pretty";
import { createLogger } from "../../src/utils/logger.js";

it("scrubs raw JSON, pretty output, child bindings, formatted errors and signed URLs", () => {
  const lines: string[] = [];
  const logger = createLogger("debug", { write(line) { lines.push(line); } });
  const pn = "628000012345:17@s.whatsapp.net";
  const lid = "700000123456@lid";
  const signed = "https://cdn.invalid/private-path?X-Amz-Signature=secret-value";
  const data = { actorId: pn, nested: [{ [lid]: signed, apiKey: "secret-value" }], pushName: "SecretName" };
  logger.child({ module: "baileys", senderId: pn }).warn({ ...data, durationMs: 19,
    err: new Error("403 " + signed + " " + lid) }, "Gagal %s %s", pn, signed);
  logger.info("Request %s %s %s %s", "1201234567890-12345@g.us", encodeURIComponent(signed),
    "+62 800 0012 345", "Bearer secret-value");
  logger.error(new Error("error " + pn + " " + signed));
  expect(lines).toHaveLength(3);
  const pretty = prettyFactory({ colorize: false });
  for (const line of lines) {
    for (const out of [line, pretty(line)]) {
      expect(out).not.toMatch(/6280000|700000|120123|800 0012|private-path|secret-value|SecretName|cdn\.invalid|whatsapp\.net|@lid/);
    }
  }
  expect(JSON.parse(lines[0]!)).toMatchObject({ durationMs: 19, module: "baileys" });
  expect(pretty(lines[0]!)).toContain("Gagal");
  expect(data.actorId).toBe(pn);
});
