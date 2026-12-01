export function projectName(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return "Unknown";
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  const segment = normalized.slice(normalized.lastIndexOf("/") + 1).trim();
  return segment ? segment.slice(0, 80) : "Unknown";
}
