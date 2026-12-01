// Used at registration and rendering boundaries. Logos are image URLs, never
// markup or server-side fetch targets. An empty string clears a saved logo.
export function isAgentLogoUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return value.length <= 2048 && url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

// Shared slugs use the first saved logo by immutable machine ID.
export function customAgentLogos(sources: ReadonlyArray<{ id: string; machineId: string; logoUrl?: string }>) {
  const logos = new Map<string, string>();
  for (const source of [...sources].sort((a, b) => a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0)) {
    const id = `custom-${source.id}`;
    if (source.logoUrl && !logos.has(id)) logos.set(id, source.logoUrl);
  }
  return logos;
}
