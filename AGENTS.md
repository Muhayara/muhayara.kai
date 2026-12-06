# Project: wa-bot (Modular Multi-Purpose WhatsApp Bot)

## Tech Stack
- Runtime: Node.js `>=22.13.0` (ESM `"type": "module"`, built-in `node:sqlite`)
- Language: TypeScript 5 (`strict: true`, `noUncheckedIndexedAccess: true`, `module: "NodeNext"`)
- WhatsApp Client: `@whiskeysockets/baileys` v7 (pinned exact version)
- Validation & Logging: `zod`, `pino`
- Concurrency & Caching: `p-queue`, `lru-cache`
- Testing: `vitest`

## Commands
- Install: `pnpm install`
- Dev: `pnpm dev` (`tsx watch src/index.ts`)
- Build: `pnpm build` (`tsc -p tsconfig.build.json`)
- Start (Prod): `pnpm start` (`node --disable-warning=ExperimentalWarning dist/index.js`)
- Typecheck: `pnpm typecheck` (`tsc --noEmit`)
- Test: `pnpm test` (`vitest run`)

## Code Conventions
- ESM relative imports MUST include `.js` extension (e.g., `import { loadEnv } from "../config/env.js"`).
- Never expose raw `WASocket` on `BotContext`; route all outbound messages through `Sender` queues.
- Resolve user identity across both `@s.whatsapp.net` (PN) and `@lid` (LID) via `src/utils/jid.ts` and `BotDatabase`.
- Keep all SQLite tests isolated using `:memory:` or `os.tmpdir()` paths.

## Boundaries
- **Always:** Validate external input at boundaries with Zod; handle errors per command so one failure never crashes the process; keep RAM footprint low for ARM64 Linux deployment.
- **Ask first:** Adding new npm dependencies, changing SQLite schema tables, enabling group/media/AI features beyond current slice.
- **Never:** Commit `.env` or `data/` session files, add `eval()`/`new Function()` or arbitrary shell `exec` commands, or send unthrottled mass broadcasts.
