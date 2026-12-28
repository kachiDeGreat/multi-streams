export const LINK_COLORS = [
  "#f59e0b", // Amber
  "#38bdf8", // Sky Blue
  "#22c55e", // Live Green
  "#a855f7", // Violet
  "#fb7185", // Rose
];

export function formatDataUsage(bytes: number): string {
  if (!bytes || bytes <= 0) return "0.0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  return `${mb.toFixed(1)} MB`;
}
