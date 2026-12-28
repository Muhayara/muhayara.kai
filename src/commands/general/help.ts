import type { CommandRegistry } from "../../core/registry.js";
import type { Category, Command } from "../../core/types.js";

export interface HelpCommandOptions {
  readonly botName?: string;
  readonly defaultPrefix?: string;
}

// Presentation only. Look up every entry in the registry before displaying it.
const layout = [
  { key: "media", label: "Media & Sticker", rows: [
    "s sa sac wm", "brat bratvid qc qct", "smeme ttp toimg", "tovn tomp3 compress", "hd removebg mediainfo",
  ] },
  { key: "downloader", label: "Downloader", rows: [
    "dl tt ig yt yta", "play x reddit fb", "threads pin capcut", "spotify soundcloud",
    "mediafire terabox", "ttsticker telesticker",
  ] },
  { key: "ai", label: "AI Assistant", rows: ["ai aimodel imgprompt", "transcribe ytsummary"] },
  { key: "tools", label: "Utilities", rows: ["qr scanqr calc tr", "pdf mergepdf compresspdf", "receipt redact remind"] },
  { key: "group", label: "Group Management", rows: [
    "kick addmember promote", "demote welcome goodbye", "antilink mute groupinfo",
    "group hidetag tagall", "linkgrup revokelink del",
  ] },
  { key: "general", label: "General", rows: ["ping info mystats", "antrean batal wrapped"] },
  { key: "owner", label: "Owner", rows: ["health errors backup", "logs logexport"] },
] as const satisfies readonly { key: Category; label: string; rows: readonly string[] }[];

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", hourCycle: "h23" });
function greeting() {
  const hour = Number(clock.format(new Date()));
  if (hour < 4 || hour >= 18) return "malam";
  if (hour < 11) return "pagi";
  return hour < 15 ? "siang" : "sore";
}

function menuGroups(registry: CommandRegistry, visible: readonly Command[]) {
  const remaining = new Set(visible);
  const groups = layout.map(({ key, label, rows }) => {
    const lines: string[][] = [];
    for (const row of rows) {
      const names = row.split(" ").filter(name => {
        const cmd = registry.get(name);
        return cmd && remaining.delete(cmd);
      });
      if (names.length) lines.push(names);
    }
    return { key, label, lines };
  });
  // Additional commands follow their registered category. Help already appears in the footer.
  for (const group of groups) {
    const extra = [...remaining].filter(c => c.category === group.key && c.name !== "help");
    for (let i = 0; i < extra.length; i += 3) group.lines.push(extra.slice(i, i + 3).map(c => c.name));
  }
  return groups.filter(group => group.lines.length);
}

export function createHelpCommand(
  registry: CommandRegistry,
  options: HelpCommandOptions = {},
): Command {
  const botName = options.botName ?? "Muhayara.Kai";
  const prefix = options.defaultPrefix ?? "!";

  return {
    name: "help",
    aliases: ["menu", "h"],
    category: "general",
    description: "Tampilkan daftar perintah yang tersedia atau detail satu perintah.",
    usage: "help [nama_command]",
    permission: "whitelist",
    cooldownMs: 1_500,
    async run(ctx, args) {
      const query = args[0]?.trim().toLowerCase();

      // .menu ai and .menu group open categories. .help ai and .help group show command details.
      const isMenu = /menu$/i.test(ctx.text.trim().split(/\s+/, 1)[0] ?? "");
      const category = args.join(" ").toLowerCase();
      const selected = isMenu && query
        ? layout.find(g => g.key === category || g.label.toLowerCase() === category)
        : undefined;
      if (query && !selected) {
        const target = registry.get(query);
        if (!target || (target.permission === "owner" && !ctx.isOwner)) {
          await ctx.reply(`❓ Perintah *${query}* tidak ditemukan.`);
          return;
        }

        const aliasText =
          target.aliases && target.aliases.length > 0
            ? target.aliases.map((a) => `${prefix}${a}`).join(", ")
            : "-";
        const usageText = `${prefix}${target.usage ?? target.name}`;

        const detailLines = [
          `📖 *Detail Perintah: ${prefix}${target.name}*`,
          `• Deskripsi: ${target.description}`,
          `• Cara pakai: \`${usageText}\``,
          `• Alias: ${aliasText}`,
          `• Akses: ${target.permission ?? "whitelist"}`,
          ...(target.groupOnly ? ["• Ruang: Khusus Grup Whitelist"] : []),
        ];
        await ctx.reply(detailLines.join("\n"));
        return;
      }

      const visible = registry.listAll().filter(c => ctx.isOwner || c.permission !== "owner");
      const groups = menuGroups(registry, visible).filter(g => !selected || g.key === selected.key);
      if (selected && !groups.length) {
        await ctx.reply("Kategori tidak tersedia. Ketik " + prefix + "menu untuk melihat daftar.");
        return;
      }
      const count = selected ? groups[0]!.lines.flat().length : visible.length;
      const name = ctx.pushName.replace(/[\r\n*`]+/g, " ").trim();
      const divider = "───────────────";
      const sections = [
        "✧```" + botName + "```", divider,
        "Selamat " + greeting() + (name ? ", `" + name + "`" : "") + ".", "",
        "> " + count + " perintah aktif", "> Group Chat", "> Personal Chat",
      ];
      for (const group of groups) {
        sections.push("", "```" + group.label + "```");
        for (const line of group.lines) {
          sections.push("*`" + line.map(cmd => prefix + cmd).join("\u3000") + "`*");
        }
      }
      sections.push("", divider, "⌕ `" + prefix + "help <perintah>`",
        "⌗ `" + prefix + (selected ? "menu" : "menu <kategori>") + "`", "", "© " + botName);
      await ctx.reply(sections.join("\n"), { linkPreview: false });
    },
  };
}
