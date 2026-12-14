import { z } from "zod";
import { readProviderJson, safeFetchFollowingRedirects } from "./downloader/url-guard.js";

const query = z.object({ bluesky: z.literal("claude.ai/referral") }).strict();

export async function lookupGold(input: unknown) {
  const parsed = query.safeParse(input);
  if (!parsed.success) return null;
  const url = new URL("https://api.bsky.app/xrpc/app.bsky.feed.searchPosts");
  url.searchParams.set("q", parsed.data.bluesky);
  url.searchParams.set("sort", "latest");
  url.searchParams.set("limit", "25");
  const { response } = await safeFetchFollowingRedirects(url.href, {
    allowedRedirectDomains: [url.hostname], timeoutMs: 12000,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { error: response.status, retryAfter: response.headers.get("retry-after") };
  }
  return { data: await readProviderJson(response) };
}
