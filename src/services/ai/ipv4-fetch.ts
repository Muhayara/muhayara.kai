import http from "node:http";
import https from "node:https";
import { promisify } from "node:util";
import zlib from "node:zlib";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotli = promisify(zlib.brotliDecompress);

async function decompressBody(raw: Buffer, encoding: string, signal: AbortSignal): Promise<Buffer> {
  if (!raw.length || !encoding || encoding === "identity") return raw;
  const options = { maxOutputLength: MAX_RESPONSE_BYTES };
  if (encoding === "gzip" || encoding === "x-gzip") return gunzip(raw, options);
  if (encoding === "br") return brotli(raw, options);
  if (encoding === "deflate") {
    try {
      return await inflate(raw, options);
    } catch (err) {
      signal.throwIfAborted();
      if ((err as NodeJS.ErrnoException).code !== "Z_DATA_ERROR") throw err;
      return inflateRaw(raw, options);
    }
  }
  throw new Error("Encoding respons AI tidak didukung.");
}

/**
 * Custom `fetch` implementation pinned to IPv4 (`family: 4`) with persistent TLS Keep-Alive.
 * Prevents 15–35s Happy Eyeballs / broken IPv6 blackhole stalls on Linux networks when calling
 * `generativelanguage.googleapis.com` and reuses warm TLS sockets across `.ai` requests.
 */
export function createIpv4KeepAliveFetch(): typeof globalThis.fetch {
  const httpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 16,
    maxFreeSockets: 4,
  });

  const httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 16,
    maxFreeSockets: 4,
  });

  const customFetch: typeof globalThis.fetch = async (input, init) => {
    const req = input instanceof Request && init === undefined ? input : new Request(input, init);
    const url = new URL(req.url);
    const isHttps = url.protocol === "https:";
    const method = req.method || "GET";

    const bodyBytes =
      method !== "GET" && method !== "HEAD" ? Buffer.from(await req.arrayBuffer()) : null;

    const outHeaders: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    if (!outHeaders["accept-encoding"]) {
      outHeaders["accept-encoding"] = "gzip, deflate, br";
    }
    if (bodyBytes && bodyBytes.length > 0) {
      outHeaders["content-length"] = String(bodyBytes.length);
    }

    const requestFn = isHttps ? https.request : http.request;

    return await new Promise<Response>((resolve, reject) => {
      const clientReq = requestFn(
        url,
        {
          method,
          headers: outHeaders,
          agent: isHttps ? httpsAgent : httpAgent,
          family: 4,
          signal: req.signal ?? undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let received = 0;
          const tooLarge = () => res.destroy(new Error("Respons AI melebihi batas 8 MiB."));
          res.on("error", reject);
          if (method !== "HEAD" && Number(res.headers["content-length"]) > MAX_RESPONSE_BYTES) {
            tooLarge();
            return;
          }
          res.on("data", (chunk: Buffer) => {
            received += chunk.length;
            if (received > MAX_RESPONSE_BYTES) { tooLarge(); return; }
            chunks.push(chunk);
          });
          res.on("end", async () => {
            try {
              req.signal.throwIfAborted();
              const rawBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, received);
              chunks.length = 0;
              const contentEncoding = res.headers["content-encoding"]?.trim().toLowerCase() ?? "";
              const decoded = contentEncoding ? await decompressBody(rawBuf, contentEncoding, req.signal) : rawBuf;
              req.signal.throwIfAborted();

              const respHeaders = new Headers();
              for (const [k, v] of Object.entries(res.headers)) {
                if (v === undefined) continue;
                const lowerKey = k.toLowerCase();
                if (contentEncoding && (lowerKey === "content-encoding" || lowerKey === "content-length")) {
                  continue;
                }
                if (Array.isArray(v)) {
                  for (const item of v) respHeaders.append(k, item);
                } else {
                  respHeaders.set(k, v);
                }
              }

              const status = res.statusCode ?? 200;
              const isNullBody = method === "HEAD" || status === 204 || status === 205 || status === 304;

              resolve(
                new Response(isNullBody ? null : new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(decoded);
                    controller.close();
                  },
                }), {
                  status,
                  statusText: res.statusMessage ?? "",
                  headers: respHeaders,
                }),
              );
            } catch (err) {
              reject(err);
            }
          });
        },
      );

      clientReq.on("error", reject);

      if (bodyBytes && bodyBytes.length > 0) {
        clientReq.write(bodyBytes);
      }
      clientReq.end();
    });
  };

  return customFetch;
}
