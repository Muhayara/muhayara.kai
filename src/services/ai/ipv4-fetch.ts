import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";

function decompressBody(raw: Buffer, encodingHeader: string | undefined): Buffer {
  const enc = (encodingHeader ?? "").trim().toLowerCase();
  if (!enc || enc === "identity" || raw.length === 0) {
    return raw;
  }
  if (enc === "gzip" || enc === "x-gzip") {
    return zlib.gunzipSync(raw);
  }
  if (enc === "deflate") {
    try {
      return zlib.inflateSync(raw);
    } catch {
      return zlib.inflateRawSync(raw);
    }
  }
  if (enc === "br") {
    return zlib.brotliDecompressSync(raw);
  }
  return raw;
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
          res.on("data", (chunk: Buffer | Uint8Array) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              const rawBuf = Buffer.concat(chunks);
              const contentEncoding =
                typeof res.headers["content-encoding"] === "string"
                  ? res.headers["content-encoding"]
                  : undefined;
              const decoded = decompressBody(rawBuf, contentEncoding);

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
              const isNullBody = status === 204 || status === 205 || status === 304;

              resolve(
                new Response(isNullBody ? null : new Uint8Array(decoded), {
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
