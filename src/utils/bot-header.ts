const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", hour: "2-digit", hourCycle: "h23" });
function greeting() {
  const hour = Number(clock.format(new Date()));
  if (hour < 4 || hour >= 18) return "malam";
  if (hour < 11) return "pagi";
  return hour < 15 ? "siang" : "sore";
}

export const divider = "───────────────";

export function botHeader(botName: string, pushName: string) {
  const name = pushName.replace(/[\r\n*`]+/g, " ").trim();
  const greetingLine = "Selamat " + greeting() + (name ? ", `" + name + "`" : "") + ".";
  return { name, lines: ["✧```" + botName + "```", divider, greetingLine, ""] };
}
