import { createHash } from "node:crypto";
import { projectName, usageRecord, type UsageRecord } from "../collectors";
import { CUSTOM_OUTPUT_MAX_BYTES, customUsageEvent, type CustomSourceInput } from "./custom-usage-contract";

export function customAgentId(source: Pick<CustomSourceInput, "id">): `custom-${string}` {
  return `custom-${source.id}`;
}

export function customSourceKey(source: Pick<CustomSourceInput, "machineId" | "id">) {
  return `custom:${source.machineId}:${source.id}`;
}

// No partial imports: parse and validate the entire successful output before
// any database write. Never echo a malformed line (it might contain a prompt).
export function parseCustomUsage(output: string, source: CustomSourceInput): UsageRecord[] {
  if (Buffer.byteLength(output) > CUSTOM_OUTPUT_MAX_BYTES) throw new Error("Adapter output exceeds 4 MiB. Emit daily aggregates or a smaller history window.");
  const records: UsageRecord[] = [];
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
    if (ids.size > 10_000) throw new Error("Adapter returned more than 10,000 records. Emit daily aggregates instead.");
    records.push(usageRecord({
      ...event,
      project: projectName(event.project),
      eventKey: `custom:${createHash("sha256").update(JSON.stringify([source.machineId, source.id, event.id])).digest("hex")}`,
      // Keep the event's calendar day in its supplied timezone.
      day: event.timestamp.slice(0, 10),
      agentId: customAgentId(source), agentName: source.name,
      loggedCostUsd: event.costUsd ?? null, costMode: "logged-or-estimate",
    }, { machineId: source.machineId, machineName: source.machineName }));
  }
  return records;
}

export function customPreview(records: UsageRecord[]) {
  return {
    recordCount: records.length,
    processedTokens: records.reduce((sum, row) => sum + row.processedTokens, 0),
    sample: records.slice(0, 3).map(({ day, model, project, uncachedInputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, costUsd, pricingStatus }) => ({
      day, model, project, uncachedInputTokens, cachedInputTokens, cacheWriteTokens, outputTokens,
      costUsd: pricingStatus === "unknown" ? null : costUsd, pricingStatus,
    })),
  };
}
