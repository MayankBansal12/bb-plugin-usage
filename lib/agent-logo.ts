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
