import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

// BB supplies this identity function when it loads the production bundle. Keep
// the bundle itself untouched: these tests must exercise its actual commands.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@bb/plugin-sdk" || specifier === "@get-bb/plugin-sdk") {
      return { shortCircuit: true, url: "data:text/javascript,export const defineRpcContract = value => value; export const defineCli = value => value; export const cliCommand = value => value;" };
    }
    return nextResolve(specifier, context);
  },
});
const { jsonAgentCommand, jsonAgentRoots, devinCommand, kilocodeCommand, syncGrokLimits, loadCodexResetCredits } = await import("../dist/server.js");
hooks.deregister();

test("production host bundle runs the shipped custom adapter example", async (t) => {
  const { default: host } = await import("../dist/host.js");
  const home = temporaryHome(t);
  const adapter = join(home, "adapter.mjs");
  writeFileSync(adapter, readFileSync(new URL("../skills/usage-custom-source/assets/adapter.mjs", import.meta.url)));
  writeFileSync(join(home, "native-usage.jsonl"), JSON.stringify({
    sessionId: "s1", requestId: "r1", timestamp: "2026-11-08T12:00:00+05:30",
    provider: "example", model: "test", inputTokens: 100, cachedTokens: 40, outputTokens: 20, costUsd: 0,
  }) + "\n");
  const result = await host.handlers.custom({ adapter, since: "2026-01-01" }, { signal: AbortSignal.timeout(5000) });
  assert.equal(result.adapter, adapter);
  assert.deepEqual(result.events[0], {
    version: 1, id: '["s1","r1"]', timestamp: "2026-11-08T12:00:00+05:30", modelProviderId: "example", model: "test",
    uncachedInputTokens: 60, cachedInputTokens: 40, cacheWriteTokens: 0, outputTokens: 20, costUsd: 0,
  });
  const row = { ...result.events[0], project: "/private/work/project" };
  writeFileSync(adapter, `console.log(${JSON.stringify(JSON.stringify(row))});`);
  const normalized = await host.handlers.custom({ adapter, since: "2026-01-01" }, { signal: AbortSignal.timeout(5000) });
  assert.equal(normalized.events[0].project, "project");
  assert.doesNotMatch(JSON.stringify(normalized), /private/);
  writeFileSync(adapter, `console.log(${JSON.stringify(JSON.stringify({ ...row, message: "private transcript" }))});`);
  await assert.rejects(host.handlers.custom({ adapter, since: "2026-01-01" }, { signal: AbortSignal.timeout(5000) }),
    error => /invalid usage fields/.test(error.message) && !/private/.test(error.message));
});

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), "bb-usage-built-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function run(command, home, env = {}) {
  return execFileSync("sh", ["-c", command], {
    encoding: "utf8", timeout: 15_000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, HOME: home, XDG_DATA_HOME: "", APPDATA: "", NODE_OPTIONS: "", TZ: "UTC", ...env },
  });
}

function scan(output) {
  const encoded = output.match(/__BB_USAGE_SCAN_BEGIN__\s+([A-Za-z0-9+/=]+)\s+__BB_USAGE_SCAN_END__/)?.[1];
  assert.ok(encoded, `Missing scan result: ${output}`);
  return JSON.parse(gunzipSync(Buffer.from(encoded, "base64")));
}

