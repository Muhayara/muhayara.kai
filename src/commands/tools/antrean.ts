import { draftKey } from "../../core/draft-key.js";
import type { Command } from "../../core/types.js";
import type { CommandJobs } from "../../services/command-jobs.js";

export function createAntreanCommand(jobs: CommandJobs, prefix = "."): Command {
  return {
    name: "antrean",
    category: "tools",
    description: "Lihat pekerjaanmu yang menunggu atau diproses di chat ini.",
    usage: "antrean",
    permission: "whitelist",
    cooldownMs: 0,
    async run(ctx) {
      const mine = jobs.list(draftKey(ctx));
      if (!mine.length) {
        await ctx.reply("Tidak ada pekerjaanmu dalam antrean di chat ini.");
        return;
      }
      const lines = mine.map(job =>
        `#${job.id} • ${job.command} • ${job.waiting ? "menunggu" : "sedang diproses"}${job.progress ? " • " + job.progress : ""}`);
      const first = mine.find(job => job.waiting);
      if (first) lines.push("", `Untuk membatalkan pekerjaan yang menunggu, ketik \`${prefix}batal ${first.id}\`.`);
      await ctx.reply(["*Antreanmu di chat ini*", ...lines].join("\n"));
    },
  };
}
