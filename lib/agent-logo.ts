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

// Logos uploaded in settings are downscaled in the browser to a small raster
// image. SVG is excluded so stored markup can never reach the page.
export const UPLOADED_LOGO_MAX_LENGTH = 120_000;
export function isUploadedAgentLogo(value: string): boolean {
  return value.length <= UPLOADED_LOGO_MAX_LENGTH && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

export const isAgentLogoSource = (value: string) => isUploadedAgentLogo(value) || isAgentLogoUrl(value);

export const agentLogosMigration = "CREATE TABLE agent_logos (agent_id TEXT PRIMARY KEY, logo TEXT NOT NULL);";

// An uploaded logo wins; otherwise shared slugs use the first saved URL by
// immutable machine ID.
export function customAgentLogos(
  sources: ReadonlyArray<{ id: string; machineId: string; logoUrl?: string }>,
  uploaded: ReadonlyMap<string, string> = new Map(),
) {
  const logos = new Map<string, string>();
  for (const source of [...sources].sort((a, b) => a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0)) {
    const id = `custom-${source.id}`;
    const logo = uploaded.get(id) ?? source.logoUrl;
    if (logo && !logos.has(id)) logos.set(id, logo);
  }
  return logos;
}