test("production Codex reset collection reads and normalizes the CLI protocol", async (t) => {
  const fixtureDir = temporaryHome(t);
  const bin = join(fixtureDir, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialized') return;
  const responses = {
    initialize: {},
    'account/read': { account: { type: 'chatgpt', email: 'user@example.com', planType: 'pro' } },
    'account/rateLimits/read': { rateLimitResetCredits: { availableCount: 1, credits: [
      { id: 'private-id', status: 'available', resetType: 'codexRateLimits', expiresAt: 1800000000 }
    ] } }
  };
  if (!Object.hasOwn(responses, method)) process.exit(1);
  console.log(JSON.stringify({ id, result: responses[method] }));
});`, { mode: 0o755 });
  const bb = { sdk: { hosts: { directory: async () => ({ directory: fixtureDir }) } }, log: { debug() {} } };
  const limits = [{
    id: 'personal', providerId: 'codex', providerName: 'Codex', accountEmail: 'user@example.com',
    planLabel: 'Pro', windows: [], status: 'ok', error: null, lastUpdatedAt: null,
    machines: [{ machineId: 'local', machineName: 'Local', status: 'ok' }],
  }];
  const [result] = await loadCodexResetCredits(bb, limits, async (_bb, _machine, command) => {
    return execFileSync('/bin/sh', ['-c', command], {
      encoding: 'utf8', timeout: 15000, env: { ...process.env, PATH: bin, NODE_OPTIONS: '' },
    });
  });
  assert.deepEqual(result.resetCredits, {
    availableCount: 1, credits: [{ expiresAt: new Date(1800000000000).toISOString() }],
  });
  assert.doesNotMatch(JSON.stringify(result), /private-id/);
});

test("production JSON commands scan logs and reuse the metadata cache", (t) => {
  const home = temporaryHome(t);
  const root = join(home, "sessions");
  mkdirSync(root);
  writeFileSync(join(root, "rollout-test.jsonl"), [
    { type: "session_meta", payload: { id: "test-session", cwd: "/work/project", prompt: "private prompt" } },
    { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
    { timestamp: "2026-09-24T12:00:00Z", type: "event_msg", payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20 },
    } } },
  ].map((row) => JSON.stringify(row)).join("\n"));
  const command = jsonAgentCommand({ agentId: "codex", roots: [root], cachePath: join(home, "cache.json"), sinceDay: "2026-09-01" });
  const first = scan(run(command, home));
  assert.equal(first.failureCount, 0);
  assert.equal(first.changedFileCount, 1);
  assert.equal(first.rows.length, 1);
  assert.equal(first.rows[0].day, "2026-09-24");
  assert.equal(first.rows[0].uncachedInputTokens, 40);
  assert.equal(first.rows[0].cachedInputTokens, 60);
  assert.equal(first.rows[0].outputTokens, 20);
  assert.doesNotMatch(JSON.stringify(first), /private prompt/);
  const cached = scan(run(command, home));
  assert.equal(cached.reusedFileCount, 1);
  assert.deepEqual(cached.rows, first.rows);
});

test("production Pi scan uses the active enrolled machine's bridge and counts adopted sessions once", async (t) => {
  const { default: host } = await import("../dist/host.js");
  const home = temporaryHome(t);
  const plugins = join(home, ".bb-machines", "user's machine", "plugins");
  const legacy = join(home, ".bb", "pi-bridge-sessions");
  const bridge = join(plugins, "provider-pi", "bridge-data", "sessions");
  const other = join(home, ".bb-machines", "other", "plugins", "provider-pi", "bridge-data", "sessions");
  for (const dir of [legacy, bridge, other]) mkdirSync(dir, { recursive: true });
  const message = input => JSON.stringify({ type: "message", timestamp: "2026-09-24T12:00:00Z",
    message: { role: "assistant", provider: "test", model: "test", usage: { input } } });
  writeFileSync(join(legacy, "thread.jsonl"), message(200));
  writeFileSync(join(bridge, "thread.jsonl"), [message(200), message(50)].join("\n"));
  writeFileSync(join(bridge, "fresh.jsonl"), message(10));
  writeFileSync(join(other, "unrelated.jsonl"), message(500));
  const roots = jsonAgentRoots(home, "pi", { piSessionRoots: "", primeSessionRoots: "" });
  const command = jsonAgentCommand({ agentId: "pi", roots, cachePath: join(home, "pi.json"), sinceDay: "2026-09-01" });
  const result = await host.handlers.run({ command }, {
    experimental_paths: { dataDir: join(plugins, "usage", "host-data"), tempDir: home }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(result.exitCode, 0);
  const usage = scan(result.output);
  assert.equal(usage.failureCount, 0);
  assert.equal(usage.fileCount, 2);
  assert.equal(usage.rows[0].uncachedInputTokens, 260);
  assert.ok(!readFileSync(join(home, "pi.json"), "utf8").includes(home));

  // Two daemons can share HOME and therefore the same Pi cache. A partial
  // scan on the second daemon must never recover the first daemon's files.
  const standard = join(home, ".pi", "agent", "sessions");
  mkdirSync(dirname(standard), { recursive: true });
  symlinkSync(standard, standard);
  const otherDataDir = join(home, ".bb-machines", "other", "plugins", "usage", "host-data");
  const second = await host.handlers.run({ command }, {
    experimental_paths: { dataDir: otherDataDir, tempDir: home }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(second.exitCode, 0);
  const partial = scan(second.output);
  assert.equal(partial.failureCount, 1);
  // The shared legacy file (200) plus the second machine's own file (500).
  assert.equal(partial.rows[0].uncachedInputTokens, 700);
});

test("production JSON commands accept absent roots for every JSON agent", (t) => {
  const home = temporaryHome(t);
  for (const agentId of ["codex", "claude", "copilot", "dsh", "fx", "grok", "pi", "prime", "antigravity", "thaura"]) {
    const result = scan(run(jsonAgentCommand({
      agentId, roots: [join(home, "absent")], cachePath: join(home, `${agentId}.json`), sinceDay: "2026-09-01",
    }), home));
    assert.equal(result.agentId, agentId);
    assert.equal(result.failureCount, 0);
    assert.deepEqual(result.rows, []);
  }
});

test("production Copilot collection needs no CLI binary or configuration", (t) => {
  const home = temporaryHome(t);
  const bin = join(home, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  // The generated command gets only Node on PATH: there is no Copilot CLI,
  // package manager, credential helper, or configuration in this fixture.
  const env = { ...process.env, HOME: home, PATH: bin, NODE_OPTIONS: "", TZ: "UTC" };
  execFileSync("/bin/sh", ["-c", "if command -v copilot >/dev/null 2>&1; then exit 1; fi"], { env });
  const root = join(home, ".copilot/session-state");
  const command = jsonAgentCommand({ agentId: "copilot", roots: [root], cachePath: join(home, "cache/copilot.json"), sinceDay: "2026-09-01" });
  const collect = () => scan(execFileSync("/bin/sh", ["-c", command], {
    env, encoding: "utf8", timeout: 15_000, maxBuffer: 2 * 1024 * 1024,
  }));
  for (const createEmptyRoot of [false, true]) {
    if (createEmptyRoot) mkdirSync(root, { recursive: true });
    const result = collect();
    assert.equal(result.failureCount, 0);
    assert.equal(result.error, null);
    assert.equal(result.fileCount, 0);
    assert.deepEqual(result.rows, []);
  }
  // Retained history also remains readable after the CLI is uninstalled.
  writeFileSync(join(root, "events.jsonl"), JSON.stringify({
    type: "session.shutdown", id: "finished-session", timestamp: "2026-09-24T12:00:00Z",
    data: { modelMetrics: { "unknown-model": { usage: {
      inputTokens: 100, cacheReadTokens: 60, cacheWriteTokens: 5, outputTokens: 20,
    } } } },
  }));
  const historical = collect();
  assert.equal(historical.failureCount, 0);
  assert.equal(historical.rows.length, 1);
  assert.equal(historical.rows[0].uncachedInputTokens, 35);
  assert.equal(historical.rows[0].cachedInputTokens, 60);
  assert.equal(historical.rows[0].cacheWriteTokens, 5);
  assert.equal(historical.rows[0].outputTokens, 20);
});

test("production Devin command queries a real SQLite fixture", (t) => {
  const home = temporaryHome(t);
  assert.deepEqual(scan(run(devinCommand(home), home)).rows, []);
  const dbPath = join(home, ".local/share/devin/cli/sessions.db");
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, model TEXT, metadata TEXT);
      CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, node_id INTEGER, chat_message TEXT, created_at INTEGER, metadata TEXT);`);
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run("session-1", "/work/project", "swe-2-max", null);
    db.prepare("INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)").run(
      "session-1", 1, JSON.stringify({ role: "assistant", content: "private message", metadata: {
        request_id: "request-1", created_at: new Date().toISOString(),
        metrics: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 60, cache_creation_tokens: 5 },
      } }), Math.floor(Date.now() / 1000),
    );
  } finally { db.close(); }
  const result = scan(run(devinCommand(home), home));
  assert.equal(result.failureCount, 0);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].uncachedInputTokens, 100);
  assert.equal(result.rows[0].cachedInputTokens, 60);
  assert.equal(result.rows[0].cacheWriteTokens, 5);
  assert.equal(result.rows[0].outputTokens, 20);
  assert.doesNotMatch(JSON.stringify(result), /private message/);
});

