import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  compressedHostJsonCollectorScript,
  extractHostJsonScan,
  type HostJsonAgentId,
  type HostJsonScanInput,
} from "./host-json-collector";

function localDay(timestamp: string): string {
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "bb-usage-host-scan-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function scan(agentId: HostJsonAgentId, root: string | string[], cachePath: string, extra?: Partial<HostJsonScanInput>) {
  const script = compressedHostJsonCollectorScript({
    agentId,
    roots: Array.isArray(root) ? root : [root],
    cachePath,
    sinceDay: "2026-08-01",
    ...extra,
  });
  const { stdout } = await execFileAsync(process.execPath, ["-e", script], { maxBuffer: 2 * 1024 * 1024 });
  return extractHostJsonScan(stdout.replace(/\n/g, "\r\n"));
}

function codexRollout(id: string, inputTokens: number, timestamp = "2026-08-09T12:00:01Z") {
  return [
    { type: "session_meta", payload: { id, cwd: "/work/project", prompt: "private prompt" } },
    { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
    { timestamp, type: "event_msg", payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 5 },
    } } },
  ].map((value) => JSON.stringify(value)).join("\n");
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("host JSON usage collector", () => {
  it.each([
    ["codex", "rollout-cached.jsonl", 9], ["claude", "session.jsonl", 5],
    ["dsh", "session.v3.jsonl.zstd", 6], ["fx", "usage.jsonl", 5],
    ["grok", "unified.jsonl", 5], ["pi", "session.jsonl", 5],
    ["prime", "session.jsonl", 5], ["antigravity", "usage.jsonl", 5],
    ["thaura", "usage.jsonl", 5],
  ] as const)("preserves the existing %s cache when Copilot collection is added", async (agentId, fileName, version) => {
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const cachePath = join(directory, "cache.json");
    await mkdir(root);
    const filePath = join(root, fileName);
    // A matching, valid metadata cache must be sufficient; reparsing this
    // placeholder would drop the cached row (or fail for compressed DSH).
    await writeFile(filePath, "{}\n");
    const info = await stat(filePath);
    const rows = [{ day: "2026-08-09", modelProviderId: "test", model: "cached-model", project: "project",
      loggedCostUsd: null, uncachedInputTokens: 35, cachedInputTokens: 60, cacheWriteTokens: 5, outputTokens: 20 }];
    await writeFile(cachePath, JSON.stringify({ version, agentId, files: {
      [createHash("sha256").update(filePath).digest("hex")]: {
        signature: `${info.size}:${Math.trunc(info.mtimeMs)}`, rows,
      },
    } }));
    const result = await scan(agentId, root, cachePath);
    expect(result).toMatchObject({ changedFileCount: 0, reusedFileCount: 1, failureCount: 0, rows });
    expect(JSON.parse(await readFile(cachePath, "utf8")).version).toBe(version);
  });

  it("streams Codex logs and reuses metadata-only per-file aggregates", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const cachePath = join(directory, "cache", "codex.json");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "rollout-test.jsonl"), [
      { timestamp: "2026-08-09T12:00:00Z", type: "session_meta", payload: { id: "session-1", prompt: "must not be cached" } },
      { timestamp: "2026-08-09T12:00:00Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      { timestamp: "2026-08-09T12:00:01Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 5, output_tokens: 20 } } } },
    ].map((value) => JSON.stringify(value)).join("\n"));

    const first = await scan("codex", root, cachePath);
    expect(first).toMatchObject({ fileCount: 1, changedFileCount: 1, reusedFileCount: 0, failureCount: 0 });
    expect(first.rows).toEqual([expect.objectContaining({
      day: localDay("2026-08-09T12:00:00Z"),
      modelProviderId: "openai",
      model: "gpt-5.6-sol",
      uncachedInputTokens: 40,
      cachedInputTokens: 60,
      cacheWriteTokens: 5,
      outputTokens: 20,
    })]);

    const cache = await readFile(cachePath, "utf8");
    expect(cache).not.toContain("must not be cached");
    expect(cache).not.toContain(root);

    const second = await scan("codex", root, cachePath);
    expect(second).toMatchObject({ fileCount: 1, changedFileCount: 0, reusedFileCount: 1, failureCount: 0 });
    expect(second.rows).toEqual(first.rows);

    await rm(root, { recursive: true, force: true });
    await writeFile(root, "not a directory");
    const partial = await scan("codex", root, cachePath);
    expect(partial).toMatchObject({ fileCount: 0, failureCount: 1 });
    expect(partial.rows).toEqual(first.rows);
  });

  it("collects archived-only Codex homes and profiles while preserving account attribution", async () => {
    const directory = await temporaryDirectory();
    const home = join(directory, ".codex");
    const roots = [join(home, "sessions"), join(home, "archived_sessions")];
    const accountRoot = join(directory, ".codex-profiles");
    const cachePath = join(directory, "cache.json");
    for (const [root, tokens] of [
      [roots[1]!, 100],
      [join(accountRoot, "work", "archived_sessions", "nested"), 200],
      [join(accountRoot, "personal", "archived_sessions"), 300],
    ] as const) {
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "rollout-session.jsonl"), codexRollout("same-id-in-separate-accounts", tokens));
      await writeFile(join(root, "unrelated.jsonl"), codexRollout("ignored", 999));
    }
    const first = await scan("codex", roots, cachePath, { accountRoots: [{ root: accountRoot }] });
    expect(first).toMatchObject({ fileCount: 3, changedFileCount: 3, failureCount: 0 });
    expect(first.rows).toHaveLength(3);
    expect(first.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ uncachedInputTokens: 100 }),
      expect.objectContaining({ account: "work", uncachedInputTokens: 200 }),
      expect.objectContaining({ account: "personal", uncachedInputTokens: 300 }),
    ]));
    expect(first.rows.find((row) => row.uncachedInputTokens === 100)?.account).toBeUndefined();
    const second = await scan("codex", roots, cachePath, { accountRoots: [{ root: accountRoot }] });
    expect(second).toMatchObject({ changedFileCount: 0, reusedFileCount: 3, failureCount: 0 });
    expect(second.rows).toEqual(first.rows);
    const cache = await readFile(cachePath, "utf8");
    expect(cache).not.toContain("same-id-in-separate-accounts");
    expect(cache).not.toContain("private prompt");
    expect(cache).not.toContain(directory);
  });

  it.each([undefined, "work"])("preserves Codex usage through archive and restore moves (profile: %s)", async (account) => {
    const directory = await temporaryDirectory();
    const accountRoot = join(directory, ".codex-profiles");
    const defaultHome = join(directory, ".codex");
    const home = account ? join(accountRoot, account) : defaultHome;
    const roots = [join(defaultHome, "sessions"), join(defaultHome, "archived_sessions")];
    const cachePath = join(directory, "cache.json");
    const active = join(home, "sessions", "rollout-session.jsonl");
    const archived = join(home, "archived_sessions", "rollout-session.jsonl");
    await mkdir(join(home, "sessions"), { recursive: true });
    await mkdir(join(home, "archived_sessions"), { recursive: true });
    await writeFile(active, codexRollout("move-session", 100));
    const first = await scan("codex", roots, cachePath, { accountRoots: [{ root: accountRoot }] });
    await rename(active, archived);
    const moved = await scan("codex", roots, cachePath, { accountRoots: [{ root: accountRoot }] });
    expect(moved).toMatchObject({ fileCount: 1, changedFileCount: 1, failureCount: 0 });
    expect(moved.rows).toEqual(first.rows);
    expect(Object.keys(JSON.parse(await readFile(cachePath, "utf8")).files)).toHaveLength(1);
    expect((await scan("codex", roots, cachePath, { accountRoots: [{ root: accountRoot }] })).reusedFileCount).toBe(1);
    await rename(archived, active);
    expect((await scan("codex", roots, cachePath, { accountRoots: [{ root: accountRoot }] })).rows).toEqual(first.rows);
    await appendFile(active, "\n" + JSON.stringify({
      timestamp: "2026-08-09T12:00:02Z", type: "event_msg", payload: { type: "token_count", info: {
        last_token_usage: { input_tokens: 50, output_tokens: 2 },
      } },
    }));
    const continued = await scan("codex", roots, cachePath, { accountRoots: [{ root: accountRoot }] });
    expect(continued.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 150, outputTokens: 7 })]);
    expect(continued.rows[0]?.account).toBe(account);
  });

  it("counts overlapping Codex rollout copies once without combining distinct sessions", async () => {
    const directory = await temporaryDirectory();
    const roots = [join(directory, "sessions"), join(directory, "archived_sessions")];
    const cachePath = join(directory, "cache.json");
    for (const root of roots) await mkdir(root, { recursive: true });
    const active = join(roots[0]!, "rollout-live.jsonl");
    await writeFile(active, codexRollout("shared-session", 100));
    await writeFile(join(roots[1]!, "rollout-renamed-copy.jsonl"), codexRollout("shared-session", 50));
    await writeFile(join(roots[1]!, "rollout-live.jsonl"), codexRollout("distinct-session", 200));
    const first = await scan("codex", roots, cachePath);
    expect(first.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 300, outputTokens: 10 })]);
    const cache = JSON.parse(await readFile(cachePath, "utf8"));
    expect((Object.values(cache.files) as Array<{ rows: Array<{ uncachedInputTokens: number }> }>).map((entry) => entry.rows[0]!.uncachedInputTokens).sort((a, b) => a - b))
      .toEqual([50, 100, 200]);
    const second = await scan("codex", roots, cachePath);
    expect(second.reusedFileCount).toBe(3);
    expect(second.rows).toEqual(first.rows);
    await appendFile(active, "\n" + codexRollout("shared-session", 75, "2026-08-10T12:00:00Z"));
    const extended = await scan("codex", roots, cachePath);
    expect(extended.rows.map((row) => row.uncachedInputTokens)).toEqual([300, 75]);
    expect((await scan("codex", roots, cachePath)).rows).toEqual(extended.rows);
  });

  describe("Codex calls with running totals", () => {
    // Counters for one call plus the rollout's running totals after it.
    type Call = { input: number; output: number; totalInput: number; total: number; at?: string };
    const meta = (id: string, at: string, forkedFrom?: string) => ({
      timestamp: at, type: "session_meta", payload: { id, cwd: "/work/project", forked_from_id: forkedFrom },
    });
    const call = ({ input, output, totalInput, total, at = "2026-08-09T12:00:01Z" }: Call) => ({
      timestamp: at, type: "event_msg", payload: { type: "token_count", info: {
        last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 },
        total_token_usage: { input_tokens: totalInput, total_tokens: total },
      } },
    });
    const rollout = (...lines: object[]) => [{ type: "turn_context", payload: { model: "gpt-5.6-sol" } }, ...lines]
      .map((value) => JSON.stringify(value)).join("\n");
    const first: Call = { input: 100, output: 10, totalInput: 100, total: 110, at: "2026-08-09T12:00:01Z" };
    const second: Call = { input: 200, output: 20, totalInput: 300, total: 330, at: "2026-08-09T12:05:00Z" };
    const forkAt = "2026-08-12T09:00:00.000Z";
    // Older forks replay ancestor metadata and history in one burst at fork time.
    const copied = (call: Call, ms: number) => ({ ...call, at: `2026-08-12T09:00:00.${String(ms).padStart(3, "0")}Z` });

    async function scanSessions(files: Record<string, string>) {
      const directory = await temporaryDirectory();
      const root = join(directory, "sessions");
      await mkdir(root, { recursive: true });
      for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
      return scan("codex", root, join(directory, "cache.json"));
    }

    it("counts a repeated token_count record in the same rollout once", async () => {
      const result = await scanSessions({ "rollout-a.jsonl": rollout(meta("a", first.at!), call(first),
        call({ ...first, at: "2026-08-09T12:00:21Z" }), call(second)) });
      expect(result.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 300, outputTokens: 30 })]);
    });

    it("skips history an older fork copied from its ancestors", async () => {
      const third: Call = { input: 400, output: 40, totalInput: 700, total: 770, at: "2026-08-12T09:00:30Z" };
      const result = await scanSessions({
        "rollout-parent.jsonl": rollout(meta("parent", first.at!), call(first), call(second)),
        "rollout-child.jsonl": rollout(meta("child", forkAt, "parent"), meta("parent", forkAt),
          call(copied(first, 1)), call(copied(second, 2)), call(third)),
      });
      expect(result.rows).toEqual([
        expect.objectContaining({ day: localDay(first.at!), uncachedInputTokens: 300, outputTokens: 30 }),
        expect.objectContaining({ day: localDay(forkAt), uncachedInputTokens: 400, outputTokens: 40 }),
      ]);
    });

    it("skips copied history from nested forks", async () => {
      const own: Call = { input: 50, output: 5, totalInput: 350, total: 385, at: "2026-08-12T09:00:30Z" };
      const result = await scanSessions({
        "rollout-root.jsonl": rollout(meta("root", first.at!), call(first), call(second)),
        "rollout-grandchild.jsonl": rollout(meta("grandchild", forkAt, "child"), meta("child", forkAt, "root"),
          meta("root", forkAt), call(copied(first, 1)), call(copied(second, 2)), call(own)),
      });
      expect(result.rows).toEqual([
        expect.objectContaining({ uncachedInputTokens: 300, outputTokens: 30 }),
        expect.objectContaining({ uncachedInputTokens: 50, outputTokens: 5 }),
      ]);
    });

    it("counts identical calls made independently after a fork", async () => {
      // Parent and fork continue from the same running totals, so their next
      // calls can share every counter while being separate requests.
      const after: Call = { input: 200, output: 20, totalInput: 300, total: 330, at: "2026-08-12T09:00:30Z" };
      const result = await scanSessions({
        "rollout-parent.jsonl": rollout(meta("parent", first.at!), call(first), call(after)),
        "rollout-new-fork.jsonl": rollout(meta("new-fork", forkAt, "parent"), call(after)),
        "rollout-old-fork.jsonl": rollout(meta("old-fork", forkAt, "parent"), meta("parent", forkAt),
          call(copied(first, 1)), call(after)),
      });
      expect(result.rows.reduce((sum, row) => sum + row.uncachedInputTokens, 0)).toBe(700);
    });

    it("counts a call that repeats an earlier one after the running totals reset", async () => {
      // A full context window overwrites the totals, so later calls can carry
      // counters seen before the reset.
      const reset = { input: 0, output: 0, totalInput: 50, total: 60 };
      const result = await scanSessions({ "rollout-a.jsonl": rollout(meta("a", first.at!),
        call({ ...first, input: 100, totalInput: 150, total: 160 }), call(reset),
        call({ ...first, input: 100, totalInput: 150, total: 160, at: "2026-08-09T12:10:00Z" })) });
      expect(result.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 200, outputTokens: 20 })]);
    });

    it("counts an older fork's own calls however busy its start was", async () => {
      const own: Call = { input: 200, output: 20, totalInput: 300, total: 330, at: "2026-08-12T09:00:06.100Z" };
      const live = Array.from({ length: 12 }, (_, index) => (index + 1) * 500).map((ms) => ({
        timestamp: new Date(Date.parse(forkAt) + ms).toISOString(), type: "event_msg", payload: { type: "agent_reasoning" },
      }));
      const result = await scanSessions({ "rollout-fork.jsonl": rollout(meta("fork", forkAt, "parent"), meta("parent", forkAt),
        call(copied(first, 100)), ...live, call(own)) });
      expect(result.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 200, outputTokens: 20 })]);
    });

    it.each([[-3_600_000, 200], [1_999, 0], [2_000, 200]])("treats a call %i ms after an older fork's start as copied only inside the window", async (offset, expected) => {
      const own: Call = { ...second, at: new Date(Date.parse(forkAt) + offset).toISOString() };
      const result = await scanSessions({ "rollout-fork.jsonl": rollout(meta("fork", forkAt, "parent"), meta("parent", forkAt), call(own)) });
      expect(result.rows.reduce((sum, row) => sum + row.uncachedInputTokens, 0)).toBe(expected);
    });

    it("skips a repeat of the last copied call after an older fork's window", async () => {
      const result = await scanSessions({ "rollout-fork.jsonl": rollout(meta("fork", forkAt, "parent"), meta("parent", forkAt),
        call(copied(first, 1)), call({ ...first, at: "2026-08-12T09:00:05Z" })) });
      expect(result.rows).toEqual([]);
    });

    it("skips copied history stamped with numeric timestamps", async () => {
      const at = Date.parse(forkAt);
      const result = await scanSessions({ "rollout-fork.jsonl": rollout({ ...meta("fork", forkAt, "parent"), timestamp: at },
        { ...meta("parent", forkAt), timestamp: at }, { ...call(first), timestamp: at + 1 }) });
      expect(result.rows).toEqual([]);
    });

    it("counts an older fork in full when its start time is unknown", async () => {
      const { timestamp: _, ...undated } = meta("fork", forkAt, "parent");
      const result = await scanSessions({ "rollout-fork.jsonl": rollout(undated, meta("parent", forkAt),
        call(copied(first, 1)), call({ ...second, at: "2026-08-12T09:00:30Z" })) });
      expect(result.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 300, outputTokens: 30 })]);
    });

    it("does not treat a resumed session's repeated metadata as a fork", async () => {
      const result = await scanSessions({ "rollout-a.jsonl": rollout(meta("a", first.at!), call(first),
        meta("a", "2026-08-09T12:05:00Z"), { ...call(second), timestamp: "2026-08-09T12:05:00.001Z" }) });
      expect(result.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 300, outputTokens: 30 })]);
    });

    it("keeps identical calls from unrelated sessions", async () => {
      const result = await scanSessions({
        "rollout-a.jsonl": rollout(meta("a", first.at!), call(first)),
        "rollout-b.jsonl": rollout(meta("b", first.at!), call(first)),
      });
      expect(result.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 200, outputTokens: 20 })]);
    });
  });

  it("deduplicates Codex archive copies by rollout filename when session metadata is absent", async () => {
    const directory = await temporaryDirectory();
    const roots = [join(directory, "sessions"), join(directory, "archived_sessions")];
    for (const root of roots) await mkdir(root, { recursive: true });
    const active = join(roots[0]!, "rollout-legacy.jsonl");
    await writeFile(active, codexRollout("legacy", 100).split("\n").slice(1).join("\n"));
    await copyFile(active, join(roots[1]!, "rollout-legacy.jsonl"));
    const result = await scan("codex", roots, join(directory, "cache.json"));
    expect(result.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 100, outputTokens: 5 })]);
  });

  it("does not double-count moved Codex usage when a failed root retains the old cache entry", async () => {
    const directory = await temporaryDirectory();
    const roots = [join(directory, "sessions"), join(directory, "archived_sessions")];
    for (const root of roots) await mkdir(root, { recursive: true });
    const cachePath = join(directory, "cache.json");
    const active = join(roots[0]!, "rollout-session.jsonl");
    await writeFile(active, codexRollout("moved", 100));
    const first = await scan("codex", roots, cachePath);
    await rename(active, join(roots[1]!, "rollout-session.jsonl"));
    await rm(roots[0]!, { recursive: true });
    await writeFile(roots[0]!, "not a directory");
    const partial = await scan("codex", roots, cachePath);
    expect(partial.failureCount).toBe(1);
    expect(partial.rows).toEqual(first.rows);
    await rm(roots[0]!);
    const recovered = await scan("codex", roots, cachePath);
    expect(recovered.failureCount).toBe(0);
    expect(recovered.rows).toEqual(first.rows);
    expect(Object.keys(JSON.parse(await readFile(cachePath, "utf8")).files)).toHaveLength(1);
  });

  it("reparses the old Codex cache before merging newly discovered archive copies", async () => {
    const directory = await temporaryDirectory();
    const roots = [join(directory, "sessions"), join(directory, "archived_sessions")];
    for (const root of roots) await mkdir(root, { recursive: true });
    const cachePath = join(directory, "cache.json");
    const active = join(roots[0]!, "rollout-session.jsonl");
    await writeFile(active, codexRollout("upgrade-session", 100));
    const first = await scan("codex", roots, cachePath);
    const cache = JSON.parse(await readFile(cachePath, "utf8"));
    cache.version = 5;
    for (const entry of Object.values(cache.files) as Array<{ rows: Array<{ eventKey?: string }> }>) {
      for (const row of entry.rows) delete row.eventKey;
    }
    await writeFile(cachePath, JSON.stringify(cache));
    await copyFile(active, join(roots[1]!, "rollout-session.jsonl"));
    const upgraded = await scan("codex", roots, cachePath);
    expect(upgraded).toMatchObject({ changedFileCount: 2, reusedFileCount: 0, failureCount: 0 });
    expect(upgraded.rows).toEqual(first.rows);
  });

  it("attributes sessions under the account root to each Codex profile", async () => {
    const directory = await temporaryDirectory();
    const home = join(directory, "home");
    const root = join(home, ".codex", "sessions");
    const accountRoot = join(home, ".codex-profiles");
    const cachePath = join(directory, "cache", "codex.json");
    const rollout = (id: string, inputTokens: number) => [
      { timestamp: "2026-08-09T12:00:00Z", type: "session_meta", payload: { id, cwd: `/work/${id}` } },
      { timestamp: "2026-08-09T12:00:00Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      { timestamp: "2026-08-09T12:00:01Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 5 } } } },
    ].map((value) => JSON.stringify(value)).join("\n");
    await mkdir(root, { recursive: true });
    await mkdir(join(accountRoot, "saiens", "sessions", "2026", "08", "09"), { recursive: true });
    await mkdir(join(accountRoot, "omnidrome", "sessions"), { recursive: true });
    await mkdir(join(accountRoot, "dormant"), { recursive: true });
    await writeFile(join(root, "rollout-main.jsonl"), rollout("main-session", 100));
    await writeFile(join(accountRoot, "saiens", "sessions", "2026", "08", "09", "rollout-extra.jsonl"), rollout("saiens-session", 40));
    await writeFile(join(accountRoot, "omnidrome", "sessions", "rollout-extra.jsonl"), rollout("omnidrome-session", 60));
    await writeFile(join(accountRoot, "saiens", "auth.json"), "{}");

    const first = await scan("codex", root, cachePath, { accountRoots: [{ root: accountRoot }] });
    expect(first).toMatchObject({ fileCount: 3, changedFileCount: 3, reusedFileCount: 0, failureCount: 0 });
    const day = localDay("2026-08-09T12:00:00Z");
    expect(first.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ day, model: "gpt-5.6-sol", project: "main-session", uncachedInputTokens: 100 }),
      expect.objectContaining({ day, account: "saiens", project: "saiens-session", uncachedInputTokens: 40 }),
      expect.objectContaining({ day, account: "omnidrome", project: "omnidrome-session", uncachedInputTokens: 60 }),
    ]));
    expect(first.rows.find((row) => row.account === undefined)?.account).toBeUndefined();
    expect(JSON.stringify(first.rows)).not.toContain("dormant");

    const second = await scan("codex", root, cachePath, { accountRoots: [{ root: accountRoot }] });
    expect(second).toMatchObject({ fileCount: 3, changedFileCount: 0, reusedFileCount: 3, failureCount: 0 });
    expect(second.rows).toEqual(first.rows);
  });

  it("keeps primary roots together when sibling discovery is enabled and sessions move", async () => {
    const home = await temporaryDirectory();
    const roots = [join(home, ".codex", "sessions"), join(home, ".codex-work", "sessions")];
    for (const root of roots) await mkdir(root, { recursive: true });
    await mkdir(join(home, ".codex-secret-client"));
    await mkdir(join(home, ".codex-profiles"));
    const cache = join(home, "cache.json");
    const options = { accountRoots: [{ root: home, prefix: ".codex-" }] };
    const a = join(roots[0]!, "rollout-a.jsonl");
    const b = join(roots[1]!, "rollout-b.jsonl");
    await writeFile(a, codexRollout("same-id", 100));
    const first = await scan("codex", roots, cache, options);
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0]?.homeTag).toBeUndefined();
    expect(first.homes).toEqual([]);
    await copyFile(a, b);
    expect((await scan("codex", roots, cache, options)).rows).toEqual(first.rows);
    await rm(a);
    expect((await scan("codex", roots, cache, options)).rows).toEqual(first.rows);
  });

  it("keeps a conventional profile identity when a configured alias points to it", async () => {
    const home = await temporaryDirectory();
    const root = join(home, ".codex", "sessions");
    const accountRoot = join(home, ".codex-profiles");
    const profile = join(accountRoot, "old");
    const alias = join(home, "link");
    await mkdir(join(profile, "sessions"), { recursive: true });
    await writeFile(join(profile, "sessions", "rollout-x.jsonl"), codexRollout("same-id", 100));
    await symlink(profile, alias, "dir");
    const cache = join(home, "cache.json");
    const options = { accountRoots: [{ root: accountRoot }] };
    const first = await scan("codex", root, cache, options);
    const changed = await scan("codex", root, cache, {
      ...options, accountHomes: [{ account: "new", home: alias }],
    });
    expect(changed.fileCount).toBe(1);
    expect(changed.reusedFileCount).toBe(1);
    expect(changed.rows).toEqual([{ ...first.rows[0], account: "new" }]);
    expect(JSON.stringify(changed)).not.toContain(home);
  });

  it("does not emit stale account labels on discovery failure during a rename", async () => {
    const home = await temporaryDirectory();
    const root = join(home, ".codex", "sessions");
    const dir = join(home, "work");
    const sessions = join(dir, "sessions");
    const cache = join(home, "cache.json");
    const run = (account: string) => scan("codex", root, cache, { accountHomes: [{ account, home: dir }] });
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, "rollout-x.jsonl"), codexRollout("x", 300));
    expect((await run("old")).rows[0]?.account).toBe("old");
    await rename(sessions, join(dir, "saved"));
    await symlink(sessions, sessions);
    const partial = await run("new");
    expect(partial.failureCount).toBeGreaterThan(0);
    expect(partial.rows).toEqual([]);
    await rm(sessions);
    await rename(join(dir, "saved"), sessions);
    const recovered = await run("new");
    expect(recovered.rows).toMatchObject([{ account: "new", uncachedInputTokens: 300 }]);
  });

  it.each(["work", "./work", "///work", "work/../work"])("preserves the conventional profile name for an overlapping extra root %s", async spelling => {
    const home = await temporaryDirectory();
    const parent = join(home, ".codex-profiles");
    const root = join(parent, "work", "sessions");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "rollout-x.jsonl"), codexRollout("x", 100));
    // Mixed separators on Windows match the server's slash-joined paths.
    const result = await scan("codex", `${parent}/${spelling}/sessions`, join(home, "cache"), { accountRoots: [{ root: parent }] });
    expect(result.rows).toMatchObject([{ account: "work", uncachedInputTokens: 100 }]);
    expect(result.homes).toMatchObject([{ legacyTag: createHash("sha256").update(parent + "/work").digest("hex").slice(0, 12) }]);
  });

  it.each(["B", "x".repeat(81)])("matches the previous sorted and truncated profile identity for %s", async first => {
    const home = await temporaryDirectory();
    const parent = join(home, ".codex-profiles");
    const profile = join(home, "real");
    await mkdir(parent);
    await mkdir(join(profile, "sessions"), { recursive: true });
    await writeFile(join(profile, "sessions", "rollout-x.jsonl"), codexRollout("x", 100));
    await symlink(profile, join(parent, "z"), "dir");
    await symlink(profile, join(parent, first), "dir");
    const result = await scan("codex", join(home, ".codex", "sessions"), join(home, "cache"), { accountRoots: [{ root: parent }] });
    const legacyTag = createHash("sha256").update(parent + "/" + first.slice(0, 80)).digest("hex").slice(0, 12);
    expect(result.homes).toMatchObject([{ legacyTag, account: first.slice(0, 80) }]);
    expect(result.rows).toMatchObject([{ account: first.slice(0, 80), uncachedInputTokens: 100 }]);
  });

  it("collects readable Codex logs when the metadata cache is unavailable", async () => {
    const home = await temporaryDirectory();
    const root = join(home, "sessions");
    await mkdir(root);
    await writeFile(join(root, "rollout-x.jsonl"), codexRollout("x", 100));
    await writeFile(join(home, "cache"), "not a directory");
    const result = await scan("codex", root, join(home, "cache", "file"));
    expect(result.failureCount).toBe(0);
    expect(result.cacheWarning).toBeTruthy();
    expect(result.rows).toMatchObject([{ uncachedInputTokens: 100 }]);
  });

  it("attributes sibling .codex-* homes and configured homes to their accounts", async () => {
    const directory = await temporaryDirectory();
    const home = join(directory, "home");
    const root = join(home, ".codex", "sessions");
    const cachePath = join(directory, "cache", "codex.json");
    const rollout = (id: string, inputTokens: number) => [
      { timestamp: "2026-08-09T12:00:00Z", type: "session_meta", payload: { id, cwd: `/work/${id}` } },
      { timestamp: "2026-08-09T12:00:01Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 5 } } } },
    ].map((value) => JSON.stringify(value)).join("\n");
    await mkdir(root, { recursive: true });
    await mkdir(join(home, ".codex-work", "sessions"), { recursive: true });
    await mkdir(join(home, ".codex-profiles", "saiens", "sessions"), { recursive: true });
    await mkdir(join(home, "unrelated"), { recursive: true });
    await mkdir(join(directory, "elsewhere", "sessions"), { recursive: true });
    await writeFile(join(root, "rollout-main.jsonl"), rollout("main", 100));
    await writeFile(join(home, ".codex-work", "sessions", "rollout-work.jsonl"), rollout("work", 40));
    await writeFile(join(home, ".codex-profiles", "saiens", "sessions", "rollout-extra.jsonl"), rollout("saiens", 60));
    await writeFile(join(home, "unrelated", "rollout-stray.jsonl"), rollout("stray", 999));
    await writeFile(join(directory, "elsewhere", "sessions", "rollout-custom.jsonl"), rollout("custom", 80));

    const result = await scan("codex", root, cachePath, {
      accountRoots: [{ root: join(home, ".codex-profiles") }, { root: home, prefix: ".codex-" }],
      accountHomes: [{ account: "custom", home: join(directory, "elsewhere") }],
    });
    expect(result).toMatchObject({ fileCount: 4, failureCount: 0 });
    const day = localDay("2026-08-09T12:00:00Z");
    expect(result.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ day, project: "main", uncachedInputTokens: 100 }),
      expect.objectContaining({ day, account: "work", project: "work", uncachedInputTokens: 40 }),
      expect.objectContaining({ day, account: "saiens", project: "saiens", uncachedInputTokens: 60 }),
      expect.objectContaining({ day, account: "custom", project: "custom", uncachedInputTokens: 80 }),
    ]));
    expect(result.rows).toHaveLength(4);
    // `.codex-profiles` matched the `.codex-` prefix as a sibling but has no
    // sessions/ of its own, and `unrelated` never enters the scan.
    expect(JSON.stringify(result.rows)).not.toContain("profiles");
    expect(JSON.stringify(result.rows)).not.toContain("stray");
  });

  it.each(["sessions", "archived_sessions"])("does not double-count a linked Codex profile (%s)", async (sessionDirectory) => {
    const directory = await temporaryDirectory();
    const home = join(directory, "home");
    const root = join(home, ".codex", sessionDirectory);
    const accountRoot = join(home, ".codex-profiles");
    const cachePath = join(directory, "cache", "codex.json");
    await mkdir(root, { recursive: true });
    await mkdir(accountRoot, { recursive: true });
    await writeFile(join(root, "rollout-main.jsonl"), [
      JSON.stringify({ timestamp: "2026-08-09T12:00:00Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 5 } } } }),
    ].join("\n"));
    await symlink(join(home, ".codex"), join(accountRoot, "alias"), "dir");

    const result = await scan("codex", root, cachePath, { accountRoots: [{ root: accountRoot }] });
    expect(result).toMatchObject({ fileCount: 1, failureCount: 0 });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).not.toMatchObject({ account: "alias" });
    expect(result.rows[0]).toMatchObject({ uncachedInputTokens: 100 });
  });

  it("re-applies the current account label to rows reused from cache", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const cachePath = join(directory, "cache", "codex.json");
    const home = join(directory, "custom-home");
    await mkdir(join(home, "sessions"), { recursive: true });
    await writeFile(join(home, "sessions", "rollout-x.jsonl"), [
      JSON.stringify({ timestamp: "2026-08-09T12:00:00Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 5 } } } }),
    ].join("\n"));

    const first = await scan("codex", root, cachePath, { accountHomes: [{ account: "work", home }] });
    expect(first.rows[0]).toMatchObject({ account: "work", uncachedInputTokens: 50 });

    // A newly archived copy is parsed alongside the cached active file. Both
    // must receive the renamed account's event key so the scan deduplicates it.
    await mkdir(join(home, "archived_sessions"), { recursive: true });
    await copyFile(join(home, "sessions", "rollout-x.jsonl"), join(home, "archived_sessions", "rollout-x.jsonl"));

    // The file is unchanged so its rows come from cache; the renamed label
    // must still take effect instead of serving the stale "work" rows.
    const renamed = await scan("codex", root, cachePath, { accountHomes: [{ account: "personal", home }] });
    expect(renamed).toMatchObject({ fileCount: 2, changedFileCount: 1, reusedFileCount: 1 });
    expect(renamed.rows).toHaveLength(1);
    expect(renamed.rows[0]).toMatchObject({ account: "personal", uncachedInputTokens: 50 });

    // An empty configured label drops attribution again: rows merge back
    // into the base Codex agent.
    const untagged = await scan("codex", root, cachePath, { accountHomes: [{ account: "", home }] });
    expect(untagged.rows[0]?.account).toBeUndefined();
  });

  it.each([
    ["claude", "session.jsonl", {
      type: "assistant", timestamp: "2026-08-09T00:00:00Z",
      message: { id: "message-private", model: "claude-sonnet-5", content: "private", usage: { input_tokens: 40, cache_read_input_tokens: 60, cache_creation_input_tokens: 5, output_tokens: 20 } },
    }, { modelProviderId: "anthropic", uncachedInputTokens: 40, cachedInputTokens: 60, outputTokens: 20 }],
    ["grok", "unified.jsonl", {
      ts: "2026-08-09T00:00:00Z", msg: "shell.turn.inference_done",
      ctx: { model: "grok-4", prompt_tokens: 100, cached_prompt_tokens: 60, completion_tokens: 15, reasoning_tokens: 5 },
    }, { modelProviderId: "xai", uncachedInputTokens: 40, cachedInputTokens: 60, outputTokens: 20 }],
    ["pi", "session.jsonl", {
      type: "message", timestamp: "2026-08-09T00:00:00Z",
      message: { role: "assistant", provider: "google", model: "gemini-2.5-pro", content: "private", usage: { input: 40, cacheRead: 60, cacheWrite: 5, output: 20, cost: { total: 0.01 } } },
    }, { modelProviderId: "google", uncachedInputTokens: 40, cachedInputTokens: 60, outputTokens: 20, loggedCostUsd: 0.01 }],
    ["prime", "session.jsonl", {
      type: "message", timestamp: "2026-08-09T00:00:00Z",
      message: { role: "assistant", provider: "prime-inference", model: "openai/gpt-5.5", content: "private", usage: { input: 40, cacheRead: 60, cacheWrite: 5, output: 20, cost: { total: 0.01 } } },
    }, { modelProviderId: "prime-inference", model: "openai/gpt-5.5", uncachedInputTokens: 40, cachedInputTokens: 60, outputTokens: 20, loggedCostUsd: 0.01 }],
  ] as const)("extracts %s usage without retaining message content", async (agentId, filename, event, expected) => {
    const directory = await temporaryDirectory();
    const root = join(directory, "logs");
    const cachePath = join(directory, "cache", `${agentId}.json`);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, filename), JSON.stringify(event));

    const result = await scan(agentId, root, cachePath);
    expect(result.failureCount).toBe(0);
    expect(result.rows).toEqual([expect.objectContaining(expected)]);
    const cache = await readFile(cachePath, "utf8");
    expect(cache).not.toContain("private");
    expect(cache).not.toContain("message-private");
  });

  it("reads only FX's usage ledger and aggregates its recorded tokens and spend", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "usage.jsonl");
    const cachePath = join(directory, "cache", "fx.json");
    await writeFile(root, [
      { schema_version: 1, kind: "coverage", status: "partial" },
      { schema_version: 1, kind: "generation", fact: {
        id: "generation-private",
        created_at_ms: Date.parse("2026-08-09T00:00:00Z"),
        model: "zai/glm-5.2",
        input_tokens: 100,
        output_tokens: 15,
        cache_read_tokens: 60,
        cache_write_tokens: 5,
        reasoning_tokens: 5,
        total_cost: 0.015,
      } },
    ].map((value) => JSON.stringify(value)).join("\n"));

    const first = await scan("fx", root, cachePath);
    expect(first).toMatchObject({ fileCount: 1, changedFileCount: 1, reusedFileCount: 0, failureCount: 0 });
    expect(first.rows).toEqual([expect.objectContaining({
      day: localDay("2026-08-09T00:00:00Z"),
      modelProviderId: "zai",
      model: "zai/glm-5.2",
      uncachedInputTokens: 35,
      cachedInputTokens: 60,
      cacheWriteTokens: 5,
      outputTokens: 15,
      loggedCostUsd: 0.015,
    })]);
    const cache = await readFile(cachePath, "utf8");
    expect(cache).not.toContain("generation-private");
    expect(cache).not.toContain(root);

    const second = await scan("fx", root, cachePath);
    expect(second).toMatchObject({ fileCount: 1, changedFileCount: 0, reusedFileCount: 1, failureCount: 0 });
    expect(second.rows).toEqual(first.rows);
  });

  it("streams Antigravity's provider-bridge usage log", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "usage.jsonl");
    const cachePath = join(directory, "cache", "antigravity.json");
    await writeFile(root, [
      { kind: "coverage", status: "partial" },
      { kind: "generation", fact: {
        created_at_ms: Date.parse("2026-08-09T00:00:00Z"),
        provider: "google",
        model: "gemini-4-ultra-preview",
        input_tokens: 10415,
        output_tokens: 657,
        thinking_tokens: 616,
        cache_read_tokens: 8113,
        total_cost: null,
      } },
    ].map((value) => JSON.stringify(value)).join("\n"));

    const first = await scan("antigravity", root, cachePath);
    expect(first).toMatchObject({ fileCount: 1, changedFileCount: 1, reusedFileCount: 0, failureCount: 0 });
    expect(first.rows).toEqual([expect.objectContaining({
      day: localDay("2026-08-09T00:00:00Z"),
      modelProviderId: "google",
      model: "gemini-4-ultra-preview",
      uncachedInputTokens: 2302,
      cachedInputTokens: 8113,
      cacheWriteTokens: 0,
      outputTokens: 657,
      loggedCostUsd: null,
    })]);

    const second = await scan("antigravity", root, cachePath);
    expect(second).toMatchObject({ fileCount: 1, changedFileCount: 0, reusedFileCount: 1, failureCount: 0 });
    expect(second.rows).toEqual(first.rows);
  });

  it("collects completed Copilot sessions once and retains only aggregate metadata", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "session-state", "session-private");
    const cachePath = join(directory, "cache", "copilot.json");
    await mkdir(root, { recursive: true });
    const shutdown = {
      type: "session.shutdown", id: "shutdown-private", timestamp: "2026-08-09T12:00:00Z",
      data: { modelMetrics: {
        "gpt-5-test": { requests: { count: 2, cost: 1 }, usage: {
          inputTokens: 100, cacheReadTokens: 60, cacheWriteTokens: 5, outputTokens: 20, reasoningTokens: 7,
        } },
        "claude-test": { requests: { count: 1, cost: 1 }, usage: {
          inputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 8,
        } },
      }, codeChanges: { filesModified: ["/private/work/project/secret.ts"] } },
    };
    await writeFile(join(root, "events.jsonl"), [
      { type: "session.start", id: "start-private", timestamp: "2026-08-09T10:00:00Z", data: { context: { cwd: "/private/work/project" } } },
      shutdown,
      shutdown,
      { type: "session.usage_checkpoint", id: "checkpoint-private", timestamp: "2026-08-09T11:00:00Z", data: { totalPremiumRequests: 2 } },
    ].map((value) => JSON.stringify(value)).join("\n"));

    const first = await scan("copilot", join(directory, "session-state"), cachePath);
    expect(first).toMatchObject({ fileCount: 1, changedFileCount: 1, reusedFileCount: 0, failureCount: 0 });
    expect(first.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ day: localDay("2026-08-09T12:00:00Z"), modelProviderId: "github-copilot", model: "gpt-5-test", project: "project", uncachedInputTokens: 35, cachedInputTokens: 60, cacheWriteTokens: 5, outputTokens: 20 }),
      expect.objectContaining({ modelProviderId: "github-copilot", model: "claude-test", uncachedInputTokens: 30, cachedInputTokens: 10, cacheWriteTokens: 0, outputTokens: 8 }),
    ]));
    expect(first.rows).toHaveLength(2);
    const cache = await readFile(cachePath, "utf8");
    expect(cache).not.toMatch(/private|secret/);

    const second = await scan("copilot", join(directory, "session-state"), cachePath);
    expect(second).toMatchObject({ changedFileCount: 0, reusedFileCount: 1, rows: first.rows });

    const staleCache = JSON.parse(await readFile(cachePath, "utf8"));
    staleCache.version = 6;
    for (const entry of Object.values(staleCache.files) as Array<{ rows: Array<{ uncachedInputTokens: number }> }>) {
      for (const row of entry.rows) row.uncachedInputTokens += row.uncachedInputTokens + 100;
    }
    await writeFile(cachePath, JSON.stringify(staleCache));
    const migrated = await scan("copilot", join(directory, "session-state"), cachePath);
    expect(migrated).toMatchObject({ changedFileCount: 1, reusedFileCount: 0, rows: first.rows });
    expect(JSON.parse(await readFile(cachePath, "utf8")).version).toBe(7);
  });

  it("streams Thaura's usage ledger and prices its flat model rate", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "usage.jsonl");
    const cachePath = join(directory, "cache", "thaura.json");
    await writeFile(root, [
      { kind: "coverage", status: "partial" },
      { kind: "generation", fact: {
        created_at_ms: Date.parse("2026-08-09T00:00:00Z"),
        model: "thaura",
        input_tokens: 100,
        output_tokens: 15,
        total_cost: null,
      } },
    ].map((value) => JSON.stringify(value)).join("\n"));

    const first = await scan("thaura", root, cachePath);
    expect(first).toMatchObject({ fileCount: 1, changedFileCount: 1, reusedFileCount: 0, failureCount: 0 });
    expect(first.rows).toEqual([expect.objectContaining({
      day: localDay("2026-08-09T00:00:00Z"),
      modelProviderId: "thaura",
      model: "thaura",
      uncachedInputTokens: 100,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 15,
      loggedCostUsd: null,
    })]);

    const second = await scan("thaura", root, cachePath);
    expect(second).toMatchObject({ fileCount: 1, changedFileCount: 0, reusedFileCount: 1, failureCount: 0 });
    expect(second.rows).toEqual(first.rows);
  });

  it("keeps recorded and estimated Thaura generations in separate aggregate rows", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "usage.jsonl");
    const cachePath = join(directory, "cache", "thaura.json");
    await writeFile(root, [
      { kind: "generation", fact: {
        created_at_ms: Date.parse("2026-08-09T00:00:00Z"),
        model: "thaura", input_tokens: 1_000_000, output_tokens: 1_000_000, total_cost: 7, cwd: "/work/app",
      } },
      { kind: "generation", fact: {
        created_at_ms: Date.parse("2026-08-09T01:00:00Z"),
        model: "thaura", input_tokens: 1_000_000, output_tokens: 1_000_000, total_cost: null, cwd: "/work/app",
      } },
    ].map((value) => JSON.stringify(value)).join("\n"));

    const result = await scan("thaura", root, cachePath);
    const day = localDay("2026-08-09T00:00:00Z");
    expect(result.rows.filter((row) => row.day === day)).toHaveLength(2);
    const logged = result.rows.find((row) => row.loggedCostUsd !== null);
    const estimated = result.rows.find((row) => row.loggedCostUsd === null);
    expect(logged).toMatchObject({ loggedCostUsd: 7, uncachedInputTokens: 1_000_000, outputTokens: 1_000_000, project: "app" });
    expect(estimated).toMatchObject({ loggedCostUsd: null, uncachedInputTokens: 1_000_000, outputTokens: 1_000_000, project: "app" });
  });

  it("counts each Claude API response once across repeated rows, files, and cached scans", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "projects");
    const cachePath = join(directory, "cache", "claude.json");
    await mkdir(root, { recursive: true });
    const repeated = {
      type: "assistant", timestamp: "2026-08-09T00:00:00Z", requestId: "request-1",
      message: { id: "message-1", model: "claude-sonnet-5", content: "private", usage: {
        input_tokens: 40, cache_read_input_tokens: 60, cache_creation_input_tokens: 5, output_tokens: 20,
      } },
    };
    const distinct = {
      type: "assistant", timestamp: "2026-08-09T00:01:00Z", requestId: "request-2",
      message: { id: "message-2", model: "claude-sonnet-5", usage: {
        input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 2, output_tokens: 8,
      } },
    };
    await writeFile(join(root, "session-a.jsonl"), [repeated, repeated, distinct].map((value) => JSON.stringify(value)).join("\n"));
    await writeFile(join(root, "session-copy.jsonl"), JSON.stringify(repeated));

    const first = await scan("claude", root, cachePath);
    expect(first).toMatchObject({ fileCount: 2, changedFileCount: 2, reusedFileCount: 0, failureCount: 0 });
    expect(first.rows).toEqual([expect.objectContaining({
      day: localDay("2026-08-09T00:00:00Z"),
      modelProviderId: "anthropic",
      model: "claude-sonnet-5",
      uncachedInputTokens: 50,
      cachedInputTokens: 80,
      cacheWriteTokens: 7,
      outputTokens: 28,
    })]);

    const second = await scan("claude", root, cachePath);
    expect(second).toMatchObject({ fileCount: 2, changedFileCount: 0, reusedFileCount: 2, failureCount: 0 });
    expect(second.rows).toEqual(first.rows);
  });

  it("uses the largest counters when repeated Claude rows contain an incremental snapshot", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "projects");
    const cachePath = join(directory, "cache", "claude.json");
    await mkdir(root, { recursive: true });
    const event = (outputTokens: number) => ({
      type: "assistant", timestamp: "2026-08-09T00:00:00Z",
      message: { id: "message-1", model: "claude-sonnet-5", usage: {
        input_tokens: 40, cache_read_input_tokens: 60, cache_creation_input_tokens: 5, output_tokens: outputTokens,
      } },
    });
    await writeFile(join(root, "session.jsonl"), [event(5), event(20)].map((value) => JSON.stringify(value)).join("\n"));

    const result = await scan("claude", root, cachePath);
    expect(result.rows).toEqual([expect.objectContaining({
      uncachedInputTokens: 40,
      cachedInputTokens: 60,
      cacheWriteTokens: 5,
      outputTokens: 20,
    })]);
  });

  it("counts Prime recursive-agent transcripts once and ignores parent attribution aggregates", async () => {
    const directory = await temporaryDirectory();
    const sessionsRoot = join(directory, "sessions");
    const artifactsRoot = join(directory, "session-artifacts");
    const childRoot = join(artifactsRoot, "root-session", "sub-reviewer");
    const cachePath = join(directory, "cache", "prime.json");
    await mkdir(sessionsRoot, { recursive: true });
    await mkdir(childRoot, { recursive: true });
    await writeFile(join(sessionsRoot, "root-session.jsonl"), [
      { type: "session", version: 3, id: "root-session", timestamp: "2026-08-09T00:00:00Z" },
      { type: "message", id: "parent-message", timestamp: "2026-08-09T00:00:01Z", message: {
        role: "assistant", provider: "google", model: "gemini-2.5-pro", content: "private parent content",
        usage: { input: 40, cacheRead: 10, cacheWrite: 5, output: 5, cost: { total: 0.01 } },
      } },
      { type: "child_usage_attributed", id: "attribution", parentId: "parent-message", timestamp: "2026-08-09T00:00:03Z",
        targetId: "parent-message",
        childUsage: { input: 30, cacheRead: 0, cacheWrite: 0, output: 15, cost: { total: 0.02 } },
        aggregateUsage: { input: 70, cacheRead: 10, cacheWrite: 5, output: 20, cost: { total: 0.03 } },
      },
    ].map((value) => JSON.stringify(value)).join("\n"));
    await writeFile(join(childRoot, "child-session.jsonl"), [
      { type: "session", version: 3, id: "child-session", timestamp: "2026-08-09T00:00:01Z" },
      { type: "message", id: "child-message", timestamp: "2026-08-09T00:00:02Z", message: {
        role: "assistant", provider: "google", model: "gemini-2.5-pro", content: "private child content",
        usage: { input: 30, cacheRead: 0, cacheWrite: 0, output: 15, cost: { total: 0.02 } },
      } },
    ].map((value) => JSON.stringify(value)).join("\n"));

    const result = await scan("prime", [sessionsRoot, artifactsRoot], cachePath);
    expect(result).toMatchObject({ agentId: "prime", fileCount: 2, failureCount: 0 });
    expect(result.rows).toEqual([expect.objectContaining({
      modelProviderId: "google",
      model: "gemini-2.5-pro",
      uncachedInputTokens: 70,
      cachedInputTokens: 10,
      cacheWriteTokens: 5,
      outputTokens: 20,
      loggedCostUsd: 0.03,
    })]);
    const cache = await readFile(cachePath, "utf8");
    expect(cache).not.toContain("private parent content");
    expect(cache).not.toContain("private child content");
  });

  it("discards a v3 cache so UTC-bucketed rows cannot survive the upgrade", async () => {
    // v3 stored a precomputed UTC `day`. v4 buckets in host-local time, so a
    // reused v3 entry would mix the two silently and forever.
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const cachePath = join(directory, "cache", "codex.json");
    await mkdir(root, { recursive: true });
    await mkdir(join(directory, "cache"), { recursive: true });
    await writeFile(join(root, "rollout-test.jsonl"), [
      { timestamp: "2026-08-09T12:00:00Z", type: "session_meta", payload: { id: "session-1" } },
      { timestamp: "2026-08-09T12:00:00Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      { timestamp: "2026-08-09T12:00:01Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 5, output_tokens: 20 } } } },
    ].map((value) => JSON.stringify(value)).join("\n"));

    await writeFile(cachePath, JSON.stringify({
      version: 3,
      agentId: "codex",
      files: { stale: { signature: "stale", rows: [{ day: "1999-01-01", modelProviderId: "openai", model: "poisoned", uncachedInputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, loggedCostUsd: null }] } },
    }));

    const result = await scan("codex", root, cachePath);
    expect(result.reusedFileCount).toBe(0);
    expect(result.rows.map((row) => row.day)).not.toContain("1999-01-01");
    expect(JSON.parse(await readFile(cachePath, "utf8")).version).toBe(9);
  });

  it("decodes concatenated dsh session frames and aggregates settlement usage", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const sessionDir = join(root, "--home-user-code-dsh-proj--", "session-uuid");
    const cachePath = join(directory, "cache", "dsh.json");
    await mkdir(sessionDir, { recursive: true });
    // dsh seals one zstd frame per append batch, so a session file is a
    // concatenation that Node's decoder only partially reads.
    const frame = (records: unknown[]) => zstdCompressSync(
      Buffer.from(`${records.map((value) => JSON.stringify(value)).join("\n")}\n`),
    );
    await writeFile(join(sessionDir, "session.v3.jsonl.zstd"), Buffer.concat([
      frame([
        { type: "session", version: 3, id: "session-uuid", createdAt: Date.parse("2026-08-09T00:00:00Z"), cwd: "/home/user/code/dsh-proj", isSeeded: false, delegationDepth: 0 },
        { type: "request/context", seq: 1, time: Date.parse("2026-08-09T00:00:01Z"), data: { provider: "deepseek", model: "deepseek-v4.1-flash", contextWindow: 400000 } },
      ]),
      frame([
        { type: "assistant/message", seq: 2, time: Date.parse("2026-08-09T00:00:02Z"), data: {
          turn: 1, step: 1,
          message: { id: "m-private", role: "assistant", content: [{ type: "text", text: "private" }], source: {
            kind: "model", provider: "cliproxy", model: "deepseek-v4.1-flash-expires-on-0910",
            replayState: { response: { provider: "cliproxy", model: "deepseek-v4.1-flash-expires-on-0910", responseModel: "deepseek-flash" } },
          } },
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 180, cacheReadTokens: 60 },
        } },
        { type: "assistant/attempt", seq: 3, time: Date.parse("2026-08-09T00:01:00Z"), data: {
          turn: 2, step: 1,
          stream: [
            { type: "chunk", time: Date.parse("2026-08-09T00:00:59Z"), chunk: { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } },
            { type: "chunk", time: Date.parse("2026-08-09T00:01:00Z"), chunk: { type: "finish", reason: { kind: "error", failure: { message: "private", code: "ABORTED" } } } },
          ],
        } },
        // A committed message whose usage only survives in its stream, and a
        // zero-usage settlement that must not produce a row.
        { type: "assistant/message", seq: 4, time: Date.parse("2026-08-09T00:02:00Z"), data: {
          turn: 3, step: 1,
          message: { id: "m2", role: "assistant", content: [], source: { kind: "model", provider: "cliproxy", model: "deepseek-v4-pro" } },
          stream: [{ type: "chunk", time: Date.parse("2026-08-09T00:02:00Z"), chunk: { type: "usage", usage: { inputTokens: 30, outputTokens: 7, totalTokens: 37 } } }],
        } },
        { type: "assistant/message", seq: 5, time: Date.parse("2026-08-09T00:03:00Z"), data: {
          turn: 4, step: 1,
          message: { id: "m3", role: "assistant", content: [], source: { kind: "model", provider: "cliproxy", model: "deepseek-v4-pro" } },
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        } },
      ]),
    ]));
    // A migration leaves older immutable generations next to the live v3 log;
    // they carry the same history and must not be counted a second time.
    await writeFile(join(sessionDir, "session.v2.jsonl.zstd"), frame([
      { type: "session", version: 2, id: "session-uuid", createdAt: Date.parse("2026-08-09T00:00:00Z"), cwd: "/home/user/code/dsh-proj", isSeeded: false, delegationDepth: 0 },
      { type: "assistant/message", seq: 2, time: Date.parse("2026-08-09T00:00:02Z"), data: {
        turn: 1, step: 1,
        message: { id: "m-old", role: "assistant", content: [], source: { kind: "model", provider: "cliproxy", model: "deepseek-flash" } },
        usage: { inputTokens: 999, outputTokens: 999, totalTokens: 1998 },
      } },
    ]));

    const day = localDay("2026-08-09T00:00:02Z");
    const first = await scan("dsh", root, cachePath);
    expect(first).toMatchObject({ fileCount: 1, changedFileCount: 1, reusedFileCount: 0, failureCount: 0 });
    expect(first.rows).toEqual([
      expect.objectContaining({ day, modelProviderId: "cliproxy", model: "deepseek-flash", project: "dsh-proj", uncachedInputTokens: 100, cachedInputTokens: 60, outputTokens: 20, loggedCostUsd: null }),
      expect.objectContaining({ day, modelProviderId: "cliproxy", model: "deepseek-v4-pro", project: "dsh-proj", uncachedInputTokens: 30, outputTokens: 7 }),
      expect.objectContaining({ day, modelProviderId: "deepseek", model: "deepseek-v4.1-flash", project: "dsh-proj", uncachedInputTokens: 10, outputTokens: 5 }),
    ]);

    const cache = await readFile(cachePath, "utf8");
    expect(cache).not.toContain("private");
    expect(cache).not.toContain("m-private");
    expect(cache).not.toContain(root);

    const second = await scan("dsh", root, cachePath);
    expect(second).toMatchObject({ fileCount: 1, changedFileCount: 0, reusedFileCount: 1, failureCount: 0 });
    expect(second.rows).toEqual(first.rows);
  });

  it("reads a torn dsh frame's intact prefix without failing the file", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const cachePath = join(directory, "cache", "dsh.json");
    await mkdir(root, { recursive: true });
    const message = (seq: number, inputTokens: number) => ({
      type: "assistant/message", seq, time: Date.parse("2026-08-09T00:00:00Z") + seq, data: {
        turn: seq, step: 1,
        message: { id: `m-${seq}`, role: "assistant", content: [{ type: "text", text: `private ${seq} `.repeat(40) }], source: { kind: "model", provider: "deepseek", model: "deepseek-v4-pro" } },
        usage: { inputTokens, outputTokens: 1, totalTokens: inputTokens + 1 },
      },
    });
    const frame = (records: unknown[]) => zstdCompressSync(
      Buffer.from(`${records.map((value) => JSON.stringify(value)).join("\n")}\n`),
    );
    const complete = frame([
      { type: "session", version: 3, id: "s", createdAt: Date.parse("2026-08-09T00:00:00Z"), cwd: "/work/app", isSeeded: false, delegationDepth: 0 },
      message(1, 100),
    ]);
    const torn = frame(Array.from({ length: 300 }, (_, index) => message(index + 2, 10)));
    // An interrupted append leaves a structurally incomplete final frame.
    await writeFile(join(root, "session.v3.jsonl.zstd"), Buffer.concat([complete, torn.subarray(0, torn.length - 8)]));

    const result = await scan("dsh", root, cachePath);
    expect(result).toMatchObject({ fileCount: 1, failureCount: 0 });
    const row = result.rows.find((candidate) => candidate.day === localDay("2026-08-09T00:00:00Z"));
    // The complete frame contributes 100 input tokens; the torn frame's
    // recoverable prefix adds more of its 300 ten-token messages.
    expect(row?.uncachedInputTokens).toBeGreaterThan(100);
  });

  it("counts only a seeded dsh session's own events after the last end-seed boundary", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const cachePath = join(directory, "cache", "dsh.json");
    await mkdir(root, { recursive: true });
    const frame = (records: unknown[]) => zstdCompressSync(
      Buffer.from(`${records.map((value) => JSON.stringify(value)).join("\n")}\n`),
    );
    const message = (seq: number, inputTokens: number) => ({
      type: "assistant/message", seq, time: Date.parse("2026-08-09T00:00:00Z") + seq, data: {
        turn: seq, step: 1,
        message: { id: `m-${seq}`, role: "assistant", content: [], source: { kind: "model", provider: "deepseek", model: "deepseek-v4-pro" } },
        usage: { inputTokens, outputTokens: 1, totalTokens: inputTokens + 1 },
      },
    });
    // A forked session's stored log is the parent's prefix (which itself may
    // carry an end-seed marker) followed by this session's own end-seed and
    // events; only events after the LAST marker are this session's usage.
    await writeFile(join(root, "session.v3.jsonl.zstd"), frame([
      { type: "session", version: 3, id: "child", createdAt: Date.parse("2026-08-09T00:00:00Z"), cwd: "/work/forked-proj", isSeeded: true, delegationDepth: 0 },
      { type: "request/context", seq: 1, time: Date.parse("2026-08-09T00:00:00Z"), data: { provider: "deepseek", model: "deepseek-v4-pro" } },
      message(2, 500),
      { type: "session/end-seed", seq: 3, time: Date.parse("2026-08-09T00:00:00Z"), data: { inherited: true } },
      message(4, 400),
      { type: "session/end-seed", seq: 5, time: Date.parse("2026-08-09T00:00:00Z"), data: { inherited: true } },
      message(6, 100),
      // An untagged end-seed is an ordinary resume boundary, not a new
      // inherited cut: usage after it still belongs to this session.
      { type: "session/end-seed", seq: 7, time: Date.parse("2026-08-09T00:00:00Z"), data: {} },
      message(8, 50),
    ]));

    const result = await scan("dsh", root, cachePath);
    expect(result).toMatchObject({ fileCount: 1, failureCount: 0 });
    expect(result.rows).toEqual([
      expect.objectContaining({ project: "forked-proj", uncachedInputTokens: 150, outputTokens: 2 }),
    ]);
  });

  describe("dsh accounting regressions", () => {
    const timestamp = Date.parse("2026-08-09T12:00:00Z");
    const header = (isSeeded = false) => ({
      type: "session", version: 3, id: "session", createdAt: timestamp,
      cwd: "/work/project", isSeeded, delegationDepth: 0,
    });
    const context = { type: "request/context", seq: 1, time: timestamp, data: { provider: "deepseek", model: "deepseek-v4-pro" } };
    const frame = (records: unknown[]) => zstdCompressSync(Buffer.from(`${records.map((record) => JSON.stringify(record)).join("\n")}\n`));
    const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) => ({
      inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    });
    it("prefers migrated v4 sessions over cached v3 predecessors while retaining v3-only sessions", async () => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      const migrated = join(root, "migrated");
      const legacy = join(root, "legacy");
      await mkdir(migrated);
      await mkdir(legacy);
      await writeFile(join(migrated, "session.v3.jsonl.zstd"), frame([header(), context, message(2, usage(100, 20))]));
      await writeFile(join(legacy, "session.v3.jsonl.zstd"), frame([header(), context, message(2, usage(30, 3))]));
      const before = await scan("dsh", root, cachePath);
      expect(before.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 130, outputTokens: 23 })]);

      await writeFile(join(migrated, "session.v4.jsonl.zstd"), frame([
        { ...header(), version: 4 }, context,
        message(2, usage(140, 25, 60)), message(3, usage(50, 7, 10), 2),
      ]));
      // A failed extra root must not resurrect the superseded v3 cache.
      const invalidRoot = join(root, "not-a-directory");
      await writeFile(invalidRoot, "");
      const after = await scan("dsh", [root, invalidRoot], cachePath);
      expect(after).toMatchObject({ fileCount: 2, failureCount: 1 });
      expect(after.rows).toEqual([expect.objectContaining({
        uncachedInputTokens: 220, cachedInputTokens: 70, outputTokens: 35,
      })]);
      expect(await scan("dsh", root, cachePath)).toMatchObject({
        changedFileCount: 0, reusedFileCount: 2, rows: after.rows,
      });
    });
    const attempt = (seq: number, sample: ReturnType<typeof usage>) => ({
      type: "assistant/attempt", seq, time: timestamp + seq,
      data: { turn: 1, step: 1, stream: [{ type: "chunk", time: timestamp + seq, chunk: { type: "usage", usage: sample } }] },
    });
    const message = (seq: number, sample: ReturnType<typeof usage>, turn = 1, step = 1) => ({
      type: "assistant/message", seq, time: timestamp + seq,
      data: {
        turn, step, usage: sample,
        message: { id: `message-${seq}`, role: "assistant", content: [], source: { kind: "model", provider: "deepseek", model: "deepseek-v4-pro" } },
      },
    });

    function migratedSession() {
      const original = [context, message(2, usage(60, 12)), message(3, usage(40, 8), 2)];
      return {
        v3: frame([header(), ...original]),
        v4: Buffer.concat([
          frame([{ ...header(), version: 4 }]),
          frame(original),
          frame([message(4, usage(50, 10), 3)]),
        ]),
      };
    }

    it.each(["corrupt", "empty", "torn", "header only", "short"])(
      "keeps v3 usage when v4 is %s and switches after repair", async (damage) => {
        const root = await temporaryDirectory();
        const cachePath = join(root, "cache.json");
        const { v3, v4 } = migratedSession();
        const current = join(root, "session.v4.jsonl.zstd");
        await writeFile(join(root, "session.v3.jsonl.zstd"), v3);
        const prefix = frame([{ ...header(), version: 4 }, context]);
        const broken = damage === "corrupt" ? "not zstd" : damage === "empty" ? ""
          : damage === "torn" ? v4.subarray(0, 7) : damage === "header only" ? prefix
          : Buffer.concat([prefix, frame([message(2, usage(60, 12))])]);
        await writeFile(current, broken);
        for (let i = 0; i < 2; i++) {
          expect(await scan("dsh", root, cachePath)).toMatchObject({
            failureCount: 1, rows: [{ uncachedInputTokens: 100, outputTokens: 20 }],
          });
        }
        await writeFile(current, v4);
        expect(await scan("dsh", root, cachePath)).toMatchObject({
          failureCount: 0, rows: [{ uncachedInputTokens: 150, outputTokens: 30 }],
        });
      },
    );

    it.each([3, 4])("does not replay cached v%i usage when that file disappears during a partial scan", async (version) => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      const { v3, v4 } = migratedSession();
      const old = join(root, "session.v3.jsonl.zstd");
      const current = join(root, "session.v4.jsonl.zstd");
      await writeFile(old, v3);
      if (version === 4) await writeFile(current, v4);
      const first = await scan("dsh", root, cachePath);
      expect(first.rows[0].uncachedInputTokens).toBe(version === 3 ? 100 : 150);

      await rm(version === 3 ? old : current);
      if (version === 3) await writeFile(current, v4);
      const invalidRoot = join(root, "not-a-directory");
      await writeFile(invalidRoot, "");
      const partial = await scan("dsh", [root, invalidRoot], cachePath);
      expect(partial.failureCount).toBe(1);
      expect(partial.rows).toMatchObject([{ uncachedInputTokens: 150, outputTokens: 30 }]);
      expect(Object.keys(JSON.parse(await readFile(cachePath, "utf8")).files)).toHaveLength(1);

      if (version === 4) await writeFile(current, v4);
      expect(await scan("dsh", root, cachePath)).toMatchObject({ failureCount: 0, rows: partial.rows });
    });

    it("recovers a cached v4 when a later read fails, even with a readable v3", async () => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      const { v3, v4 } = migratedSession();
      const current = join(root, "session.v4.jsonl.zstd");
      await writeFile(current, v4);
      const first = await scan("dsh", root, cachePath);
      expect(first.rows).toMatchObject([{ uncachedInputTokens: 150, outputTokens: 30 }]);
      await writeFile(join(root, "session.v3.jsonl.zstd"), v3);
      await writeFile(current, "bad frame");
      expect(await scan("dsh", root, cachePath)).toMatchObject({ failureCount: 1, rows: first.rows });
    });

    it("compares a short v4 with the final v3 history even if v3 grew after the last scan", async () => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      const old = join(root, "session.v3.jsonl.zstd");
      const { v3, v4 } = migratedSession();
      await writeFile(old, v3);
      expect((await scan("dsh", root, cachePath)).rows[0].uncachedInputTokens).toBe(100);

      await appendFile(old, frame([message(4, usage(50, 10), 3), message(5, usage(50, 10), 4)]));
      await writeFile(join(root, "session.v4.jsonl.zstd"), v4);
      expect(await scan("dsh", root, cachePath)).toMatchObject({
        failureCount: 1, rows: [{ uncachedInputTokens: 200, outputTokens: 40 }],
      });
    });

    it("reports missing Zstandard support when neither DSH generation can be decoded", async () => {
      const root = await temporaryDirectory();
      const { v3, v4 } = migratedSession();
      await writeFile(join(root, "session.v3.jsonl.zstd"), v3);
      await writeFile(join(root, "session.v4.jsonl.zstd"), v4);
      const script = compressedHostJsonCollectorScript({
        agentId: "dsh", roots: [root], cachePath: join(root, "cache.json"), sinceDay: "2026-08-01",
      });
      const { stdout } = await execFileAsync(process.execPath, ["-e", `delete require("node:zlib").zstdDecompressSync; ${script}`]);
      expect(extractHostJsonScan(stdout)).toMatchObject({
        failureCount: 1, rows: [], error: "A Zstandard usage log needs Node.js 22.15+ on this host.",
      });
    });

    it("allows a v4 final sample to lower the provisional usage of the same attempt", async () => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      const current = join(root, "session.v4.jsonl.zstd");
      await writeFile(current, frame([{ ...header(), version: 4 }, context, attempt(2, usage(100, 20))]));
      expect((await scan("dsh", root, cachePath)).rows[0].uncachedInputTokens).toBe(100);
      await appendFile(current, frame([message(3, usage(60, 10))]));
      expect(await scan("dsh", root, cachePath)).toMatchObject({
        failureCount: 0, rows: [{ uncachedInputTokens: 60, outputTokens: 10 }],
      });
    });

    it.each([false, true])("replaces an attempt's earlier samples with final usage (zero: %s)", async (zero) => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      const final = message(4, zero ? usage(0, 0) : usage(14, 5, 8, 1));
      // The final sample also supplies the authoritative date and model route.
      final.time = timestamp + 24 * 60 * 60 * 1000;
      final.data.message.source.provider = "cliproxy";
      final.data.message.source.model = "deepseek-flash";
      await writeFile(join(root, "session.v3.jsonl.zstd"), frame([
        header(), context, attempt(2, usage(10, 2, 3)), attempt(3, usage(12, 4, 6)), final,
        { ...final, seq: 5 },
      ]));

      const first = await scan("dsh", root, cachePath);
      expect(first).toMatchObject({ failureCount: 0, changedFileCount: 1 });
      expect(first.rows).toEqual(zero ? [] : [expect.objectContaining({
        day: localDay(new Date(final.time).toISOString()), modelProviderId: "cliproxy", model: "deepseek-flash",
        uncachedInputTokens: 14, outputTokens: 5, cachedInputTokens: 8, cacheWriteTokens: 1,
      })]);
      const second = await scan("dsh", root, cachePath);
      expect(second).toMatchObject({ failureCount: 0, reusedFileCount: 1, rows: first.rows });
    });

    it("counts separate retries, steps, and turns while replacing samples within an attempt", async () => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      await writeFile(join(root, "session.v3.jsonl.zstd"), frame([
        header(), context, attempt(2, usage(10, 2, 3)),
        { type: "llm/retry-started", seq: 3, time: timestamp + 3, data: { turn: 1, step: 1, retry: 1 } },
        attempt(4, usage(12, 4, 6)), message(5, usage(14, 5, 8, 1)),
        message(6, usage(30, 3), 1, 2), message(7, usage(40, 4), 2, 1),
      ]));

      const result = await scan("dsh", root, cachePath);
      expect(result.failureCount).toBe(0);
      expect(result.rows).toEqual([expect.objectContaining({
        // Failed attempt 10/2 + final retry 14/5 + next step 30/3 + next turn 40/4.
        uncachedInputTokens: 94, outputTokens: 14, cachedInputTokens: 11, cacheWriteTokens: 1,
      })]);
    });

    it.each([false, true])("rejects a fork missing its inherited boundary (prior cache: %s)", async (withCache) => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      const logPath = join(root, "session.v3.jsonl.zstd");
      const prefix = frame([
        header(true), context, message(2, usage(500, 50)),
        // An ordinary resume marker cannot stand in for the missing fork cut.
        { type: "session/end-seed", seq: 3, time: timestamp + 3, data: {} },
      ]);
      const boundary = frame([{ type: "session/end-seed", seq: 4, time: timestamp + 4, data: { inherited: true } }]);
      let priorRows: Awaited<ReturnType<typeof scan>>["rows"] = [];
      if (withCache) {
        await writeFile(logPath, Buffer.concat([prefix, boundary, frame([message(5, usage(100, 10), 2)])]));
        const prior = await scan("dsh", root, cachePath);
        expect(prior.failureCount).toBe(0);
        priorRows = prior.rows;
        expect(priorRows).toEqual([expect.objectContaining({ uncachedInputTokens: 100, outputTokens: 10 })]);
      }
      const priorCache = withCache ? await readFile(cachePath, "utf8") : null;
      await writeFile(logPath, Buffer.concat([prefix, boundary.subarray(0, 7)]));

      for (let i = 0; i < 2; i++) {
        const result = await scan("dsh", root, cachePath);
        expect(result).toMatchObject({
          failureCount: 1, changedFileCount: 0, reusedFileCount: 0,
          error: "A usage log could not be read.", rows: priorRows,
        });
      }
      if (withCache) expect(await readFile(cachePath, "utf8")).toBe(priorCache);
      else expect(JSON.parse(await readFile(cachePath, "utf8")).files).toEqual({});

      await writeFile(logPath, Buffer.concat([prefix, boundary, frame([message(5, usage(150, 15), 2)])]));
      const repaired = await scan("dsh", root, cachePath);
      expect(repaired).toMatchObject({ failureCount: 0, changedFileCount: 1 });
      expect(repaired.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 150, outputTokens: 15 })]);
    });

    it("reparses unchanged dsh logs when the cache predates corrected attempt accounting", async () => {
      const root = await temporaryDirectory();
      const cachePath = join(root, "cache.json");
      await writeFile(join(root, "session.v3.jsonl.zstd"), frame([header(), context, message(2, usage(14, 5))]));
      await scan("dsh", root, cachePath);
      const oldCache = JSON.parse(await readFile(cachePath, "utf8"));
      oldCache.version = 5;
      const entry = Object.values(oldCache.files)[0] as { rows: Array<{ uncachedInputTokens: number }> };
      entry.rows[0]!.uncachedInputTokens = 999;
      await writeFile(cachePath, JSON.stringify(oldCache));

      const result = await scan("dsh", root, cachePath);
      expect(result).toMatchObject({ failureCount: 0, changedFileCount: 1, reusedFileCount: 0 });
      expect(result.rows).toEqual([expect.objectContaining({ uncachedInputTokens: 14, outputTokens: 5 })]);
      expect(JSON.parse(await readFile(cachePath, "utf8")).version).toBe(6);
    });
  });

  it("fails a non-Zstandard dsh log without leaking host details", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const cachePath = join(directory, "cache", "dsh.json");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "session.v3.jsonl.zstd"), "not a zstd frame");

    const result = await scan("dsh", root, cachePath);
    expect(result).toMatchObject({ fileCount: 1, failureCount: 1 });
    expect(result.error).toBe("A usage log could not be read.");
    expect(result.rows).toEqual([]);
  });

  it("keeps host filesystem paths out of failure diagnostics", async () => {
    const directory = await temporaryDirectory();
    const root = join(directory, "sessions");
    const cachePath = join(directory, "cache", "dsh.json");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "session.v3.jsonl.zstd"), "not a zstd frame");

    const result = await scan("dsh", root, cachePath);
    expect(result.failureCount).toBeGreaterThan(0);
    // `error` carries the first failure string off the host verbatim.
    expect(result.error).toBe("A usage log could not be read.");
    expect(JSON.stringify(result)).not.toContain(directory);
  });
});


