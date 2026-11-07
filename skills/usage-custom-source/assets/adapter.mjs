// Runnable example for an illustrative native JSONL format. Copy this file into
// a persistent adapter directory, then change the native path/field mapping to
// match REAL usage data. Do not register it unchanged as an actual integration.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const nativeLog = fileURLToPath(new URL("./native-usage.jsonl", import.meta.url));
const since = process.argv[process.argv.indexOf("--since") + 1];
if (!/^\d{4}-\d{2}-\d{2}$/.test(since ?? "")) throw new Error("Expected --since YYYY-MM-DD");
const records = new Map();
// Example native row:
// {"sessionId":"s1","requestId":"r1","timestamp":"2026-11-08T10:00:00Z",
//  "provider":"example","model":"example-model","inputTokens":100,
//  "cachedTokens":40,"outputTokens":20}
for await (const line of createInterface({ input: createReadStream(nativeLog), crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  const row = JSON.parse(line); // An unreadable/malformed source fails the scan.
  if (typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp))) throw new Error("Missing timestamp");
  if (row.timestamp.slice(0, 10) < since) continue;
  if (!row.sessionId || !row.requestId) throw new Error("Missing native identity");
  // In THIS illustrative format inputTokens INCLUDES cache reads, and has no
  // separate cache-write category. Verify your real agent's semantics first.
  for (const value of [row.inputTokens, row.cachedTokens, row.outputTokens]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid native token counts");
  }
  if (row.cachedTokens > row.inputTokens) throw new Error("Cache exceeds input");
  const id = JSON.stringify([row.sessionId, row.requestId]);
  records.set(id, {
    version: 1, id, timestamp: row.timestamp,
    modelProviderId: row.provider, model: row.model,
    uncachedInputTokens: row.inputTokens - row.cachedTokens,
    cachedInputTokens: row.cachedTokens, cacheWriteTokens: 0,
    outputTokens: row.outputTokens,
    ...(row.costUsd === undefined ? {} : { costUsd: row.costUsd }),
  });
}
for (const record of records.values()) console.log(JSON.stringify(record));
