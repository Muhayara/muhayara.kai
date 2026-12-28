import { afterEach, expect, it, vi } from "vitest";
import { createHelpCommand } from "../../src/commands/general/help.js";
import { CommandRegistry } from "../../src/core/registry.js";
import type { BotContext, Category } from "../../src/core/types.js";

afterEach(() => vi.useRealTimers());

async function render(text: string, isOwner = false, isGroup = false, enabledCommands?: string[], pushName = "Kai") {
  const registry = new CommandRegistry({ enabledCommands });
  function add(category: Category, name: string, aliases: string[] = []) {
    registry.register({ name, aliases, category, description: "Detail " + name,
      permission: category === "owner" ? "owner" : "whitelist", async run() {} });
  }
  add("owner", "health");
  add("general", "ping");
  add("tools", "antrean");
  add("tools", "qr");
  add("group", "group");
  add("ai", "ai");
  add("downloader", "mystats");
  add("downloader", "dl");
  add("media", "ssoundc", ["sac"]);
  add("media", "ssound", ["sa"]);
  add("media", "s");
  add("media", "wm");
  add("media", "extra");
  const help = createHelpCommand(registry, { defaultPrefix: "." });
  registry.register(help);
  const reply = vi.fn(async (_text: string) => "ok");
  const args = text.split(/\s+/).slice(1);
  await help.run({text, isGroup, isOwner, pushName, reply} as unknown as BotContext, args, args.join(" "));
  expect(reply).toHaveBeenCalledOnce();
  return reply.mock.calls[0]![0];
}

it("renders the full owner menu with the preferred shortcuts and extra commands once", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-28T08:00:00Z"));
  expect(await render(".menu", true)).toBe(`✧\`\`\`Muhayara.Kai\`\`\`
───────────────
Selamat sore, \`Kai\`.

> 14 perintah aktif
> Group Chat
> Personal Chat

\`\`\`Media & Sticker\`\`\`
*\`.s　.sa　.sac　.wm\`*
*\`.extra\`*

\`\`\`Downloader\`\`\`
*\`.dl\`*

\`\`\`AI Assistant\`\`\`
*\`.ai\`*

\`\`\`Utilities\`\`\`
*\`.qr\`*

\`\`\`Group Management\`\`\`
*\`.group\`*

\`\`\`General\`\`\`
*\`.ping　.mystats\`*
*\`.antrean\`*

\`\`\`Owner\`\`\`
*\`.health\`*

───────────────
⌕ \`.help <perintah>\`
⌗ \`.menu <kategori>\`

© Muhayara.Kai`);
});

it.each([["03:59","malam"],["04:00","pagi"],["10:59","pagi"],["11:00","siang"],
  ["14:59","siang"],["15:00","sore"],["17:59","sore"],["18:00","malam"],["00:00","malam"]])(
  "greets at %s WIB", async (time, word) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T"+time+":00+07:00"));
    expect(await render(".menu")).toContain("Selamat "+word+", `Kai`.");
  });

it("keeps command details distinct from category names", async () => {
  for (const key of ["ai","group"]) {
    const page = await render("!menu "+key);
    expect(page).toContain("1 perintah aktif");
    expect(page).toContain("\n*`."+key+"`*\n");
    expect(page).toContain("⌗ `.menu`");
    expect(page).not.toContain(".ping");
    expect(await render(".help "+key)).toContain("Detail "+key);
  }
  expect(await render(".menu Media & Sticker")).toBe(await render(".menu media"));
  expect(await render(".menu Utilities")).toContain(".qr");
  expect(await render(".menu sac")).toContain("Detail ssoundc");
});

it("respects enabled commands and hides owner commands in DM and group menus", async () => {
  for (const group of [true,false]) {
    const menu = await render(".menu", false, group, ["menu","sa","health"]);
    expect(menu).toContain("2 perintah aktif");
    expect(menu).toContain("\n*`.sa`*\n");
    expect(menu).not.toMatch(/health|Owner|General|sac/);
    expect(await render(".menu owner",false,group)).not.toContain(".health");
    expect(await render(".menu owner",true,group)).toContain(".health");
  }
});

it("keeps the greeting on one line when a name contains formatting markers", async () => {
  const menu = await render(".menu", false, false, undefined, "Kai`\n*Dev*");
  expect(menu).toContain(", `Kai Dev`.\n\n> ");
});
