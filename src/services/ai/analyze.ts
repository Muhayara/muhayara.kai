import { JobCancelledError } from "../command-jobs.js";
import { MediaQueueFullError } from "../media-job-queue.js";
import type { AiService } from "./ai-service.js";
import { LocalMediaError } from "../media/local-media.js";

export type Analyzer = Pick<AiService, "isConfigured" | "analyzeStateless">;

export async function analyze(ai: Analyzer, mode: "prompt" | "summary" | "receipt", input: string) {
  try {
    return await ai.analyzeStateless(mode, input);
  } catch (error) {
    if (error instanceof JobCancelledError || error instanceof MediaQueueFullError || error instanceof LocalMediaError) throw error;
    const limited = /429|quota|RESOURCE_EXHAUSTED/i.test(String(error));
    throw new LocalMediaError(limited ? "Kuota Gemini sedang terbatas. Coba lagi nanti." :
      "Gemini belum bisa memberikan hasil. Coba kembali nanti.");
  }
}
