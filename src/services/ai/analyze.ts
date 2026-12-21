import type { AiService } from "./ai-service.js";
import { LocalMediaError } from "../media/local-media.js";

export type Analyzer = Pick<AiService, "isConfigured" | "analyzeStateless">;

export async function analyze(ai: Analyzer, mode: "prompt" | "summary", input: string) {
  try {
    return await ai.analyzeStateless(mode, input);
  } catch (error) {
    const limited = /429|quota|RESOURCE_EXHAUSTED/i.test(String(error));
    throw new LocalMediaError(limited ? "Kuota Gemini sedang terbatas. Coba lagi nanti." :
      "Gemini belum bisa memberikan hasil. Coba kembali nanti.");
  }
}
