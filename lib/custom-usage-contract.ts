import { z } from "zod";
import { projectName } from "./project-name";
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

export type CustomUsageEvent = z.infer<typeof customUsageEvent>;

// Validate the entire batch on the execution host before any output leaves it.
// Never echo a malformed line (it might contain a prompt).
export function parseCustomEvents(output: string): CustomUsageEvent[] {
  if (Buffer.byteLength(output) > CUSTOM_OUTPUT_MAX_BYTES) throw new Error("Adapter output exceeds 4 MiB. Replay fewer days with the same record IDs; do not change IDs for imported usage.");
  const records: CustomUsageEvent[] = [];
  const ids = new Set<string>();
  let totalTokens = 0;
  for (const [index, line] of output.split("\n").entries()) {
    if (!line.trim()) continue;
    let json: unknown;
    try { json = JSON.parse(line); } catch { throw new Error(`Adapter line ${index + 1}: invalid JSON.`); }
    const result = customUsageEvent.safeParse(json);
    if (!result.success) {
      const fields = [...new Set(result.error.issues.map(issue => issue.path.join(".") || "record"))].join(", ");
      throw new Error(`Adapter line ${index + 1}: invalid usage fields (${fields}). See the usage-custom-source skill.`);
    }
    const event = result.data;
    totalTokens += event.uncachedInputTokens + event.cachedInputTokens + event.cacheWriteTokens + event.outputTokens;
    if (!Number.isSafeInteger(totalTokens)) throw new Error("Adapter token total exceeds the safe integer range.");
    if (ids.has(event.id)) throw new Error(`Adapter line ${index + 1}: duplicate event ID in this scan.`);
    if (Date.parse(event.timestamp) > Date.now() + 86_400_000) throw new Error(`Adapter line ${index + 1}: timestamp is in the future.`);
    ids.add(event.id);
    if (ids.size > 10_000) throw new Error("Adapter returned more than 10,000 records. Replay fewer days with the same record IDs; do not change IDs for imported usage.");
    records.push({ ...event, ...(event.project === undefined ? {} : { project: projectName(event.project) }) });
  }
  return records;
}
