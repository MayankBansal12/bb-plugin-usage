import { Buffer } from "node:buffer";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import type { AgentId, HostUsageAggregate } from "../collectors";
import { hostJsonCollectorSource } from "./host-scripts.generated";

// Agents collected by walking JSONL session logs. "devin" and "kilocode" are
// excluded: their usage lives in SQLite databases handled by their own
// collectors, and "opencode" is queried through the opencode CLI.
export type HostJsonAgentId = Exclude<AgentId, "opencode" | "devin" | "kilocode" | `custom-${string}`>;

// Agents whose host scan emits the shared aggregate-row wire format.
export type HostScanAgentId = Exclude<AgentId, "opencode" | `custom-${string}`>;

export type HostJsonScanInput = {
  agentId: HostJsonAgentId;
  roots: string[];
  cachePath: string;
  sinceDay: string;
  // Parent directories whose immediate children are per-account agent homes
  // (e.g. ~/.codex-profiles/<name> or ~/.codex-<name> for extra Codex
  // accounts). Each child's sessions/ and archived_sessions/ trees are scanned;
  // rows carry `account` = the child name minus `prefix` when one is set.
  accountRoots?: Array<{ root: string; prefix?: string }>;
  // Explicitly labelled per-account homes: each home's sessions/ and
  // archived_sessions/ trees are scanned and its rows carry `account`. An empty
  // account leaves rows untagged, so a relocated primary still merges.
  accountHomes?: Array<{ account: string; home: string }>;
};

export type HostJsonScanResult = {
  agentId: HostScanAgentId;
  fileCount: number;
  changedFileCount: number;
  reusedFileCount: number;
  failureCount: number;
  cacheWarning?: string;
  error: string | null;
  rows: HostUsageAggregate[];
  homes?: Array<{ homeTag: string; account: string; legacyTag?: string }>;
};

type CollectorDependencies = {
  buffer: typeof Buffer;
  fs: typeof import("node:fs");
  path: typeof import("node:path");
  crypto: typeof import("node:crypto");
  readline: typeof import("node:readline");
  zlib: typeof import("node:zlib");
};

const SCAN_BEGIN = "__BB_USAGE_SCAN_BEGIN__";
const SCAN_END = "__BB_USAGE_SCAN_END__";
const aggregateSchema = z.object({
  day: z.string(),
  modelProviderId: z.string(),
  model: z.string(),
  project: z.string().default("Unknown"),
  account: z.string().optional(),
  homeTag: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  loggedCostUsd: z.number().finite().nullable(),
  uncachedInputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});
const scanResultSchema = z.object({
  agentId: z.enum(["codex", "claude", "copilot", "dsh", "devin", "fx", "grok", "kilocode", "pi", "prime", "antigravity", "thaura"]),
  fileCount: z.number().int().nonnegative(),
  changedFileCount: z.number().int().nonnegative(),
  reusedFileCount: z.number().int().nonnegative(),
  failureCount: z.number().int().nonnegative(),
  cacheWarning: z.string().optional(),
  error: z.string().nullable(),
  rows: z.array(aggregateSchema),
  homes: z.array(z.object({ homeTag: z.string().regex(/^[a-f0-9]{12}$/), account: z.string(), legacyTag: z.string().optional() })).optional(),
});

