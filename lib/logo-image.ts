import { UPLOADED_LOGO_MAX_LENGTH } from "./agent-logo";

export const LOGO_FILE_TYPES = "image/png,image/jpeg,image/webp,image/svg+xml,image/gif";
const LOGO_PIXELS = 128;

// Draw any picked image onto a small transparent square so the stored logo is
// a tiny raster, whatever the user uploads (SVG included).
export async function logoFromFile(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Choose an image file.");
  if (file.size > 5 * 1024 * 1024) throw new Error("Choose an image under 5 MB.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode().catch(() => { throw new Error("That image couldn't be read."); });
    const width = image.naturalWidth || LOGO_PIXELS;
    const height = image.naturalHeight || LOGO_PIXELS;
    const scale = Math.min(LOGO_PIXELS / width, LOGO_PIXELS / height);
    const canvas = document.createElement("canvas");
    canvas.width = LOGO_PIXELS;
    canvas.height = LOGO_PIXELS;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("That image couldn't be read.");
    context.imageSmoothingQuality = "high";
    context.drawImage(image, (LOGO_PIXELS - width * scale) / 2, (LOGO_PIXELS - height * scale) / 2, width * scale, height * scale);
    const png = canvas.toDataURL("image/png");
    const logo = png.length <= UPLOADED_LOGO_MAX_LENGTH ? png : canvas.toDataURL("image/webp", 0.85);
    if (logo.length > UPLOADED_LOGO_MAX_LENGTH) throw new Error("That image is too detailed. Try a simpler logo.");
    return logo;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function agentSlug(name: string): string {
  return name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "agent";
}
