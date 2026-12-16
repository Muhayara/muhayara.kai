import { beginProvider, providerSkipped } from "./provider-metrics.js";
import { readProviderJson } from "./url-guard.js";

// All keys are internal provider/route names. Never include a URL, API key or chat.
export function retryDelay(header: string | null, now = Date.now()): number {
  const value = header?.trim() ?? "";
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : 60_000;
}

export class ProviderHealth {
  private readonly paused = new Map<string, number>();

  remaining(name: string): number {
    return Math.max(0, (this.paused.get(name) ?? 0) - Date.now());
  }

  pause(name: string, ms = 30_000): void {
    this.paused.set(name, Math.max(this.paused.get(name) ?? 0, Date.now() + ms));
  }

  check(name: string): void {
    if (this.remaining(name)) {
      providerSkipped();
      throw new Error("Provider sedang dalam masa tunggu.");
    }
  }

  async lookup<T>(name: string, limit: number, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.check(name);
    const signal = AbortSignal.timeout(limit);
    const finish = name.startsWith("/api/") ? undefined : beginProvider(name);
    try {
      const result = await read(signal);
      signal.throwIfAborted();
      finish?.();
      return result;
    } catch (error) {
      finish?.(signal.aborted ? "timeout" : error);
      if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) this.pause(name);
      throw error;
    }
  }

  checkResponse(name: string, response: Response): void {
    if (response.status !== 429 && response.status < 500) return;
    const retry = response.headers.get("retry-after");
    this.pause(name, response.status === 429 || retry ? retryDelay(retry) : 15_000);
    void response.body?.cancel().catch(() => {});
    throw new Error(`Provider HTTP ${response.status}`);
  }

  json(name: string, limit: number, send: (signal: AbortSignal) => Promise<Response>, maxBytes?: number) {
    return this.lookup(name, limit, async signal => {
      const response = await send(signal);
      this.checkResponse(name, response);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`Provider HTTP ${response.status}`);
      }
      return readProviderJson(response, maxBytes);
    });
  }
}