it.each(["pi", "prime"] as const)("keeps mixed %s cost buckets across scans", async (agentId) => {
  const directory = await temporaryDirectory();
  const root = join(directory, "sessions");
  await mkdir(root);
  const cachePath = join(directory, "cache.json");
  await writeFile(join(root, "session.jsonl"), [7, 0].map((cost, id) => JSON.stringify({
    type: "message", id: String(id), timestamp: "2026-08-09T00:00:01Z", message: {
      role: "assistant", provider: "openai", model: "gpt-5.6-sol",
      usage: { input: 1000000, output: 0, cost: { total: cost } },
    },
  })).join("\n"));
  const { parseHostUsageAggregates } = await import("../collectors");
  for (let i = 0; i < 2; i++) {
    const result = await scan(agentId, root, cachePath);
    const rows = parseHostUsageAggregates(JSON.stringify(result.rows), agentId, { machineId: "test", machineName: "test" });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(r => r.eventKey)).size).toBe(2);
    expect(rows.reduce((sum, row) => sum + row.costUsd, 0)).toBe(12);
    expect(rows.reduce((sum, row) => sum + row.processedTokens, 0)).toBe(2000000);
    expect(result.reusedFileCount).toBe(i);
  }
});

it("collects provider-pi bridge sessions without double-counting adopted legacy copies", async () => {
  const directory = await temporaryDirectory();
  const legacyDir = join(directory, ".bb", "pi-bridge-sessions");
  const bridgeDir = join(directory, ".bb", "plugins", "provider-pi", "bridge-data", "sessions");
  const cachePath = join(directory, "cache.json");
  await mkdir(legacyDir, { recursive: true });
  await mkdir(bridgeDir, { recursive: true });

  const msg = (id: string, timestamp: string, input: number, output: number, cost: number) => JSON.stringify({
    type: "message", id, timestamp, message: {
      role: "assistant", provider: "anthropic", model: "claude-opus-5-5",
      usage: { input, output, cacheRead: 0, cacheWrite: 0, cost: { total: cost } },
    },
  });
  const header = JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-06T00:00:00Z", cwd: "/work/app" });

  // Unadopted legacy session remains only in pi-bridge-sessions.
  await writeFile(join(legacyDir, "pi_legacy-only.jsonl"), [
    header,
    msg("m1", "2026-12-06T10:00:00Z", 100, 20, 0.1),
  ].join("\n"));

  // Legacy session that will later be adopted into provider-pi/bridge-data/sessions.
  const adoptedLegacyPath = join(legacyDir, "pi_adopted.jsonl");
  const adoptedInitial = [
    header,
    msg("m2", "2026-12-07T01:00:00Z", 200, 30, 0.2),
  ].join("\n");
  await writeFile(adoptedLegacyPath, adoptedInitial);

  // First scan before adoption caches both legacy files.
  const beforeAdoption = await scan("pi", [bridgeDir, legacyDir], cachePath);
  expect(beforeAdoption).toMatchObject({ fileCount: 2, failureCount: 0 });
  expect(beforeAdoption.rows.reduce((sum, row) => sum + row.uncachedInputTokens, 0)).toBe(300);

  // Simulate provider-pi adoptLegacySessionFile copying the legacy file and appending new turns,
  // plus a brand-new post-migration session.
  await writeFile(join(bridgeDir, "pi_adopted.jsonl"), [
    adoptedInitial,
    msg("m3", "2026-12-07T02:00:00Z", 400, 50, 0.4),
  ].join("\n"));
  await writeFile(join(bridgeDir, "pi_new.jsonl"), [
    header,
    msg("m4", "2026-12-10T10:00:00Z", 500, 60, 0.5),
  ].join("\n"));

  const afterAdoption = await scan("pi", [bridgeDir, legacyDir], cachePath);
  expect(afterAdoption).toMatchObject({ fileCount: 3, failureCount: 0 });
  // legacy-only (100) + adopted bridge copy (200 + 400) + new (500) = 1200, NOT 1400.
  expect(afterAdoption.rows.reduce((sum, row) => sum + row.uncachedInputTokens, 0)).toBe(1200);
  expect(afterAdoption.rows.reduce((sum, row) => sum + row.outputTokens, 0)).toBe(160);

  // Legacy adopted copy must be evicted from the cache so subsequent scans keep the same totals.
  const cache = JSON.parse(await readFile(cachePath, "utf8"));
  expect(cache.files[createHash("sha256").update(adoptedLegacyPath).digest("hex")]).toBeUndefined();
  const cachedRescan = await scan("pi", [bridgeDir, legacyDir], cachePath);
  expect(cachedRescan).toMatchObject({ fileCount: 3, reusedFileCount: 3, changedFileCount: 0, failureCount: 0 });
  expect(cachedRescan.rows).toEqual(afterAdoption.rows);
});

