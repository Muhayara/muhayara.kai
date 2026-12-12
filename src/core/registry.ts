import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Command } from "./types.js";

function isValidCommand(candidate: unknown): candidate is Command {
  if (typeof candidate !== "object" || candidate === null) return false;
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.name === "string" &&
    obj.name.length > 0 &&
    typeof obj.category === "string" &&
    typeof obj.description === "string" &&
    typeof obj.run === "function"
  );
}

export interface CommandRegistryOptions {
  readonly enabledCommands?: readonly string[] | null;
}

export class CommandRegistry {
  private readonly byTrigger = new Map<string, Command>();
  private readonly commands: Command[] = [];
  private readonly enabledFilter: ReadonlySet<string> | null;

  constructor(options: CommandRegistryOptions = {}) {
    const normalized = (options.enabledCommands ?? [])
      .map((name) => name.trim().replace(/^[.!/]+/, "").toLowerCase())
      .filter((name) => name.length > 0);
    this.enabledFilter = normalized.length > 0 ? new Set(normalized) : null;
  }

  public register(command: Command): void {
    const primary = command.name.trim().toLowerCase();
    if (!primary) {
      throw new Error("Command name cannot be empty.");
    }

    const normalizedAliases: string[] = [];
    for (const alias of command.aliases ?? []) {
      const clean = alias.trim().toLowerCase();
      if (!clean) continue;
      if (clean === primary || normalizedAliases.includes(clean)) {
        throw new Error(`Duplicate command name or alias: "${clean}"`);
      }
      normalizedAliases.push(clean);
    }

    if (this.enabledFilter) {
      const allowed =
        this.enabledFilter.has(primary) ||
        normalizedAliases.some((alias) => this.enabledFilter!.has(alias));
      if (!allowed) {
        return;
      }
    }

    if (this.byTrigger.has(primary)) {
      throw new Error(`Duplicate command name or alias: "${primary}"`);
    }
    for (const alias of normalizedAliases) {
      if (this.byTrigger.has(alias)) {
        throw new Error(`Duplicate command name or alias: "${alias}"`);
      }
    }

    this.byTrigger.set(primary, command);
    for (const alias of normalizedAliases) {
      this.byTrigger.set(alias, command);
    }
    this.commands.push(command);
  }

  public get(nameOrAlias: string): Command | undefined {
    return this.byTrigger.get(nameOrAlias.trim().toLowerCase());
  }

  public listAll(): readonly Command[] {
    return this.commands;
  }

  /**
   * Auto-discovers static command modules inside a directory (compatible with both `tsx` `.ts` and compiled `dist` `.js`).
   */
  public async loadStaticCommandsFromDir(dirUrl: URL): Promise<number> {
    const rootDir = fileURLToPath(dirUrl);
    if (!fs.existsSync(rootDir)) return 0;

    const currentFile = fileURLToPath(import.meta.url);
    const expectedExt = currentFile.endsWith(".ts") ? ".ts" : ".js";

    const walk = (dir: string): string[] => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...walk(full));
        } else if (
          entry.isFile() &&
          entry.name.endsWith(expectedExt) &&
          !entry.name.endsWith(".d.ts")
        ) {
          files.push(full);
        }
      }
      return files;
    };

    let loaded = 0;
    for (const file of walk(rootDir)) {
      const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
      const candidate = mod.default;
      if (isValidCommand(candidate)) {
        this.register(candidate);
        loaded += 1;
      }
    }
    return loaded;
  }
}