test("production Kilo Code command queries its local session database", (t) => {
  const home = temporaryHome(t);
  // No database yet: an empty, non-failing scan rather than a sync error.
  assert.deepEqual(scan(run(kilocodeCommand(home), home)).rows, []);
  const dbPath = join(home, ".local/share/kilo/kilo.db");
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, model TEXT, cost REAL,
      tokens_input INTEGER, tokens_output INTEGER, time_created INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);`);
    const now = Date.now();
    // Lifetime counters and the current session model are derived/mutable;
    // only the persisted steps are usage.
    db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "ses", "/work/project", JSON.stringify({ id: "later-model", providerID: "kilo" }), 99, 99999, 99999, now - 90 * 86_400_000,
    );
    db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("msg", "ses", now, JSON.stringify({
      role: "assistant", modelID: "kilo-auto/free", providerID: "kilo", cost: 99, time: { created: now },
    }));
    const step = (id, cost, input, output, reasoning, read, write) => db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run(
      id, "msg", "ses", now, JSON.stringify({ type: "step-finish", reason: "stop", time: { start: now - 1, end: now, elapsed: 1 },
        cost, tokens: { input, output, reasoning, cache: { read, write } } }),
    );
    step("prt-1", 0.42, 800, 350, 25, 400, 10);
    step("prt-2", 0, 100, 5, 0, 0, 0);
    db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("prt-3", "msg", "ses", now, JSON.stringify({ type: "text", text: "private message" }));
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("v2", "ses", "assistant", now, JSON.stringify({
      model: { id: "v2-model", providerID: "kilo" }, time: { created: now, completed: now }, cost: 0,
      tokens: { input: 30, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
    }));
  } finally { db.close(); }
  const result = scan(run(kilocodeCommand(home), home));
  assert.equal(result.agentId, "kilocode");
  assert.equal(result.failureCount, 0);
  assert.doesNotMatch(JSON.stringify(result), /private message/);
  const rows = result.rows.map(({ model, project, loggedCostUsd, uncachedInputTokens, cachedInputTokens, cacheWriteTokens, outputTokens }) =>
    [model, project, loggedCostUsd, uncachedInputTokens, cachedInputTokens, cacheWriteTokens, outputTokens]);
  // Kilo's step input is already uncached and reasoning counts as output; the
  // priced and unpriced steps stay in separate buckets.
  assert.deepEqual(rows, [
    ["kilo-auto/free", "project", null, 100, 0, 0, 5],
    ["kilo-auto/free", "project", 0.42, 800, 400, 10, 375],
    ["v2-model", "project", null, 30, 0, 0, 3],
  ]);
});

test("production Grok command normalizes billing without bundler helpers", async (t) => {
  const home = temporaryHome(t);
  const authPath = join(home, "auth.json");
  writeFileSync(authPath, JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "test-secret", user_id: "test-user", auth_mode: "oidc" } }));
  const preload = join(home, "fetch.cjs");
  writeFileSync(preload, `global.fetch = async () => new Response(JSON.stringify({
    config: { creditUsagePercent: 25, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' } }
  }));`);
  const warnings = [];
  const writes = [];
  await syncGrokLimits(
    { log: { warn: (message) => warnings.push(message) } },
    { prepare: () => ({ run: (...values) => writes.push(values) }) },
    { id: "test-host", name: "Test" }, AbortSignal.timeout(15_000),
    async (_bb, _machine, command) => run(command, home, { GROK_AUTH_PATH: authPath, NODE_OPTIONS: `--require=${preload}` }),
  );
  assert.deepEqual(warnings, []);
  assert.equal(writes.length, 1);
  const snapshot = JSON.parse(writes[0][2]);
  assert.deepEqual(snapshot.windows, [{ label: "Weekly credits", usedPercent: 25, resetsAt: null }]);
  assert.match(snapshot.accountIdentity, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(writes), /test-secret|test-user/);
});