it("does not resurrect a cached legacy Pi copy when pi-bridge-sessions fails discovery after adoption", async () => {
  const directory = await temporaryDirectory();
  const legacyDir = join(directory, ".bb", "pi-bridge-sessions");
  const bridgeDir = join(directory, ".bb", "plugins", "provider-pi", "bridge-data", "sessions");
  const cachePath = join(directory, "cache.json");
  await mkdir(legacyDir, { recursive: true });
  await mkdir(bridgeDir, { recursive: true });

  const msg = (id: string, timestamp: string, input: number, output: number, cost: number) => JSON.stringify({
    type: "message", id, timestamp, message: {
      role: "assistant", provider: "anthropic", model: "claude-opus-5-5",
      usage: { input, output, cacheRead: 0, cacheWrite: 0, cost: { total: cost } },
    },
  });
  const header = JSON.stringify({ type: "session", version: 3, id: "sess-fail", timestamp: "2026-12-06T00:00:00Z", cwd: "/work/app" });

  await writeFile(join(legacyDir, "pi_legacy-only.jsonl"), [
    header,
    msg("m1", "2026-12-06T10:00:00Z", 100, 10, 0.1),
  ].join("\n"));
  const adoptedInitial = [
    header,
    msg("m2", "2026-12-07T01:00:00Z", 200, 20, 0.2),
  ].join("\n");
  await writeFile(join(legacyDir, "pi_adopted.jsonl"), adoptedInitial);

  // Prime cache with both legacy sessions before adoption.
  const initial = await scan("pi", [bridgeDir, legacyDir], cachePath);
  expect(initial).toMatchObject({ fileCount: 2, failureCount: 0 });
  expect(initial.rows.reduce((sum, row) => sum + row.uncachedInputTokens, 0)).toBe(300);

  // Adopt pi_adopted.jsonl into bridge-data/sessions and break discovery of legacyDir.
  await writeFile(join(bridgeDir, "pi_adopted.jsonl"), [
    adoptedInitial,
    msg("m3", "2026-12-07T02:00:00Z", 50, 5, 0.05),
  ].join("\n"));
  await rm(legacyDir, { recursive: true, force: true });
  await symlink(legacyDir, legacyDir);

  const partial = await scan("pi", [bridgeDir, legacyDir], cachePath);
  expect(partial).toMatchObject({ fileCount: 1, failureCount: 1 });
  // legacy-only (100) rescued from cache + adopted bridge copy (200 + 50) = 350, NOT 550.
  expect(partial.rows.reduce((sum, row) => sum + row.uncachedInputTokens, 0)).toBe(350);
  expect(partial.rows.reduce((sum, row) => sum + row.outputTokens, 0)).toBe(35);
});

