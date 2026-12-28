export function usageBar(used: number, total: number, kind: "compact" | "wide"): string {
  if (total <= 0) return "Persentase tidak tersedia";
  const ratio = Math.max(0, Math.min(1, used / total));
  const width = kind === "compact" ? 10 : 20;
  const filled = Math.round(ratio * width);
  const bar = (kind === "compact" ? "▰" : "█").repeat(filled)
    + (kind === "compact" ? "▱" : "░").repeat(width - filled);
  return bar + " " + Math.round(ratio * 100) + "%";
}
