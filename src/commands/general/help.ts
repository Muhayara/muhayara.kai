import type { CommandRegistry } from "../../core/registry.js";
import type { Category, Command } from "../../core/types.js";

export interface HelpCommandOptions {
  readonly botName?: string;
  readonly defaultPrefix?: string;
}

const CATEGORY_ORDER: readonly Category[] = [
  "media",
  "downloader",
  "group",
  "tools",
  "ai",
  "general",
  "owner",
];

const CATEGORY_LABELS: Record<Category, string> = {
  media: "Media & Stiker",
  downloader: "Downloader (11 Platform)",
  group: "Moderasi & Utilitas Grup",
  tools: "Utilitas Produktivitas",
  ai: "AI Assistant",
  general: "Umum",
  owner: "Owner & Operasional",
};

export function createHelpCommand(
  registry: CommandRegistry,
  options: HelpCommandOptions = {},
): Command {
  const botName = options.botName ?? "SoraBot";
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

      if (query) {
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

      const visibleCommands = registry
        .listAll()
        .filter((cmd) => (cmd.permission === "owner" ? ctx.isOwner : true));

      const grouped = new Map<Category, Command[]>();
      for (const cmd of visibleCommands) {
        const bucket = grouped.get(cmd.category) ?? [];
        bucket.push(cmd);
        grouped.set(cmd.category, bucket);
      }

      const menuScopeLabel = ctx.isGroup ? "Menu Grup Whitelist" : "Menu Chat Personal";
      const sections: string[] = [
        `*${botName}* — ${menuScopeLabel}`,
        `Halo, *${ctx.pushName}*! (${visibleCommands.length} perintah aktif)`,
        `Ketik \`${prefix}help <perintah>\` untuk detail & alias.`,
      ];

      for (const category of CATEGORY_ORDER) {
        const cmds = grouped.get(category);
        if (!cmds || cmds.length === 0) continue;
        const label = CATEGORY_LABELS[category] ?? category;
        const rows = cmds.map((c) => `  • \`${prefix}${c.name}\` — ${c.description}`);
        sections.push(`\n*${label}*\n${rows.join("\n")}`);
      }

      sections.push(
        `\n💡 *Tip Cepat:* \`${prefix}sa 25s 60fps\` (stiker suara maks 30s) • \`${prefix}s 45s 24fps\` (stiker animasi maks 180s) • \`${prefix}wm Pack | Author\` • \`${prefix}qc\` (reply chat)`,
      );

      await ctx.reply(sections.join("\n"));
    },
  };
}