it("counts adopted Pi usage once if bridge discovery fails", async () => {
  const dir = await temporaryDirectory();
  const legacy = join(dir, ".bb", "pi-bridge-sessions");
  const bridge = join(dir, ".bb", "plugins", "provider-pi", "bridge-data", "sessions");
  const cache = join(dir, "cache.json");
  for (const root of [legacy, bridge]) await mkdir(root, { recursive: true });
  const msg = (id: string, input: number) => JSON.stringify({
    type: "message", id, timestamp: "2026-12-06T10:00:00Z", message: {
      role: "assistant", provider: "anthropic", model: "test",
      usage: { input, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
    },
  });
  const header = JSON.stringify({ type: "session", version: 3, id: "sess", timestamp: "2026-12-06T00:00:00Z", cwd: "/work/app" });
  const old = [header, msg("a", 200)].join("\n");
  await writeFile(join(legacy, "pi_test.jsonl"), old);
  await writeFile(join(bridge, "pi_test.jsonl"), old + "\n" + msg("b", 50));
  const first = await scan("pi", [bridge, legacy], cache);
  expect(first.rows[0].uncachedInputTokens).toEqual(250);
  await rename(bridge, bridge + ".bak");
  await symlink(bridge, bridge);
  const next = await scan("pi", [bridge, legacy], cache);
  expect(next.failureCount).toEqual(1);
  expect(next.rows).toEqual(first.rows);
  expect((await scan("pi", [legacy, bridge], cache)).rows).toEqual(first.rows);
  await rm(bridge);
  await rename(bridge + ".bak", bridge);
  expect(await scan("pi", [legacy, bridge], cache)).toMatchObject({ failureCount: 0, rows: first.rows });

  // An extra root can also be a second path to the suppressed legacy file.
  const alias = join(dir, "extra-pi");
  await symlink(legacy, alias, "dir");
  for (const target of [cache, join(dir, "cold.json")]) {
    const aliased = await scan("pi", [alias, legacy, bridge], target);
    expect(aliased).toMatchObject({ fileCount: 1, failureCount: 0, rows: first.rows });
  }

  // A custom Pi session with the same basename is independent of the bridge.
  const custom = join(dir, "custom", "pi-bridge-sessions");
  await mkdir(custom, { recursive: true });
  await writeFile(join(custom, "pi_test.jsonl"), [header, msg("c", 75)].join("\n"));
  const separate = await scan("pi", [legacy, bridge, custom], cache);
  expect(separate.rows[0].uncachedInputTokens).toBe(325);
});
