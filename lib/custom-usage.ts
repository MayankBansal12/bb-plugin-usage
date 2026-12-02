import { createHash } from "node:crypto";
import { usageRecord, type UsageRecord } from "../collectors";
import type { CustomUsageEvent, CustomSourceInput } from "./custom-usage-contract";

export function customAgentId(source: Pick<CustomSourceInput, "id">): `custom-${string}` {
  return `custom-${source.id}`;
}

export function customSourceKey(source: Pick<CustomSourceInput, "machineId" | "id">) {
  return `custom:${source.machineId}:${source.id}`;
}

export function customUsageRecords(events: CustomUsageEvent[], source: CustomSourceInput & { machineName: string }): UsageRecord[] {
  return events.map(event => usageRecord({
    ...event,
    eventKey: `custom:${createHash("sha256").update(JSON.stringify([source.machineId, source.id, event.id])).digest("hex")}`,
    day: event.timestamp.slice(0, 10),
    agentId: customAgentId(source), agentName: source.name,
    loggedCostUsd: event.costUsd ?? null, costMode: "logged-or-estimate",
  }, { machineId: source.machineId, machineName: source.machineName }));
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
