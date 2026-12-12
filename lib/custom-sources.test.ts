import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin, { rpcContract } from "../server";
import { customSourcesCli } from "./custom-sources-cli";
import { customUsageRecords } from "./custom-usage";
import { parseCustomEvents } from "./custom-usage-contract";
import { runCustomAdapter } from "./host-shell";
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resetPricingCatalog, setPricingCatalog } from "./pricing";

const source = { id: "example", name: "Example", machineId: "host-1", machineName: "Laptop", adapter: "/adapters/example.mjs" };
const event = (overrides = {}) => ({
  version: 1 as const, id: "session:request", timestamp: new Date().toISOString(),
  modelProviderId: "unknown-vendor", model: "unknown-model", project: "app",
  uncachedInputTokens: 60, cachedInputTokens: 40, cacheWriteTokens: 0, outputTokens: 20,
  ...overrides,
});
const parseCustomUsage = (output: string, input: typeof source) => customUsageRecords(parseCustomEvents(output), input);
const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0)) close(); resetPricingCatalog(); vi.restoreAllMocks(); });

async function setup() {
  const db = new Database(":memory:");
  closes.push(() => db.close());
  let cli: ReturnType<typeof customSourcesCli>;
  let handlers: { dashboard(): Promise<any>; sync(): unknown; agents(): Promise<any>; setAgentTracked(input: { id: string; enabled: boolean }): Promise<unknown>; setAgentLogo(input: { id: string; logo: string }): unknown };
  let service: { start(signal: AbortSignal): Promise<void> };
  let migrations = 0;
  let output = JSON.stringify(event());
  const response = () => ({ adapter: source.adapter, events: parseCustomEvents(output) });
  const collect = vi.fn(async (_method: string, args: any, _options: any): Promise<any> => ({ ...response(), adapter: args.adapter }));
  const machines = [
    { id: "host-1", name: "Laptop", status: "connected" },
    { id: "host-2", name: "Desktop", status: "connected" },
  ];
  const bb = {
    settings: { define: () => ({ get: async () => ({ piSessionRoots: "", primeSessionRoots: "" }) }) },
    storage: { database: () => db, migrate: (_db: unknown, statements: string[]) => {
      for (const sql of statements.slice(migrations)) db.exec(sql);
      migrations = statements.length;
    } },
    cli: { register: (registered: typeof cli) => { cli = registered; } },
    rpc: { register: (_contract: unknown, registered: typeof handlers) => { handlers = registered; } },
    sdk: { hosts: { list: vi.fn(async () => machines), directory: async () => ({ directory: "/home/user" }) } },
    hosts: { experimental_client: () => ({ call: collect }) },
    realtime: { publish: vi.fn() },
    background: { service: (_name: string, registered: typeof service) => { service = registered; } },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as BbPluginApi;
  await plugin(bb);
  async function run(command: string, options: string[] = [], id = "example", machine = "host-1", signal?: AbortSignal) {
    const result = await cli!.run(["source", command, ...(command === "list" ? [] : [id, "--machine", machine]), ...options, "--json"], { signal });
    return { ...result, data: JSON.parse(result.stdout || "null") };
  }
  const add = (options: string[] = [], machine = "host-1", id = "example") => run("add", ["--name", "Example", "--adapter", source.adapter, ...options], id, machine);
  const rows = () => db.prepare("SELECT * FROM usage_events ORDER BY event_key").all() as any[];
  return { db, bb, collect, machines, run, add, rows, response,
    setOutput: (text: string) => { output = text; },
    dashboard: () => handlers!.dashboard(), trigger: () => handlers!.sync(),
    settings: () => handlers!.agents(),
    handlers: () => handlers!,
    restart: () => plugin(bb),
  };
}

describe("custom adapter protocol", () => {
  it("uses the explicit event timezone and keeps unknown prices unknown", () => {
    const [row] = parseCustomUsage(JSON.stringify(event({ timestamp: "2026-01-02T00:30:00+14:00" })), source);
    expect(row.day).toBe("2026-01-02");
    expect(row.processedTokens).toBe(120);
    expect(row.pricingStatus).toBe("unknown");
    expect(parseCustomUsage(JSON.stringify(event({ project: "/home/user/private/project" })), source)[0].project).toBe("project");
  });
  it.each([
    { version: 2 }, { outputTokens: -1 }, { outputTokens: 0.5 }, { outputTokens: Number.MAX_SAFE_INTEGER },
    { timestamp: "2026-02-30T12:00:00Z" }, { timestamp: "2026-01-01" },
    { timestamp: "2099-01-01T00:00:00Z" }, { costUsd: -1 }, { prompt: "secret transcript" },
  ])("rejects invalid records without echoing content: %j", patch => {
    expect(() => parseCustomUsage(JSON.stringify(event(patch)), source)).toThrow(/Adapter line/);
    try { parseCustomUsage(JSON.stringify(event(patch)), source); } catch (error) {
      expect(String(error)).not.toContain("secret transcript");
    }
  });
  it("rejects duplicate identities and truncated batches", () => {
    const row = JSON.stringify(event());
    expect(() => parseCustomUsage(`${row}\n${row}`, source)).toThrow(/duplicate event ID/);
    expect(() => parseCustomUsage(`${row}\n{"private":"transcript`, source)).toThrow("Adapter line 2: invalid JSON.");
    expect(() => parseCustomUsage(" ".repeat(4 * 1024 * 1024 + 1), source)).toThrow(/exceeds/);
  });
  it("keeps prototype-like provider and model identifiers unpriced", () => {
    const [row] = parseCustomUsage(JSON.stringify(event({ modelProviderId: "constructor", model: "constructor" })), source);
    expect(row.pricingStatus).toBe("unknown");
    expect(row.modelProviderId).toBe("constructor");
    expect(parseCustomUsage(JSON.stringify(event({ modelProviderId: "thaura", model: "constructor" })), source)[0].pricingStatus).toBe("unknown");
  });
  it("advises preserving existing identities when the record limit is exceeded", () => {
    const output = Array.from({ length: 10_001 }, (_, id) => JSON.stringify(event({ id: String(id) }))).join("\n");
    expect(() => parseCustomEvents(output)).toThrow(/same record IDs/);
  });
});

describe("custom source CLI and real storage", () => {
  it("keeps gateway estimates consistent through import and later catalog repricing", async () => {
    const h = await setup();
    const catalog = (input: number) => ({ openai: { name: "OpenAI", models: {
      "gpt-5.6-sol": { id: "gpt-5.6-sol", cost: { input, output: 8 } },
    } } });
    setPricingCatalog(catalog(1), "gateway-one");
    h.setOutput(JSON.stringify(event({ modelProviderId: "cliproxy", model: "gpt-5.6-sol-high",
      uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 })));
    const added = await h.add();
    expect(added.data.sample[0]).toMatchObject({ costUsd: 1, pricingStatus: "models-dev-alias" });
    expect(h.rows()[0]).toMatchObject({ model_provider_id: "cliproxy", cost_usd: 1 });
    expect((await h.dashboard()).records[0]).toMatchObject({ costUsd: 1, unknownPricedTokens: 0 });
    h.setOutput("");
    setPricingCatalog(catalog(2), "gateway-two");
    await h.run("sync");
    expect((await h.dashboard()).records[0]).toMatchObject({ costUsd: 2, unknownPricedTokens: 0 });
  });
  it("reports only retained scan records after an expired correction", async () => {
    const h = await setup();
    await h.add();
    h.setOutput(JSON.stringify(event({ timestamp: "2020-01-01T00:00:00Z" })));
    expect((await h.run("test", ["--name", "Example", "--adapter", source.adapter])).data.recordCount).toBe(1);
    expect((await h.add()).data).toMatchObject({ recordCount: 0, processedTokens: 0, sample: [] });
    expect(h.rows()).toEqual([]);
    expect((await h.run("sync")).data).toEqual({ recordCount: 0, processedTokens: 0, sample: [] });
  });
  it("keeps settings and the dashboard usable when machine discovery fails", async () => {
    const h = await setup();
    vi.mocked(h.bb.sdk.hosts.list).mockRejectedValue(new Error("Host list unavailable"));
    expect((await h.settings()).agents.filter((agent: { enabled: boolean }) => agent.enabled)).toHaveLength(7);
    expect((await h.dashboard()).machines).toEqual([]);
  });
  it("collects built-ins on all machines before waiting on a custom adapter", async () => {
    const h = await setup();
    await h.add();
    const directory = vi.spyOn(h.bb.sdk.hosts, "directory").mockRejectedValue(new Error("No fixture logs"));
    let release!: (value: ReturnType<typeof h.response>) => void;
    h.collect.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    h.trigger();
    try {
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(directory.mock.calls.map(([input]) => input.hostId)).toEqual(["host-1", "host-2"]);
    } finally {
      release?.(h.response());
      await vi.waitFor(async () => expect((await h.dashboard()).sync.running).toBe(false));
    }
  });

  it("lists custom agents for the settings page, and pauses, resumes, and re-brands them", async () => {
    const h = await setup();
    const custom = async () => rpcContract.agents.output.parse(await h.settings()).agents.filter(agent => agent.kind === "custom");
    expect(await custom()).toEqual([]);
    await h.add(["--logo-url", "https://agent.example/logo.svg"]);
    expect(await custom()).toEqual([expect.objectContaining({
      id: "custom-example", name: "Example", enabled: true, status: "tracking",
      description: "Custom · Laptop", logoUrl: "https://agent.example/logo.svg", failedMachines: [],
    })]);
    const png = "data:image/png;base64,iVBORw0KGgo=";
    h.handlers().setAgentLogo({ id: "example", logo: png });
    expect((await custom())[0].logoUrl).toBe(png);
    expect((await h.dashboard()).agents).toContainEqual(expect.objectContaining({ id: "custom-example", logoUrl: png }));
    expect(() => rpcContract.setAgentLogo.input.parse({ id: "example", logo: "data:image/svg+xml;base64,PHN2Zz4=" })).toThrow();
    await h.handlers().setAgentTracked({ id: "custom-example", enabled: false });
    expect((await custom())[0]).toMatchObject({ enabled: false });
    await h.handlers().setAgentTracked({ id: "custom-example", enabled: true });
    await vi.waitFor(async () => expect((await custom())[0]).toMatchObject({ enabled: true, status: "tracking" }));
  });
  it("keeps a machine paused when the whole agent is stopped and resumed", async () => {
    const h = await setup();
    await h.add();
    const first = (await h.settings()).agents.find((agent: { id: string }) => agent.id === "custom-example");
    expect(first.machines).toMatchObject([{ id: "host-1", status: "ready", tokens30d: 120, lastSuccessAt: expect.any(String) }]);
    expect(first.newMachines).toEqual([{ id: "host-2", name: "Desktop" }]);
    await h.add([], "host-2");
    await h.run("disable", [], "example", "host-2");
    const toggle = (enabled: boolean) => h.handlers().setAgentTracked({ id: "custom-example", enabled });
    await toggle(false);
    expect((await h.dashboard()).agents).toContainEqual(expect.objectContaining({ id: "custom-example", status: "stopped" }));
    expect((await h.dashboard()).records).toHaveLength(2);
    await h.restart();
    h.collect.mockClear();
    await toggle(true);
    await vi.waitFor(() => expect(h.collect).toHaveBeenCalledTimes(1));
    expect(h.collect.mock.calls[0][2].hostId).toBe("host-1");
    expect((await h.run("list")).data).toContainEqual(expect.objectContaining({ machineId: "host-2", enabled: false }));
  });

  it("preserves per-request cost precision through storage, aggregation and repricing", async () => {
    const h = await setup();
    h.setOutput(Array.from({ length: 10_000 }, (_, i) => JSON.stringify(event({
      id: String(i), modelProviderId: "thaura", model: "thaura", costUsd: 0.0000004,
    }))).join("\n"));
    expect((await h.add()).exitCode).toBe(0);
    expect(h.rows()[0].logged_cost_usd).toBe(0.0000004);
    const total = () => (h.db.prepare("SELECT SUM(cost_usd) total FROM usage_events").get() as { total: number }).total;
    expect(total()).toBeCloseTo(0.004, 12);
    h.setOutput("");
    await h.run("sync");
    expect(total()).toBeCloseTo(0.004, 12);
    expect((await h.dashboard()).records[0].costUsd).toBeCloseTo(0.004, 12);
    setPricingCatalog({ vendor: { models: { tiny: { id: "tiny", cost: { input: 0.1, output: 0.1 } } } } }, "tiny");
    const [row] = parseCustomUsage(JSON.stringify(event({ modelProviderId: "vendor", model: "tiny", uncachedInputTokens: 1, cachedInputTokens: 0, outputTokens: 0 })), source);
    expect(row.costUsd).toBeCloseTo(0.0000001, 15);
  });
  it("rolls back a scan that would overflow retained totals and keeps the dashboard readable", async () => {
    const h = await setup();
    const batch = (prefix: string) => Array.from({ length: 1200 }, (_, i) => JSON.stringify(event({
      id: `${prefix}-${i}`, modelProviderId: "thaura", model: "thaura",
      uncachedInputTokens: 1e12, cachedInputTokens: 1e12, cacheWriteTokens: 1e12, outputTokens: 1e12,
    }))).join("\n");
    h.setOutput(batch("first"));
    expect((await h.add()).exitCode).toBe(0);
    h.setOutput(batch("second"));
    expect((await h.run("sync")).exitCode).toBe(1);
    expect(h.rows()).toHaveLength(1200);
    expect(rpcContract.dashboard.output.safeParse(await h.dashboard()).success).toBe(true);
  });
  it("queues add before host lookup so a later disable remains final, and refreshes machine names", async () => {
    const h = await setup();
    await h.add();
    let release!: (value: typeof h.machines) => void;
    vi.mocked(h.bb.sdk.hosts.list).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }) as any);
    const adding = h.add();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const disabling = h.run("disable");
    release(h.machines);
    expect((await adding).exitCode).toBe(0);
    expect((await disabling).exitCode).toBe(0);
    expect((await h.run("sync")).data).toMatchObject({ skipped: true });
    await h.add();
    h.machines[0].name = "Renamed laptop";
    await h.run("sync");
    expect((await h.run("list")).data[0].machineName).toBe("Renamed laptop");
    expect((await h.dashboard()).records[0].machineName).toBe("Renamed laptop");
  });
  it("does not queue a read-only candidate test ahead of disable", async () => {
    const h = await setup();
    await h.add();
    let release!: (value: ReturnType<typeof h.response>) => void;
    h.collect.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const testing = h.run("test", ["--name", "Candidate", "--adapter", "/candidate.mjs"]);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    try {
      await vi.waitFor(async () => expect((await h.run("disable")).exitCode).toBe(0));
    } finally { release(h.response()); }
    expect((await testing).exitCode).toBe(0);
    expect((await h.run("list")).data[0]).toMatchObject({ enabled: false, name: "Example" });
  });
  it("preserves health on caller cancellation but reports an adapter deadline", async () => {
    const h = await setup();
    await h.add();
    const before = (await h.run("list")).data;
    vi.mocked(h.bb.realtime.publish).mockClear();
    h.collect.mockImplementation((_method, _args, options) => new Promise((_, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    }));
    const caller = new AbortController();
    const cancelled = h.run("sync", [], "example", "host-1", caller.signal);
    await vi.waitFor(() => expect(h.collect).toHaveBeenCalledTimes(2));
    caller.abort(new Error("caller stopped"));
    expect((await cancelled).exitCode).toBe(1);
    expect((await h.run("list")).data).toEqual(before);
    expect(h.bb.realtime.publish).not.toHaveBeenCalled();
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const timedOut = h.run("sync");
    await vi.waitFor(() => expect(h.collect).toHaveBeenCalledTimes(3));
    deadline.abort(new DOMException("Adapter deadline", "TimeoutError"));
    expect((await timedOut).exitCode).toBe(1);
    expect((await h.run("list")).data[0]).toMatchObject({ status: "unavailable", error: "Adapter deadline" });
    expect(h.rows()).toHaveLength(1);
  });
  it("skips cancelled queued scans before host execution", async () => {
    const h = await setup();
    await h.add();
    let release!: (value: ReturnType<typeof h.response>) => void;
    h.collect.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = h.run("sync");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const caller = new AbortController();
    const queued = h.run("sync", [], "example", "host-1", caller.signal);
    caller.abort();
    release(h.response());
    expect((await first).exitCode).toBe(0);
    expect((await queued).exitCode).toBe(1);
    expect(h.collect).toHaveBeenCalledTimes(2);
    expect((await h.run("list")).data[0].status).toBe("ready");
  });
  it("uses the retention cutoff and reports no-data after pruning a stale-only scan", async () => {
    const h = await setup();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-01T20:00:00Z"));
      const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - 365);
      const day = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;
      h.setOutput(JSON.stringify(event({ timestamp: `${day}T12:00:00Z` })));
      await h.add();
      expect(h.collect.mock.calls[0][1].since).toBe(day);
      expect(h.rows()).toHaveLength(1);
      h.setOutput(JSON.stringify(event({ timestamp: "2020-01-01T00:00:00Z" })));
      await h.run("sync");
      expect((await h.run("list")).data[0]).toMatchObject({ status: "no-data", recordCount: 0 });
    } finally { vi.useRealTimers(); }
  });
  it("rejects aliases of a registered file and leaves the live adapter intact after a failed candidate", async () => {
    const h = await setup();
    const dir = mkdtempSync(join(tmpdir(), "usage-candidate-"));
    closes.push(() => rmSync(dir, { recursive: true, force: true }));
    const live = join(dir, "live.mjs"), alias = join(dir, "alias.mjs"), candidate = join(dir, "candidate.mjs");
    writeFileSync(live, `console.log(${JSON.stringify(JSON.stringify(event()))});`);
    symlinkSync(live, alias);
    writeFileSync(candidate, "console.log('invalid candidate');");
    h.collect.mockImplementation((_method, args, options) => runCustomAdapter(args.adapter, args.since, options.signal));
    const register = (path: string, id = "example", machine = "host-1") => h.run("add", ["--name", "Example", "--adapter", path], id, machine);
    expect((await register(live)).exitCode).toBe(0);
    expect((await register(`${dir}/./live.mjs`, "second")).exitCode).toBe(1);
    expect((await register(alias, "third")).exitCode).toBe(1);
    expect((await register(candidate)).exitCode).toBe(1);
    expect((await h.run("sync")).exitCode).toBe(0);
    expect(h.rows()).toHaveLength(1);
    expect((await register(live, "example", "host-2")).exitCode).toBe(0);
    expect(h.rows()).toHaveLength(2);
  });
  it("persists branding, returns it in the dashboard, and preserves it on ordinary updates", async () => {
    const h = await setup();
    const logo = "https://agent.example/logo.svg";
    expect((await h.add(["--logo-url", logo])).exitCode).toBe(0);
    expect((await h.run("list")).data[0].logoUrl).toBe(logo);
    expect((await h.dashboard()).agents).toContainEqual({ id: "custom-example", name: "Example", logoUrl: logo });
    await h.restart();
    await h.add();
    expect((await h.run("list")).data[0].logoUrl).toBe(logo);
    h.setOutput("not JSON");
    expect((await h.add(["--logo-url", "https://agent.example/new.svg"])).exitCode).toBe(1);
    expect((await h.run("list")).data[0].logoUrl).toBe(logo);
    h.setOutput(JSON.stringify(event()));
    await h.add(["--logo-url", ""]);
    expect((await h.run("list")).data[0].logoUrl).toBe("");
    expect((await h.dashboard()).agents).toContainEqual({ id: "custom-example", name: "Example" });
    expect(h.rows()).toHaveLength(1);
  });
  it.each(["http://agent.example/logo.png", "file:///logo.svg", "javascript:alert(1)", "data:image/svg+xml,test", "https://user:secret@agent.example/logo.png"])("rejects invalid logo URL before execution: %s", async logo => {
    const h = await setup();
    expect((await h.add(["--logo-url", logo])).exitCode).toBe(1);
    expect(h.collect).not.toHaveBeenCalled();
    expect((await h.run("list")).data).toEqual([]);
  });
  it("resolves shared branding by immutable machine ID and clears only the selected registration", async () => {
    const h = await setup();
    const first = "https://agent.example/one.svg", second = "https://agent.example/two.svg";
    await h.add(["--logo-url", second], "host-2");
    await h.add(["--logo-url", first], "host-1");
    const logo = async () => (await h.dashboard()).agents.find((agent: { id: string }) => agent.id === "custom-example").logoUrl;
    expect(await logo()).toBe(first);
    h.machines[0].name = "Z Laptop";
    await h.add();
    expect(await logo()).toBe(first);
    await h.add(["--logo-url", ""]);
    expect(await logo()).toBe(second);
    await h.add(["--logo-url", ""], "host-2");
    expect(await logo()).toBeUndefined();
  });
  it("tests without writes, adds immediately, and syncs twice without duplicate dashboard totals", async () => {
    const h = await setup();
    const preview = await h.run("test", ["--name", "Example", "--adapter", source.adapter]);
    expect(preview.exitCode).toBe(0);
    expect(preview.data).toMatchObject({ recordCount: 1, processedTokens: 120 });
    expect(h.rows()).toEqual([]);
    expect((await h.run("list")).data).toEqual([]);
    expect((await h.add()).exitCode).toBe(0);
    await h.run("sync");
    await h.run("sync");
    expect(h.rows()).toHaveLength(1);
    const dashboard = await h.dashboard();
    expect(dashboard.agents).toContainEqual({ id: "custom-example", name: "Example" });
    expect(dashboard.records).toContainEqual(expect.objectContaining({ agentId: "custom-example", processedTokens: 120 }));
    expect(h.collect).toHaveBeenCalledWith("custom", expect.objectContaining({ adapter: source.adapter, since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }), expect.objectContaining({ hostId: "host-1" }));
  });
  it("keeps recorded zero authoritative after repricing and allows downward corrections/removal of cost", async () => {
    const h = await setup();
    setPricingCatalog({ openai: { name: "OpenAI", models: { test: { id: "test", cost: { input: 10, output: 20, cache_read: 5, cache_write: 10 } } } } }, "test");
    h.setOutput(JSON.stringify(event({ modelProviderId: "openai", model: "test", costUsd: 0.02 })));
    await h.add();
    h.setOutput(JSON.stringify(event({ modelProviderId: "openai", model: "test", uncachedInputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 })));
    expect((await h.run("sync")).exitCode).toBe(0);
    expect(h.rows()[0]).toMatchObject({ processed_tokens: 0, cost_usd: 0, logged_cost_usd: 0, pricing_status: "logged" });
    h.setOutput(JSON.stringify(event({ outputTokens: 1, cachedInputTokens: 0, uncachedInputTokens: 1 })));
    await h.run("sync");
    expect(h.rows()[0]).toMatchObject({ processed_tokens: 2, logged_cost_usd: null, pricing_status: "unknown" });
  });
  it("preserves identities and old history through path edits, empty scans, disable and restart", async () => {
    const h = await setup();
    await h.add();
    const key = h.rows()[0].event_key;
    h.setOutput("");
    expect((await h.run("add", ["--name", "Renamed", "--adapter", "/new/path.mjs"])).exitCode).toBe(0);
    expect(h.rows()[0]).toMatchObject({ event_key: key, provider_name: "Renamed", processed_tokens: 120 });
    await h.run("disable");
    h.collect.mockClear();
    expect((await h.run("sync")).data).toMatchObject({ skipped: true });
    expect(h.collect).not.toHaveBeenCalled();
    await h.restart();
    expect((await h.run("list")).data[0]).toMatchObject({ enabled: false, status: "paused", recordCount: 1 });
    expect(h.rows()).toHaveLength(1);
    expect((await h.add()).exitCode).toBe(0);
    expect((await h.run("list")).data[0].enabled).toBe(true);
  });
  it("retains the previous configuration and events on invalid updates and scan failures", async () => {
    const h = await setup();
    await h.add();
    const before = h.rows();
    h.setOutput(JSON.stringify(event({ outputTokens: 999 })) + "\ninvalid secret log");
    expect((await h.run("add", ["--name", "Broken", "--adapter", "/broken.mjs"])).exitCode).not.toBe(0);
    expect((await h.run("list")).data[0]).toMatchObject({ name: "Example", adapter: source.adapter, status: "ready" });
    expect((await h.run("sync")).exitCode).not.toBe(0);
    expect(h.rows()).toEqual(before);
    expect((await h.run("list")).data[0]).toMatchObject({ status: "unavailable", lastSuccessAt: expect.any(String) });
  });
  it("rolls back registration if storage fails after a valid candidate scan", async () => {
    const h = await setup();
    await h.add();
    h.db.exec("CREATE TRIGGER reject_import BEFORE INSERT ON usage_events BEGIN SELECT RAISE(ABORT, 'storage failed'); END");
    const before = h.rows();
    expect((await h.run("add", ["--name", "Changed", "--adapter", "/new.mjs"])).exitCode).not.toBe(0);
    expect((await h.run("list")).data[0]).toMatchObject({ name: "Example", adapter: source.adapter });
    expect(h.rows()).toEqual(before);
  });
  it("isolates host identities and never falls back from an unknown/offline host", async () => {
    const h = await setup();
    await h.add();
    await h.add([], "host-2");
    expect(h.rows()).toHaveLength(2);
    expect(new Set(h.rows().map(row => row.event_key)).size).toBe(2);
    h.collect.mockClear();
    expect((await h.add([], "unknown")).exitCode).not.toBe(0);
    h.machines[1].status = "disconnected";
    expect((await h.add([], "host-2")).exitCode).not.toBe(0);
    expect(h.collect).not.toHaveBeenCalled();
  });
  it("rejects accidental duplicate adapter registrations on the same host", async () => {
    const h = await setup();
    await h.add();
    expect((await h.add([], "host-1", "duplicate")).exitCode).not.toBe(0);
    expect((await h.run("list")).data).toHaveLength(1);
  });
  it("serializes a running scan with disable, then prevents further imports", async () => {
    const h = await setup();
    await h.add();
    let release!: (value: ReturnType<typeof h.response>) => void;
    h.collect.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const scan = h.run("sync");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const disabled = h.run("disable");
    release({ ...h.response(), events: [event({ outputTokens: 10 })] });
    await Promise.all([scan, disabled]);
    expect((await h.run("list")).data[0]).toMatchObject({ enabled: false, status: "paused" });
    const count = h.collect.mock.calls.length;
    await h.run("sync");
    expect(h.collect).toHaveBeenCalledTimes(count);
  });
  it("enforces capacity when two different sources finish registration concurrently", async () => {
    const h = await setup();
    const insert = h.db.prepare("INSERT INTO custom_usage_sources (id,machine_id,machine_name,name,adapter,enabled) VALUES (?, 'host-1', 'Laptop', 'Existing', ?, 1)");
    for (let i = 0; i < 99; i++) insert.run(`existing-${i}`, `/existing-${i}.mjs`);
    const releases: Array<(value: ReturnType<typeof h.response>) => void> = [];
    h.collect.mockImplementation(() => new Promise(resolve => { releases.push(resolve); }));
    const first = h.run("add", ["--name", "One", "--adapter", "/one.mjs"], "one");
    const second = h.run("add", ["--name", "Two", "--adapter", "/two.mjs"], "two");
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases.forEach(resolve => resolve(h.response()));
    const results = await Promise.all([first, second]);
    expect(results.map(result => result.exitCode).sort()).toEqual([0, 1]);
    expect((await h.run("list")).data).toHaveLength(100);
  });
  it("includes registered sources in the dashboard's regular/manual sync path", async () => {
    const h = await setup();
    await h.add();
    h.setOutput(JSON.stringify(event({ outputTokens: 123 })));
    h.trigger();
    await vi.waitFor(() => expect(h.rows()[0]?.output_tokens).toBe(123));
    await vi.waitFor(async () => expect((await h.dashboard()).sync.running).toBe(false));
  });
  it("keeps disabled custom history and machine names after a host is unenrolled", async () => {
    const h = await setup();
    await h.add();
    await h.run("disable");
    h.machines.splice(0, 1);
    h.trigger();
    await vi.waitFor(async () => expect((await h.dashboard()).sync.running).toBe(false));
    expect(h.rows()).toHaveLength(1);
    expect((await h.run("list")).data[0]).toMatchObject({ status: "paused", recordCount: 1 });
    expect((await h.dashboard()).records[0]).toMatchObject({ machineName: "Laptop", processedTokens: 120 });
  });
});
