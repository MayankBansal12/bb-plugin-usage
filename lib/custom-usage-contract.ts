import { z } from "zod";
import { isAgentLogoUrl } from "./agent-logo";

export const CUSTOM_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
export const CUSTOM_TIMEOUT_MS = 60_000;
export const customId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "Use a lowercase slug of at most 48 characters.");
const label = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x1f\x7f]+$/);
export const customSourceInput = z.object({
  id: customId,
  name: label(80),
  logoUrl: z.string().refine(value => value === "" || isAgentLogoUrl(value), "Use an HTTPS image URL without credentials, or an empty string to clear it.").optional(),
  machineId: label(200),
  machineName: label(200),
  adapter: label(4096).refine(path => /^(\/|[A-Za-z]:[\\/])/.test(path) && /\.mjs$/.test(path),
    "Use an absolute .mjs path on the selected machine."),
});
export type CustomSourceInput = z.infer<typeof customSourceInput>;

const tokens = z.number().int().nonnegative().max(1_000_000_000_000);
export const customUsageEvent = z.object({
  version: z.literal(1),
  id: label(300),
  timestamp: z.iso.datetime({ offset: true }),
  modelProviderId: label(100),
  model: label(200),
  project: label(80).optional(),
  uncachedInputTokens: tokens,
  cachedInputTokens: tokens,
  cacheWriteTokens: tokens,
  outputTokens: tokens,
  costUsd: z.number().finite().nonnegative().max(1_000_000_000).optional(),
}).strict();

