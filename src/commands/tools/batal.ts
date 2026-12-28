import { markInvalidInput } from "../../services/health/command-perf.js";
import { z } from "zod";
import { draftKey } from "../../core/draft-key.js";
import type { Command } from "../../core/types.js";
import type { CommandJobs } from "../../services/command-jobs.js";

const jobId = z.string().regex(/^[1-9]\d{5}$/);

export function createBatalCommand(jobs: CommandJobs, prefix = "."): Command {
  return {
    name: "batal",
    category: "tools",
    description: "Batalkan satu pekerjaanmu yang masih menunggu di chat ini.",
    usage: "batal <id>",
    permission: "whitelist",
    cooldownMs: 0,
    async run(ctx, _args, rawArgs) {
      const id = jobId.safeParse(rawArgs.replace(/^#/, ""));
      if (!id.success) {
        markInvalidInput();
        await ctx.reply(`Ketik \`${prefix}antrean\` untuk melihat ID, lalu \`${prefix}batal <id>\`.`);
        return;
      }
      const status = jobs.cancel(draftKey(ctx), id.data);
      if (status !== "cancelled") markInvalidInput();
      const replies = {
        missing: "Pekerjaanmu dengan ID itu tidak ditemukan di chat ini.",
        running: "Pekerjaan sudah diproses dan tidak bisa dibatalkan.",
        cancelled: `Pekerjaan #${id.data} dibatalkan.`,
      };
      await ctx.reply(replies[status]);
    },
  };
}
