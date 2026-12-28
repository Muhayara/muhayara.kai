import { configDefaults, defineConfig } from "vitest/config";

// Each Vitest process has its own computeQueue, but both share the cgroup.
// Pair real OCR with deployment checks, away from FFmpeg and image fixtures.
const documentPhase = ["tests/commands/redact.test.ts", "tests/deploy/**/*.test.ts"];

export default defineConfig({
  test: {
    projects: [
      { test: { name: "redact-deploy", include: documentPhase, sequence: { groupOrder: 0 } } },
      { test: { name: "bot", exclude: [...configDefaults.exclude, ...documentPhase], sequence: { groupOrder: 1 } } },
    ],
  },
});