// This function is compiled by generate:collectors and executed on the host. Keep
// every runtime dependency inside the function or pass it through `dependencies`.
async function hostJsonCollector(encodedInput: string, dependencies: CollectorDependencies) {
  const { buffer, fs, path, crypto, readline, zlib } = dependencies;
  // v2: retained hashed Claude response identities so repeated transcript rows
  // and copied/forked transcripts can be deduplicated before aggregation.
  // v3: added the per-session project label to every aggregate row.
  // v4: buckets days in the host's local timezone instead of UTC and drops
  // zero-token / zero-cost rows. Cached rows store a precomputed `day`, so the
  // version MUST rise or upgraded hosts keep serving UTC buckets forever,
  // silently mixed with newly parsed local ones.
  // v5: keep recorded and unpriced Pi/Prime usage in separate buckets.
  const scanBegin = "__BB_USAGE_SCAN_BEGIN__";
  const scanEnd = "__BB_USAGE_SCAN_END__";
  const input = JSON.parse(buffer.from(encodedInput, "base64").toString("utf8")) as HostJsonScanInput;
  // v6 (dsh): replace repeated attempt samples and reject missing fork cuts.
  // v6 (codex): retain hashed session/bucket identities across archive moves and copies.
  // v6 (copilot): add session summaries.
  // v7 (copilot): uncached input subtracts cache reads and writes; rows cached
  // under v6 keep the double-counted values and must be reparsed.
  // v7 (codex): skip history copied into older forks and back-to-back repeated
  // token_count records, and key buckets by the rollout's own session.
  // v8 (codex): retain an account-independent event identity so cached rows
  // can rebuild their dedup key when a configured account label changes.
  // v9 (codex): rows carry the owning home so a label rename rewrites exactly
  // that home's retained buckets instead of every row sharing the label.
  // Other agents retain their existing versions; adding Copilot must not
  // force users without Copilot to reparse unrelated session logs.
  const cacheVersion = input.agentId === "codex" ? 9 : input.agentId === "copilot" ? 7
    : input.agentId === "dsh" ? 6 : 5;
  const allowedAgents = new Set<HostJsonAgentId>(["codex", "claude", "copilot", "dsh", "fx", "grok", "pi", "prime", "antigravity", "thaura"]);
  if (!allowedAgents.has(input.agentId)) throw new Error("Unsupported usage agent.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.sinceDay)) throw new Error("Invalid usage history boundary.");
  // Extra per-account homes (e.g. Codex profiles). Only the codex parser knows
  // how to attribute them today, so other agents ignore both fields.
  const accountRoots = input.agentId === "codex" && Array.isArray(input.accountRoots)
    ? input.accountRoots.flatMap((entry) => {
      const root = typeof entry?.root === "string" ? entry.root.replace(/\/+$/, "") : "";
      return root ? [{ root, prefix: typeof entry.prefix === "string" ? entry.prefix : undefined }] : [];
    })
    : [];
  const accountHomes = input.agentId === "codex" && Array.isArray(input.accountHomes)
    ? input.accountHomes.flatMap((entry) => {
      const home = typeof entry?.home === "string" ? entry.home.replace(/\/+$/, "") : "";
      return home ? [{ account: typeof entry.account === "string" ? entry.account : "", home }] : [];
    })
    : [];

  type CachedUsageRow = HostUsageAggregate & { eventKey?: string; eventIdentity?: string };
  type CacheEntry = { signature: string; rows: CachedUsageRow[]; dshSamples?: number };
  type Cache = { version: number; agentId: HostJsonAgentId; files: Record<string, CacheEntry> };
  const failures: string[] = [];
  let cacheWarning: string | undefined;
  function cacheProblem(message: string) {
    if (input.agentId === "codex") cacheWarning = message;
    else failures.push(message);
  }
  let discoveryFailed = false;
  const cutoffMs = Date.parse(`${input.sinceDay}T00:00:00Z`);
  const canDecompressZstd = typeof zlib.zstdDecompressSync === "function";
  // Files discovered under an account home map to that account name.
  const accountByPath = new Map<string, string>();
  const homeByPath = new Map<string, string>();
  const homeTagFor = (home: string) => crypto.createHash("sha256").update(home).digest("hex").slice(0, 12);
  // Every observed Codex home reports its opaque tag and the account label it
  // carried this scan so the server can detect relabels of homes it never
  // configured (e.g. convention-discovered ~/.codex-* directories).
  const observedHomes = new Map<string, string>();
  const legacyTags = new Map<string, string>();
  const legacyByTag = new Map<string, string>();

  function object(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  }

  function finite(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? Number(value) : null;
  }

  function count(value: unknown) {
    return Math.max(0, Math.round(finite(value) ?? 0));
  }

  function text(value: unknown, fallback: string) {
    return typeof value === "string" && value.trim() ? value : fallback;
  }

  // Only the working directory's final segment is recorded, so usage can be
  // grouped by project without storing the machine's directory layout.
  function projectName(value: unknown) {
    if (typeof value !== "string" || !value.trim()) return "Unknown";
    const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
    const segment = normalized.slice(normalized.lastIndexOf("/") + 1);
    return segment.trim() ? segment.trim().slice(0, 80) : "Unknown";
  }

  function day(value: unknown) {
    if ((typeof value !== "string" && typeof value !== "number") || !String(value).trim()) return null;
    const timestamp = new Date(value).getTime();
    if (!Number.isFinite(timestamp)) return null;
    const parsed = new Date(timestamp);
    const result = `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
    return result >= input.sinceDay ? result : null;
  }

  function validRow(value: unknown): value is CachedUsageRow {
    const row = object(value);
    return Boolean(row
      && typeof row.day === "string"
      && typeof row.modelProviderId === "string"
      && typeof row.model === "string"
      && typeof row.project === "string"
      && (row.account === undefined || typeof row.account === "string")
      && (row.loggedCostUsd === null || finite(row.loggedCostUsd) !== null)
      && finite(row.uncachedInputTokens) !== null
      && finite(row.cachedInputTokens) !== null
      && finite(row.cacheWriteTokens) !== null
      && finite(row.outputTokens) !== null
      && (row.eventKey === undefined || typeof row.eventKey === "string")
      && (row.eventIdentity === undefined || typeof row.eventIdentity === "string")
      && (row.homeTag === undefined || typeof row.homeTag === "string"));
  }

  function validCacheEntry(value: unknown): value is CacheEntry {
    const entry = object(value);
    return Boolean(entry && typeof entry.signature === "string"
      && (entry.dshSamples === undefined || Number.isSafeInteger(entry.dshSamples) && Number(entry.dshSamples) >= 0)
      && Array.isArray(entry.rows) && entry.rows.every(validRow));
  }

  function add(target: Map<string, HostUsageAggregate>, raw: HostUsageAggregate) {
    if (raw.day < input.sinceDay) return;
    const row: HostUsageAggregate = {
      day: raw.day,
      modelProviderId: text(raw.modelProviderId, "unknown"),
      model: text(raw.model, "unknown"),
      project: text(raw.project, "Unknown"),
      loggedCostUsd: finite(raw.loggedCostUsd),
      uncachedInputTokens: count(raw.uncachedInputTokens),
      cachedInputTokens: count(raw.cachedInputTokens),
      cacheWriteTokens: count(raw.cacheWriteTokens),
      outputTokens: count(raw.outputTokens),
    };
    const account = text(raw.account, "");
    if (account) row.account = account;
    const homeTag = text(raw.homeTag, "");
    if (homeTag) row.homeTag = homeTag;
    const keyed = new Set<HostJsonAgentId>(["pi", "prime", "thaura"]).has(input.agentId);
    const key = JSON.stringify([row.day, row.modelProviderId, row.model, row.project, row.account ?? null,
      row.homeTag ?? null,
      keyed ? (row.loggedCostUsd !== null && row.loggedCostUsd > 0 ? "logged" : "estimate") : "all"]);
    const prior = target.get(key);
    if (!prior) {
      target.set(key, row);
      return;
    }
    prior.uncachedInputTokens += row.uncachedInputTokens;
    prior.cachedInputTokens += row.cachedInputTokens;
    prior.cacheWriteTokens += row.cacheWriteTokens;
    prior.outputTokens += row.outputTokens;
    if (row.loggedCostUsd !== null) prior.loggedCostUsd = (prior.loggedCostUsd ?? 0) + row.loggedCostUsd;
  }

  function mergeEvent(target: Map<string, CachedUsageRow>, raw: CachedUsageRow) {
    if (!raw.eventKey) return;
    const prior = target.get(raw.eventKey);
    if (!prior) {
      target.set(raw.eventKey, { ...raw });
      return;
    }
    // Claude currently repeats the same final counters on every content-block
    // row. Maxima also handle a partially-written/incremental row safely
    // without multiplying one API response's usage. Codex rows hold session
    // bucket totals; maxima merge an older archive copy with a continued log.
    prior.uncachedInputTokens = Math.max(prior.uncachedInputTokens, raw.uncachedInputTokens);
    prior.cachedInputTokens = Math.max(prior.cachedInputTokens, raw.cachedInputTokens);
    prior.cacheWriteTokens = Math.max(prior.cacheWriteTokens, raw.cacheWriteTokens);
    prior.outputTokens = Math.max(prior.outputTokens, raw.outputTokens);
    if (raw.loggedCostUsd !== null) prior.loggedCostUsd = Math.max(prior.loggedCostUsd ?? 0, raw.loggedCostUsd);
  }

  const v3Name = "session.v3.jsonl.zstd";
  const v4Name = "session.v4.jsonl.zstd";

  function matches(filePath: string) {
    const name = path.basename(filePath);
    if (input.agentId === "codex") return name.startsWith("rollout-") && name.endsWith(".jsonl");
    if (input.agentId === "dsh") return name === v3Name || name === v4Name;
    if (input.agentId === "copilot") return name === "events.jsonl";
    if (input.agentId === "fx" || input.agentId === "antigravity" || input.agentId === "thaura") return name === "usage.jsonl";
    if (input.agentId === "grok") return name === "unified.jsonl";
    return name.endsWith(".jsonl");
  }

  async function walk(directory: string, files: string[]) {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") {
        try {
          const stat = await fs.promises.stat(directory);
          if (stat.isFile() && matches(directory)) {
            files.push(directory);
            return;
          }
        } catch {
          // The standard discovery error below is sufficient.
        }
      }
      if (code !== "ENOENT") {
        discoveryFailed = true;
        failures.push("A usage directory could not be read.");
      }
      return;
    }
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(entryPath, files);
      else if (entry.isFile() && matches(entryPath)) files.push(entryPath);
    }
  }

  // DeepSeek Harness writes one Zstandard frame per append batch and
  // concatenates them in a single file, while Node's zlib decoder stops at the
  // end of the first frame. Frame boundaries are scanned structurally so each
  // frame can be decompressed on its own; a torn final frame (an interrupted
  // append) is returned separately instead of failing the whole file.
  function zstdFrames(source: Buffer) {
    const frames: Array<{ start: number; end: number }> = [];
    let offset = 0;
    while (offset < source.length) {
      const start = offset;
      if (source.length - offset < 4) return { frames, tornStart: start };
      if (source.readUInt32LE(offset) !== 0xfd2fb528) throw new Error("Invalid Zstandard frame magic.");
      offset += 4;
      if (offset === source.length) return { frames, tornStart: start };
      const descriptor = source.readUInt8(offset);
      offset += 1;
      if ((descriptor & 24) !== 0) throw new Error("Invalid Zstandard frame header.");
      const singleSegment = (descriptor & 32) !== 0;
      const contentSizeFlag = descriptor >>> 6;
      const dictionaryBytes = (descriptor & 3) === 3 ? 4 : descriptor & 3;
      const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
      const headerBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
      if (source.length - offset < headerBytes) return { frames, tornStart: start };
      offset += headerBytes;
      for (;;) {
        if (source.length - offset < 3) return { frames, tornStart: start };
        const blockHeader = source.readUIntLE(offset, 3);
        offset += 3;
        const blockType = (blockHeader >>> 1) & 3;
        if (blockType === 3) throw new Error("Invalid Zstandard block type.");
        const payloadBytes = blockType === 1 ? 1 : blockHeader >>> 3;
        if (source.length - offset < payloadBytes) return { frames, tornStart: start };
        offset += payloadBytes;
        if ((blockHeader & 1) !== 0) break;
      }
      if ((descriptor & 4) !== 0) {
        if (source.length - offset < 4) return { frames, tornStart: start };
        offset += 4;
      }
      frames.push({ start, end: offset });
    }
    return { frames };
  }

  async function* zstdLines(filePath: string) {
    if (!canDecompressZstd) throw new Error("This Node.js cannot decompress Zstandard usage logs.");
    const source = await fs.promises.readFile(filePath);
    const { frames, tornStart } = zstdFrames(source);
    for (const frame of frames) {
      yield* zlib.zstdDecompressSync(source.subarray(frame.start, frame.end)).toString("utf8").split("\n");
    }
    // The torn tail still yields the complete records written before the
    // interrupted append; the rest becomes readable once the log is repaired.
    if (tornStart !== undefined) {
      try {
        yield* zlib.zstdDecompressSync(source.subarray(tornStart), { finishFlush: zlib.constants.ZSTD_e_flush }).toString("utf8").split("\n");
      } catch { /* unreadable bytes stay unread until a later scan */ }
    }
  }

  // An attempt that never committed a message carries its usage in the
  // stream's last usage chunk; committed messages carry it on data.usage.
  function lastStreamUsage(stream: unknown) {
    if (!Array.isArray(stream)) return null;
    let usage: Record<string, unknown> | null = null;
    for (const entry of stream) {
      const chunk = object(object(entry)?.chunk);
      if (chunk?.type !== "usage") continue;
      const candidate = object(chunk.usage);
      if (candidate) usage = candidate;
    }
    return usage;
  }

  async function parseFile(filePath: string, entry: CacheEntry): Promise<CachedUsageRow[]> {
    const rows = new Map<string, HostUsageAggregate>();
    const events = new Map<string, CachedUsageRow>();
    const fileAccount = accountByPath.get(filePath);
    const fileHome = homeByPath.get(filePath);
    const fileHomeTag = fileHome === undefined ? undefined : homeTagFor(fileHome);
    let codexModel = "codex-unknown";
    let codexSessionId = path.basename(filePath);
    let codexSessionKnown = false;
    // Older Codex forks start by replaying every ancestor's session_meta and
    // history, re-stamped within milliseconds of the fork.
    // Those calls already count in the ancestors' rollouts, so a fork carrying
    // ancestor metadata skips token counts stamped within two seconds of its
    // start. Without a usable timestamp nothing is skipped.
    let codexForkStart = NaN;
    let codexCopiedHistory = false;
    // Codex can log the same call twice in a row; counters and running totals
    // identify the repeat. Totals can reset, so only the previous call matches.
    let codexLastCall = "";
    // Session-scoped project, learned from the first record that carries a
    // working directory and reused for later rows in the same file.
    let sessionProject = "Unknown";
    // dsh keeps the active request's provider/model on request/context rows;
    // settlements without a committed message fall back to it.
    let dshProvider = "unknown";
    let dshModel = "unknown";
    // A forked/seeded dsh session replays its parent's leading events before a
    // session/end-seed marker; events at or before the last marker are the
    // parent's, not this session's usage. The marker is sequenced after the
    // inherited prefix, so settlements are buffered and applied once the
    // boundary is known.
    let dshVersion: unknown;
    let dshSamples = 0;
    let dshSeeded = false;
    let dshEndSeedSeq = -1;
    type DshSettlement = { seq: number; turn: number; step: number; row: HostUsageAggregate };
    const dshSettlements: DshSettlement[] = [];
    // Samples within one attempt replace each other; a retry closes that slot.
    let dshLastSettlement: DshSettlement | undefined;
    const lines: AsyncIterable<string> = filePath.endsWith(".zstd")
      ? zstdLines(filePath)
      : readline.createInterface({ input: fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: 1024 * 1024 }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { continue; }
      const value = object(raw);
      if (!value) continue;

      if (input.agentId === "codex") {
        const payload = object(value.payload);
        const stamp = typeof value.timestamp === "string" || typeof value.timestamp === "number"
          ? new Date(value.timestamp).getTime() : NaN;
        if (value.type === "session_meta" && payload) {
          if (!codexSessionKnown) {
            codexSessionId = text(payload.id, codexSessionId);
            codexForkStart = stamp;
          } else if (payload.id !== codexSessionId) codexCopiedHistory = true;
          codexSessionKnown = true;
        }
        if ((value.type === "turn_context" || value.type === "session_meta") && payload) {
          codexModel = text(payload.model, codexModel);
          if (typeof payload.cwd === "string") sessionProject = projectName(payload.cwd);
        }
        if (value.type !== "event_msg" || payload?.type !== "token_count") continue;
        const usage = object(object(payload.info)?.last_token_usage);
        const usageDay = day(value.timestamp);
        if (!usage || !usageDay) continue;
        const totals = object(object(payload.info)?.total_token_usage);
        const call = finite(totals?.total_tokens) === null ? "" : JSON.stringify([usage.input_tokens,
          usage.cached_input_tokens, usage.output_tokens, usage.reasoning_output_tokens, totals?.total_tokens, totals?.input_tokens]);
        const repeated = call !== "" && call === codexLastCall;
        codexLastCall = call;
        const sinceFork = stamp - codexForkStart;
        if (repeated || (codexCopiedHistory && sinceFork >= 0 && sinceFork < 2000)) continue;
        const inputTokens = count(usage.input_tokens);
        const cached = Math.min(inputTokens, count(usage.cached_input_tokens));
        add(rows, {
          day: usageDay, modelProviderId: "openai", model: codexModel, project: sessionProject, loggedCostUsd: null,
          account: fileAccount, homeTag: fileHomeTag,
          uncachedInputTokens: inputTokens - cached, cachedInputTokens: cached,
          cacheWriteTokens: count(usage.cache_write_input_tokens), outputTokens: count(usage.output_tokens),
        });
        continue;
      }

      if (input.agentId === "claude") {
        if (value.type !== "assistant") continue;
        const message = object(value.message);
        const usage = object(message?.usage);
        const usageDay = day(value.timestamp);
        if (!message || !usage || !usageDay) continue;
        const model = text(message.model, "claude-unknown");
        const uncached = count(usage.input_tokens);
        const cached = count(usage.cache_read_input_tokens);
        const writes = count(usage.cache_creation_input_tokens);
        const output = count(usage.output_tokens);
        if (model === "<synthetic>" && uncached + cached + writes + output === 0) continue;
        const rawIdentity = typeof message.id === "string" && message.id
          ? `message:${message.id}`
          : typeof value.requestId === "string" && value.requestId ? `request:${value.requestId}` : null;
        if (typeof value.cwd === "string") sessionProject = projectName(value.cwd);
        const row: CachedUsageRow = {
          day: usageDay, modelProviderId: "anthropic", model, project: sessionProject, loggedCostUsd: null,
          uncachedInputTokens: uncached, cachedInputTokens: cached, cacheWriteTokens: writes, outputTokens: output,
          eventKey: rawIdentity ? crypto.createHash("sha256").update(rawIdentity).digest("hex") : undefined,
        };
        if (row.eventKey) mergeEvent(events, row);
        else add(rows, row);
        continue;
      }

      if (input.agentId === "copilot") {
        const data = object(value.data);
        if (value.type === "session.start") {
          const context = object(data?.context);
          if (typeof context?.cwd === "string") sessionProject = projectName(context.cwd);
          continue;
        }
        if (value.type !== "session.shutdown") continue;
        const usageDay = day(value.timestamp);
        const eventId = typeof value.id === "string" ? value.id : "";
        const modelMetrics = object(data?.modelMetrics);
        if (!usageDay || !eventId || !modelMetrics) continue;
        for (const [modelName, rawMetrics] of Object.entries(modelMetrics)) {
          const usage = object(object(rawMetrics)?.usage);
          if (!usage) continue;
          const inputTokens = count(usage.inputTokens);
          const cached = count(usage.cacheReadTokens);
          const writes = count(usage.cacheWriteTokens);
          const output = count(usage.outputTokens);
          const uncached = Math.max(0, inputTokens - cached - writes);
          if (uncached + cached + writes + output === 0) continue;
          mergeEvent(events, {
            eventKey: crypto.createHash("sha256").update(`copilot:${eventId}:${modelName}`).digest("hex"),
            day: usageDay, modelProviderId: "github-copilot", model: text(modelName, "unknown"), project: sessionProject,
            loggedCostUsd: null, uncachedInputTokens: uncached, cachedInputTokens: cached,
            cacheWriteTokens: writes, outputTokens: output,
          });
        }
        continue;
      }

      if (input.agentId === "grok") {
        if (value.msg !== "shell.turn.inference_done") continue;
        const usage = object(value.ctx);
        const usageDay = day(value.ts);
        if (!usage || usage.prompt_tokens === undefined || !usageDay) continue;
        const prompt = count(usage.prompt_tokens);
        const cached = Math.min(prompt, count(usage.cached_prompt_tokens));
        if (typeof value.cwd === "string") sessionProject = projectName(value.cwd);
        add(rows, {
          day: usageDay, modelProviderId: "xai", model: text(usage.model, "grok-build-0.1"), project: sessionProject, loggedCostUsd: null,
          uncachedInputTokens: prompt - cached, cachedInputTokens: cached, cacheWriteTokens: 0,
          outputTokens: count(usage.completion_tokens) + count(usage.reasoning_tokens),
        });
        continue;
      }

      if (input.agentId === "fx") {
        if (value.kind !== "generation") continue;
        const fact = object(value.fact);
        const usageDay = day(fact?.created_at_ms);
        if (!fact || !usageDay) continue;
        const model = text(fact.model, "unknown");
        const separator = model.indexOf("/");
        const inputTokens = count(fact.input_tokens);
        const cached = Math.min(inputTokens, count(fact.cache_read_tokens));
        const cacheWrite = Math.min(inputTokens - cached, count(fact.cache_write_tokens));
        add(rows, {
          day: usageDay,
          modelProviderId: separator > 0 ? model.slice(0, separator) : "unknown",
          model,
          project: projectName(fact.cwd ?? fact.workspace ?? value.cwd),
          loggedCostUsd: finite(fact.total_cost),
          uncachedInputTokens: inputTokens - cached - cacheWrite,
          cachedInputTokens: cached,
          cacheWriteTokens: cacheWrite,
          outputTokens: count(fact.output_tokens),
        });
        continue;
      }

      if (input.agentId === "antigravity") {
        // Written by bb-plugin-antigravity-acp's provider bridge, one line
        // per turn it forwards to the local `agy` CLI (agy has no session
        // log of its own in this shape — the bridge is the source of truth).
        if (value.kind !== "generation") continue;
        const fact = object(value.fact);
        const usageDay = day(fact?.created_at_ms);
        if (!fact || !usageDay) continue;
        const inputTokens = count(fact.input_tokens);
        const cached = Math.min(inputTokens, count(fact.cache_read_tokens));
        add(rows, {
          day: usageDay,
          modelProviderId: text(fact.provider, "google"),
          model: text(fact.model, "unknown"),
          project: projectName(fact.cwd ?? fact.workspace ?? value.cwd),
          loggedCostUsd: finite(fact.total_cost),
          uncachedInputTokens: inputTokens - cached,
          cachedInputTokens: cached,
          cacheWriteTokens: 0,
          outputTokens: count(fact.output_tokens),
        });
        continue;
      }

      if (input.agentId === "thaura") {
        // Written by the Thaura integration, one line per API call it makes
        // to thaura.ai (OpenAI-compatible usage shape).
        if (value.kind !== "generation") continue;
        const fact = object(value.fact);
        const usageDay = day(fact?.created_at_ms);
        if (!fact || !usageDay) continue;
        const model = text(fact.model, "thaura");
        const inputTokens = count(fact.input_tokens);
        const cached = Math.min(inputTokens, count(fact.cache_read_tokens));
        add(rows, {
          day: usageDay,
          modelProviderId: "thaura",
          model,
          project: projectName(fact.cwd ?? value.cwd),
          loggedCostUsd: finite(fact.total_cost),
          uncachedInputTokens: inputTokens - cached,
          cachedInputTokens: cached,
          cacheWriteTokens: 0,
          outputTokens: count(fact.output_tokens),
        });
        continue;
      }

      if (input.agentId === "pi" || input.agentId === "prime") {
        const directory = value.cwd ?? value.directory ?? object(value.session)?.cwd;
        if (typeof directory === "string") sessionProject = projectName(directory);
        if (value.type !== "message") continue;
        const message = object(value.message);
        const usage = object(message?.usage);
        const usageDay = day(value.timestamp ?? message?.timestamp);
        if (!message || message.role !== "assistant" || !usage || !usageDay) continue;
        const loggedCostUsd = finite(object(usage.cost)?.total);
        const hasTokens = count(usage.input) + count(usage.cacheRead) + count(usage.cacheWrite) + count(usage.output) > 0;
        if (!hasTokens && !(loggedCostUsd !== null && loggedCostUsd > 0)) continue;
        add(rows, {
          day: usageDay,
          modelProviderId: text(message.provider, "unknown"),
          model: text(message.responseModel, text(message.model, "unknown")),
          project: sessionProject,
          loggedCostUsd,
          uncachedInputTokens: count(usage.input), cachedInputTokens: count(usage.cacheRead),
          cacheWriteTokens: count(usage.cacheWrite), outputTokens: count(usage.output),
        });
      }

      if (input.agentId === "dsh") {
        if (value.type === "session") {
          dshVersion = value.version;
          dshSeeded = value.isSeeded === true;
          if (typeof value.cwd === "string") sessionProject = projectName(value.cwd);
          continue;
        }
        if (value.type === "session/end-seed") {
          // Only a tagged marker is a fork boundary; dsh also writes untagged
          // end-seed records at ordinary resume/restore boundaries.
          if (object(value.data)?.inherited === true && typeof value.seq === "number") {
            dshEndSeedSeq = Math.max(dshEndSeedSeq, value.seq);
          }
          continue;
        }
        const data = object(value.data);
        if (value.type === "llm/retry-started") {
          if (dshLastSettlement?.turn === data?.turn && dshLastSettlement?.step === data?.step) {
            dshLastSettlement = undefined;
          }
          continue;
        }
        if (value.type === "request/context" && data) {
          dshProvider = text(data.provider, dshProvider);
          dshModel = text(data.model, dshModel);
          continue;
        }
        if (value.type !== "assistant/message" && value.type !== "assistant/attempt") continue;
        const usage = object(data?.usage) ?? lastStreamUsage(data?.stream);
        if (usage) dshSamples++;
        const usageDay = day(value.time);
        if (!usage || !usageDay) continue;
        const inputTokens = count(usage.inputTokens);
        const cached = count(usage.cacheReadTokens);
        const writes = count(usage.cacheWriteTokens);
        const output = count(usage.outputTokens);
        const source = object(object(data?.message)?.source);
        const replay = object(object(source?.replayState)?.response);
        const settlement = {
          seq: count(value.seq),
          turn: count(data?.turn),
          step: count(data?.step),
          row: {
            day: usageDay,
            modelProviderId: text(source?.provider ?? replay?.provider, dshProvider),
            model: text(replay?.responseModel ?? source?.model ?? replay?.model, dshModel),
            project: sessionProject,
            loggedCostUsd: null,
            uncachedInputTokens: inputTokens, cachedInputTokens: cached,
            cacheWriteTokens: writes, outputTokens: output,
          },
        };
        if (dshLastSettlement?.turn === settlement.turn && dshLastSettlement.step === settlement.step) {
          Object.assign(dshLastSettlement, settlement);
        } else {
          dshSettlements.push(settlement);
          dshLastSettlement = settlement;
        }
        continue;
      }
    }
    if (input.agentId === "dsh") {
      if (path.basename(filePath) === v4Name && dshVersion !== 4) throw new Error("Missing DSH v4 session header.");
      entry.dshSamples = dshSamples;
    }
    // Without the cut, recovered fork history cannot be attributed safely.
    // Throw so the caller preserves any prior valid cache instead.
    if (dshSeeded && dshEndSeedSeq < 0) throw new Error("A seeded usage log is missing its inherited boundary.");
    for (const settlement of dshSettlements) {
      if (dshSeeded && settlement.seq <= dshEndSeedSeq) continue;
      const row = settlement.row;
      // A zero final sample still replaces earlier usage, but creates no row.
      if (row.uncachedInputTokens + row.cachedInputTokens + row.cacheWriteTokens + row.outputTokens > 0) add(rows, row);
    }
    if (input.agentId === "codex") {
      return [...rows.values()].map((row) => {
        const eventIdentity = crypto.createHash("sha256").update(JSON.stringify([
          "codex", codexSessionId, row.day, row.modelProviderId, row.model, row.project,
        ])).digest("hex");
        return {
          ...row,
          eventIdentity,
          eventKey: crypto.createHash("sha256").update(JSON.stringify([eventIdentity, row.account ?? null])).digest("hex"),
        };
      });
    }
    return input.agentId === "claude" || input.agentId === "copilot"
      ? [...events.values(), ...rows.values()]
      : [...rows.values()];
  }

  const roots = new Set(input.agentId === "pi" ? input.roots.map(root => path.normalize(root)) : input.roots);
  const piBridgeDirs = new Set<string>();
  if (input.agentId === "pi") {
    const legacy = [...roots].find(root =>
      path.basename(root) === "pi-bridge-sessions" && path.basename(path.dirname(root)) === ".bb");
    if (legacy) {
      const active = process.env.BB_USAGE_PI_BRIDGE_DIR;
      if (active && path.isAbsolute(active)) piBridgeDirs.add(path.normalize(active));
      piBridgeDirs.add(path.join(path.dirname(legacy), "plugins", "provider-pi", "bridge-data", "sessions"));
      piBridgeDirs.add(legacy);
      for (const dir of piBridgeDirs) roots.add(dir);
    }
  }
  // One HOME can serve multiple enrolled daemons. Known file paths can
  // reuse v5 entries, but anonymous cache recovery needs the same scan roots.
  const piScope = input.agentId === "pi"
    ? crypto.createHash("sha256").update(JSON.stringify([...roots].sort())).digest("hex")
    : undefined;
  let recoverMissing = true;
  let cache: Cache = { version: cacheVersion, agentId: input.agentId, files: {} };
  try {
    const parsed = object(JSON.parse(await fs.promises.readFile(input.cachePath, "utf8")));
    const parsedFiles = object(parsed?.files);
    if (parsed?.version === cacheVersion && parsed.agentId === input.agentId && parsedFiles) {
      const files: Record<string, CacheEntry> = {};
      for (const [sourceId, entry] of Object.entries(parsedFiles)) {
        if (validCacheEntry(entry)) files[sourceId] = entry;
      }
      recoverMissing = piScope === undefined || parsed.piScope === piScope;
      cache = { version: cacheVersion, agentId: input.agentId, files };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") cacheProblem("The prior metadata cache could not be read.");
  }

  const discovered: string[] = [];
  for (const root of roots) await walk(root, discovered);
  const uniquePaths = [...new Set(discovered)].sort();
  if (input.agentId === "codex") {
    // The primary and existing Extra Codex homes remain one account with
    // their original, untagged database keys, even when sessions move.
    const canonical = async (home: string) => {
      try { return await fs.promises.realpath(home); }
      catch { return path.resolve(home); }
    };
    // Follow the previous scan's sorted paths when aliases share an inode.
    const primary = new Map<string, string>();
    for (const root of input.roots.map(root => path.normalize(root)).sort()) {
      const real = await canonical(path.dirname(root));
      if (!primary.has(real)) primary.set(real, path.dirname(root));
    }
    const overlaps = new Set<string>();
    const profiles = new Map<string, { account: string; explicit: boolean }>();
    for (const { home, account } of accountHomes) {
      if (!path.isAbsolute(home)) continue;
      const real = await canonical(home);
      if (!profiles.has(real)) profiles.set(real, { account, explicit: true });
    }
    for (const parent of accountRoots) {
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fs.promises.readdir(parent.root, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          discoveryFailed = true;
          failures.push("A usage directory could not be read.");
        }
        continue;
      }
      // JS path ordering matches the original directory scan, including
      // punctuation, mixed case and symlinks pointing to the same profile.
      const names = entries.filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => e.name + "/").sort();
      for (const name of names) {
        const folder = name.slice(0, -1);
        if (parent.prefix && (!folder.startsWith(parent.prefix) || folder === ".codex-profiles")) continue;
        const account = folder.slice(parent.prefix?.length ?? 0);
        if (!account.trim() || /[\\\x00-\x1f]/.test(account)) continue;
        const directory = path.join(parent.root, folder);
        const real = await canonical(directory);
        // Before profiles were configurable, an exact path in both lists
        // still received its conventional name. A different alias did not.
        if (primary.has(real)) {
          if (parent.prefix || primary.get(real) !== directory) continue;
          overlaps.add(real);
        }
        if (!profiles.has(real)) profiles.set(real, { account: Array.from(account).slice(0, 80).join(""), explicit: false });
        if (!parent.prefix && !legacyTags.has(real)) {
          // Older provider IDs used the first 80 UTF-16 code units.
          legacyTags.set(real, homeTagFor(parent.root + "/" + folder.slice(0, 80)));
        }
      }
    }
    for (const [home, { account, explicit }] of profiles) {
      if (primary.has(home) && !overlaps.has(home)) continue;
      const files: string[] = [];
      const scanHome = primary.get(home) ?? home;
      await walk(path.join(scanHome, "sessions"), files);
      await walk(path.join(scanHome, "archived_sessions"), files);
      if (!explicit && !files.length) continue;
      const tag = homeTagFor(home);
      observedHomes.set(tag, account);
      const legacyTag = legacyTags.get(home);
      if (legacyTag) legacyByTag.set(tag, legacyTag);
      for (const filePath of files.sort()) {
        accountByPath.set(filePath, account);
        homeByPath.set(filePath, home);
        if (!overlaps.has(home)) uniquePaths.push(filePath);
      }
    }
  }
  const nextFiles: Record<string, CacheEntry> = {};
  const allRows = new Map<string, HostUsageAggregate>();
  const allEvents = new Map<string, CachedUsageRow>();
  const seenFiles = new Set<string>();
  let fileCount = 0;
  let changedFileCount = 0;
  let reusedFileCount = 0;

  // A v4 migration copies the v3 history. Keep the original v3 cache key
  // for the whole session, even when only v4 remains. Partial discovery
  // can then recover at most one snapshot in either migration direction.
  const dshPaths = new Set(input.agentId === "dsh" ? uniquePaths : []);

  async function readEntry(filePath: string, prior?: CacheEntry, prefix = "") {
    const stat = await fs.promises.stat(filePath);
    if (stat.mtimeMs < cutoffMs) return;
    const fileIdentity = `${stat.dev}:${stat.ino}`;
    if (seenFiles.has(fileIdentity)) return;
    seenFiles.add(fileIdentity);
    const signature = `${prefix}${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    if (prior?.signature === signature) return prior;
    const entry: CacheEntry = { signature, rows: [] };
    entry.rows = await parseFile(filePath, entry);
    return entry;
  }

  async function readDshSession(v3: string, v4: string, prior: CacheEntry | undefined) {
    const cachedV4 = prior?.signature.startsWith("v4:") ? prior : undefined;
    if (!dshPaths.has(v4)) {
      if (discoveryFailed && cachedV4) return cachedV4;
      return readEntry(v3, prior);
    }

    let current: CacheEntry | undefined;
    try {
      current = await readEntry(v4, prior, "v4:");
    } catch (error) {
      if (!canDecompressZstd || cachedV4 || !dshPaths.has(v3)) throw error;
      failures.push("A DSH v4 log could not be read. Using v3 history.");
      return readEntry(v3, prior);
    }
    if (current && current === cachedV4) return current;
    // A torn migration can decode successfully with only a prefix of
    // the history. Count usage samples before attempt replacement: a
    // legitimate final sample can reduce the token total. Re-read v3
    // once on upgrade if its old cache lacks the sample count.
    let baseline = prior;
    if (!cachedV4 && dshPaths.has(v3)) {
      try {
        // v3 may have grown since the last scan before migration.
        const cachedV3 = prior?.dshSamples === undefined ? undefined : prior;
        baseline = await readEntry(v3, cachedV3) ?? baseline;
      } catch (error) {
        if (!current) throw error;
        // An unreadable predecessor must not hide a usable successor.
      }
    }
    if (!current) return baseline;
    if (baseline && (current.dshSamples ?? 0) < (baseline.dshSamples ?? baseline.rows.length)) {
      failures.push("A DSH v4 log has incomplete usage. Keeping prior history.");
      return baseline;
    }
    return current;
  }

  // provider-pi copies a resumed thread into bridge-data under the same
  // filename. Select one snapshot across live files and cache recovery, in
  // either direction. Only direct children of bb's bridge directories pair.
  const piFiles = new Set(piBridgeDirs.size ? uniquePaths.filter(file => piBridgeDirs.has(path.dirname(file))) : []);
  const piNames = new Set([...piFiles].map(file => path.basename(file)));
  for (const name of piNames) {
    let selected: { id: string; entry: CacheEntry; reused: boolean } | undefined;
    for (const dir of piBridgeDirs) {
      const file = path.join(dir, name);
      const id = crypto.createHash("sha256").update(file).digest("hex");
      const prior = cache.files[id];
      // Never let the general recovery pass add another copy of this thread.
      delete cache.files[id];
      if (selected?.entry.rows.length) {
        // A configured alias can point at the skipped copy. Reserve its
        // inode so the ordinary scan cannot count the same file again.
        if (piFiles.has(file)) {
          const stat = await fs.promises.stat(file).catch(() => undefined);
          if (stat) seenFiles.add(`${stat.dev}:${stat.ino}`);
        }
        continue;
      }
      let entry: CacheEntry | undefined;
      if (piFiles.has(file)) {
        try {
          entry = await readEntry(file, prior);
        } catch {
          failures.push("A Pi bridge log could not be read.");
          entry = prior;
        }
      } else if (discoveryFailed) {
        entry = prior;
      }
      if (entry && (!selected || entry.rows.length)) selected = { id, entry, reused: entry === prior };
    }
    if (!selected) continue;
    nextFiles[selected.id] = selected.entry;
    fileCount++;
    if (selected.reused) reusedFileCount++;
    else changedFileCount++;
    for (const row of selected.entry.rows) add(allRows, row);
  }

  for (const filePath of uniquePaths) {
    if (piFiles.has(filePath)) continue;
    const sourcePath = input.agentId === "dsh" ? path.join(path.dirname(filePath), v3Name) : filePath;
    const v4Path = input.agentId === "dsh" ? path.join(path.dirname(filePath), v4Name) : undefined;
    if (v4Path && path.basename(filePath) === v3Name && dshPaths.has(v4Path)) continue;
    // Discard separate v4 keys from pre-release scans before cache recovery.
    if (v4Path && discoveryFailed) delete cache.files[crypto.createHash("sha256").update(v4Path).digest("hex")];
    const sourceId = crypto.createHash("sha256").update(sourcePath).digest("hex");
    const prior = cache.files[sourceId];
    // Attribution lives outside the file-derived signature, so rows reused
    // from cache take the current account mapping when a configured label
    // or convention path changes.
    const reattribute = (rows: CachedUsageRow[]): CachedUsageRow[] => {
      const account = accountByPath.get(filePath);
      const home = homeByPath.get(filePath);
      return input.agentId !== "codex" ? rows : rows.map((row) => {
        const homeTag = home === undefined ? undefined : homeTagFor(home);
        const attributed = { ...row, account: account || undefined, homeTag };
        if (row.eventIdentity) {
          attributed.eventKey = crypto.createHash("sha256")
            .update(JSON.stringify([row.eventIdentity, attributed.account ?? null])).digest("hex");
        }
        return attributed;
      });
    };
    try {
      const entry = v4Path ? await readDshSession(sourcePath, v4Path, prior) : await readEntry(filePath, prior);
      if (!entry) continue;
      fileCount += 1;
      if (entry === prior) reusedFileCount += 1;
      else changedFileCount += 1;
      const rows = entry === prior ? reattribute(entry.rows) : entry.rows;
      nextFiles[sourceId] = { ...entry, rows };
      for (const row of rows) row.eventKey ? mergeEvent(allEvents, row) : add(allRows, row);
    } catch {
      fileCount += 1;
      // Absolute host paths and raw errors must not cross the host boundary;
      // this string is persisted in sync state and shown in the dashboard.
      failures.push(!canDecompressZstd && filePath.endsWith(".zstd")
        ? "A Zstandard usage log needs Node.js 22.15+ on this host."
        : "A usage log could not be read.");
      if (prior && Array.isArray(prior.rows) && prior.rows.every(validRow)) {
        const rows = reattribute(prior.rows);
        nextFiles[sourceId] = { ...prior, rows };
        for (const row of rows) row.eventKey ? mergeEvent(allEvents, row) : add(allRows, row);
      }
    }
  }

  if (discoveryFailed && recoverMissing) {
    for (const [sourceId, prior] of Object.entries(cache.files)) {
      if (nextFiles[sourceId] || !Array.isArray(prior.rows) || !prior.rows.every(validRow)) continue;
      nextFiles[sourceId] = prior;
      // Keep metadata for a retry. A stale label can resurrect a renamed
      // account. Primary Codex files have no account to reassign.
      if (input.agentId === "codex" && prior.rows.some(row => row.homeTag)) continue;
      for (const row of prior.rows) row.eventKey ? mergeEvent(allEvents, row) : add(allRows, row);
    }
  }

  try {
    await fs.promises.mkdir(path.dirname(input.cachePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${input.cachePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(temporaryPath, JSON.stringify({
      version: cacheVersion,
      agentId: input.agentId,
      piScope,
      files: nextFiles,
    }), { encoding: "utf8", mode: 0o600 });
    await fs.promises.rename(temporaryPath, input.cachePath);
  } catch {
    cacheProblem("The metadata-only usage cache could not be updated.");
  }

  for (const row of allEvents.values()) add(allRows, row);
  const rows = [...allRows.values()].sort((a, b) => a.day.localeCompare(b.day)
    || a.modelProviderId.localeCompare(b.modelProviderId) || a.model.localeCompare(b.model)
    || a.project.localeCompare(b.project));
  const result: HostJsonScanResult = {
    agentId: input.agentId,
    fileCount,
    changedFileCount,
    reusedFileCount,
    failureCount: failures.length,
    cacheWarning,
    error: failures[0]?.replace(/[\r\n]+/g, " ").slice(0, 200) ?? null,
    rows,
    homes: input.agentId === "codex"
      ? [...observedHomes].map(([homeTag, account]) => ({ homeTag, account, legacyTag: legacyByTag.get(homeTag) }))
      : undefined,
  };
  const encoded = zlib.gzipSync(JSON.stringify(result)).toString("base64");
  process.stdout.write(`${scanBegin}\n${encoded}\n${scanEnd}\n`);
}

export function hostJsonCollectorScript(input: HostJsonScanInput) {
  const encodedInput = Buffer.from(JSON.stringify(input)).toString("base64");
  const dependencies = "{buffer:require('node:buffer').Buffer,fs:require('node:fs'),path:require('node:path'),crypto:require('node:crypto'),readline:require('node:readline'),zlib:require('node:zlib')}";
  return `(${hostJsonCollectorSource})(${JSON.stringify(encodedInput)},${dependencies}).catch((error)=>{process.stderr.write('__BB_USAGE_ERROR__:'+String(error?.message??error).replace(/[\\r\\n]+/g,' ').slice(0,300)+'\\n');process.exitCode=1;});`;
}

export function compressedHostJsonCollectorScript(input: HostJsonScanInput) {
  const encodedScript = gzipSync(hostJsonCollectorScript(input)).toString("base64");
  return `eval(require('node:zlib').gunzipSync(Buffer.from(${JSON.stringify(encodedScript)},'base64')).toString('utf8'))`;
}

export function extractHostJsonScan(output: string): HostJsonScanResult {
  const normalized = output.replace(/\r/g, "");
  const start = normalized.lastIndexOf(`${SCAN_BEGIN}\n`);
  const end = normalized.lastIndexOf(`\n${SCAN_END}`);
  if (start < 0 || end < 0 || end <= start) throw new Error("Host usage scan returned incomplete output.");
  const encoded = normalized.slice(start + SCAN_BEGIN.length + 1, end).trim();
  let value: unknown;
  try {
    value = JSON.parse(gunzipSync(Buffer.from(encoded, "base64")).toString("utf8"));
  } catch {
    throw new Error("Host usage scan returned malformed output.");
  }
  const parsed = scanResultSchema.safeParse(value);
  if (!parsed.success) throw new Error("Host usage scan returned an unexpected result shape.");
  return parsed.data;
}
