import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { accessConfig, accessVerifier, type AccessVerifier } from "./access.js";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as z from "zod/mini";
import { categories } from "./status.js";
import { snapshot } from "./data.js";

const params = z.strictObject({ days: z.enum(["1","7"]), category: z.enum(categories) });
const digest = (s: string) => createHash("sha256").update(s).digest();
const assets = new Map([
  ["/", ["index.html", "text/html"]], ["/dashboard.css", ["dashboard.css", "text/css"]],
  ["/dashboard.js", ["dashboard.js", "text/javascript"]], ["/mark.svg", ["mark.svg","image/svg+xml"]],
] as const);
const headers = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
  "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin",
};

export function dashboard(options: { root: string; production?: boolean; token?: string; access?: AccessVerifier }) {
  const auth = options.token ? digest("Bearer " + options.token) : null;
  const cache = new Map<string, { until: number; body: string }>();
  let reset = 0, requests = 0;
  const server = createServer({ maxHeaderSize: 16384, requestTimeout: 8000, headersTimeout: 5000 }, (req, res) => {
    const reply = (status: number, type = "text/plain", body: string | Buffer = "") => {
      res.writeHead(status, { ...headers, "Content-Type": type + "; charset=utf-8" });
      res.end(body);
    };
    try {
      const host = req.headers.host;
      if (![`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`].includes(host ?? "")) return reply(403);
      if (req.method !== "GET") return reply(405);
      const url = req.url ?? "";
      if (url.length > 128) return reply(400);
      const now = Date.now();
      if (now >= reset) { reset = now + 10000; requests = 0; }
      if (++requests > 60) return reply(429);
      const assertion = req.headers["cf-access-jwt-assertion"];
      const viaTunnel = assertion !== undefined || ["cf-ray","cf-connecting-ip","x-forwarded-proto","cf-access-authenticated-user-email"]
        .some(name => req.headers[name] !== undefined);
      const sso = viaTunnel && !!options.access;
      if (sso && (typeof assertion !== "string" || !options.access?.(assertion))) return reply(403);
      if (viaTunnel && !sso && !auth) return reply(403);
      const navigation = sso && url === "/" && req.headers["sec-fetch-mode"] === "navigate"
        && req.headers["sec-fetch-dest"] === "document";
      if (!navigation && ((req.headers.origin && req.headers.origin !== (sso ? "https://bot.muhayara.my.id" : "http://" + host))
        || !["same-origin","none",undefined].includes(req.headers["sec-fetch-site"]))) return reply(403);
      for (const [route,[file,type]] of assets) {
        if (route === url) return reply(200, type, readFileSync(new URL("../../dashboard/" + file, import.meta.url)));
      }
      if (!/^\/api\/snapshot(?:\?|$)/.test(url)) return reply(404);
      if (!sso && auth && !timingSafeEqual(auth, digest(req.headers.authorization ?? ""))) return reply(401);
      const query = new URLSearchParams(url.split("?")[1]);
      const args = params.safeParse({ days:"1", category:"all", ...Object.fromEntries(query) });
      if (!args.success || query.size !== new Set(query.keys()).size) return reply(400);
      const { days, category } = args.data;
      const key = days + category;
      let entry = cache.get(key);
      if (!entry || entry.until <= now) {
        const data = snapshot(options.root, !!options.production, Number(days), category, now);
        entry = { until: now + 5000, body: JSON.stringify(data) };
        if (cache.size >= 3) cache.delete(cache.keys().next().value!);
        cache.set(key,entry);
      }
      reply(200, "application/json", entry.body);
    } catch { reply(503); }
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 60;
  server.setTimeout(10000);
  return server;
}

const productionPort = 3847;
const localPort = z.string().check(z.regex(/^[1-9]\d{3,4}$/), z.refine(value =>
  Number(value) >= 1024 && Number(value) <= 65535 && Number(value) !== productionPort));

export function dashboardPort(production: boolean, value?: string) {
  if (production) return productionPort;
  const result = localPort.safeParse(value ?? "3848");
  return result.success ? Number(result.data) : null;
}

function fail(message: string) {
  console.error("Dashboard · " + message);
  process.exitCode = 1;
}

function main(args: string[]) {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--production")) {
    return fail("Jalankan tanpa argumen untuk Bot 2 atau dengan --production untuk Bot 1.");
  }
  const production = args[0] === "--production";
  const port = dashboardPort(production, process.env.DASHBOARD_PORT);
  if (port === null) return fail("DASHBOARD_PORT harus 1024–65535. Port 3847 khusus Bot 1.");
  const token = process.env.DASHBOARD_TOKEN;
  if (token !== undefined && !/^[!-~]{16,256}$/.test(token)) return fail("DASHBOARD_TOKEN harus 16–256 karakter ASCII tanpa spasi.");

  let access: AccessVerifier | undefined;
  if (production && existsSync(accessConfig)) {
    if (!token) return fail("DASHBOARD_TOKEN tetap diperlukan untuk jalur SSH.");
    try { access = accessVerifier(accessConfig); }
    catch { return fail("Konfigurasi Cloudflare Access tidak valid."); }
  }
  const server = dashboard({ access, root: resolve(production ? "data" : "data/dev"), production, token });
  const url = "http://127.0.0.1:" + port;
  const label = production ? "Bot 1" : "Bot 2";
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      const hint = production ? "Periksa wa-bot-dashboard.service." :
        "Jika dashboard sudah aktif, buka tab yang ada. Untuk port lain, jalankan DASHBOARD_PORT=" +
          (port === 3850 ? 3851 : 3850) + " pnpm dev lalu pilih 3.";
      return fail(label + " gagal dimulai. Port " + port + " sudah dipakai (EADDRINUSE). " + hint);
    }
    fail(label + " gagal membuka " + url + " (" + (error.code ?? "kesalahan jaringan") + ").");
  });
  server.listen(port, "127.0.0.1", () => console.log("Muhayara.Kai · " + label + " · " + url + " · Ctrl+C untuk berhenti"));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2));
}
