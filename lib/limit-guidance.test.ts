import { describe, expect, it } from "vitest";
import { DEFAULT_LIMIT_FILTERS, filterLimits, limitHint, recordQuotaSamples, suggestedLimit, suggestedAlternative, unusedWindowSummary, type QuotaHistory } from "./limit-guidance";
import { isLimitVisibleOnMachine, type UnifiedProviderLimit } from "./provider-limits";

const now = Date.parse("2026-12-01T12:00:00Z");
const hour = 3_600_000;
const iso = (time: number) => new Date(time).toISOString();
function account(id = "a", used = 25, hours = 16, overrides: Partial<UnifiedProviderLimit> = {}): UnifiedProviderLimit {
  return { id, providerId: "codex", providerName: "Codex", accountEmail: "person@example.com", planLabel: "Pro",
    windows: [{ label: "Weekly", usedPercent: used, resetsAt: iso(now + hours * hour) }], status: "ok", error: null,
    lastUpdatedAt: null, machines: [], ...overrides };
}
function historyFor(limit: UnifiedProviderLimit, before: number, start = now - hour) {
  const initial = { ...limit, windows: limit.windows.map((w) => ({ ...w, usedPercent: before })) };
  return recordQuotaSamples(recordQuotaSamples({}, [initial], start), [limit], now);
}

describe("quota guidance", () => {
  it("interprets underused capacity and omits a helper when there is no actionable conclusion", () => {
    expect(limitHint(account(), {}, now)).toEqual({ kind: "unused", title: "Good to use now", note: "75% left, resets in 16h" });
    expect(limitHint(account("a", 20, 72), {}, now)).toBeNull();
  });
  it("forecasts from increasing observations and names the limiting window", () => {
    const a = account("a", 60);
    expect(limitHint(a, historyFor(a, 40), now)).toEqual({ kind: "low", title: "May run out before reset", note: "~2h left at this pace" });
  });
  it("requires 30 minutes, positive change, and recent samples", () => {
    const a = account("a", 60);
    expect(limitHint(a, historyFor(a, 40, now - 29 * 60_000), now)).toBeNull();
    expect(limitHint(a, historyFor(a, 60), now)).toBeNull();
    expect(limitHint(a, historyFor(a, 40), now + 11 * 60_000)).toBeNull();
  });
  it("only says on track when every window has a supported estimate", () => {
    const a = account("a", 60, 2);
    expect(limitHint(a, historyFor(a, 55), now)?.kind).toBe("steady");
    const more = { ...a, windows: [...a.windows, { label: "Monthly", usedPercent: 60, resetsAt: iso(now + 20 * hour) }] };
    expect(limitHint(more, historyFor(a, 55), now)).toBeNull();
  });
  it("names the window only when a card shows more than one", () => {
    const a = account("a", 92);
    a.windows.push({ label: "5 hours", usedPercent: 10, resetsAt: iso(now + hour) });
    expect(limitHint(a, {}, now)).toEqual({ kind: "low", title: "Running low", note: "Weekly: 8% left, resets in 16h" });
    const b = account("b", 30, 40);
    b.windows.push({ label: "5 hours", usedPercent: 27, resetsAt: iso(now + 41 * 60_000) });
    expect(limitHint(b, {}, now)).toEqual({ kind: "unused", title: "Good to use now", note: "5 hours: 73% left, resets in 41m" });
    expect(unusedWindowSummary(b, now)).toBe("5 hours: 73% left, resets in 41m");
  });
  it("does not recommend an account whose other window is exhausted or running low", () => {
    for (const used of [80, 100]) {
      const a = account();
      a.windows.push({ label: "5 hours", usedPercent: used, resetsAt: iso(now + hour) });
      expect(limitHint(a, {}, now)?.kind).toBe("low");
      expect(suggestedLimit([a], {}, now)).toBeNull();
    }
  });
  it("suppresses advice for errors, partial errors, disabled accounts and failed requests", () => {
    for (const a of [account("a", 25, 16, { status: "error" }), account("a", 25, 16, { error: "Partial failure" }),
      account("a", 25, 16, { poolAccount: { id: "a", label: "Work", status: "disabled", emptyMessage: "" } })]) {
      expect(limitHint(a, {}, now)).toBeNull();
      expect(suggestedLimit([a], {}, now)).toBeNull();
    }
    expect(limitHint(account(), {}, now, true)).toBeNull();
    expect(suggestedLimit([account()], {}, now, true)).toBeNull();
  });
  it("never treats a due or unknown reset as room to use", () => {
    for (const resetsAt of [null, "invalid", iso(now)]) {
      const a = account(); a.windows[0]!.resetsAt = resetsAt;
      expect(suggestedLimit([a], {}, now)).toBeNull();
      expect(limitHint(a, {}, now)?.kind).not.toBe("unused");
    }
    const a = account(); a.windows.push({ label: "5 hours", usedPercent: 0, resetsAt: iso(now) });
    expect(limitHint(a, {}, now)?.kind).toBe("unknown");
  });
  it("keeps reset-credit expiry distinct from quota reset", () => {
    const a = account("a", 25, 16, { resetCredits: { availableCount: 1, credits: [{ expiresAt: iso(now + 72 * hour) }] } });
    expect(limitHint(a, {}, now)).toEqual({ kind: "reset", title: "Reset credit expires soon", note: "1 available, expires in 3d" });
    expect(limitHint(a, {}, now + 73 * hour)).toBeNull();
  });
  it("withholds useful-capacity advice from old successful snapshots", () => {
    const a = account("old", 20, 2, { lastUpdatedAt: iso(now - hour) });
    expect(limitHint(a, {}, now)?.kind).toBe("unknown");
    expect(suggestedLimit([a], {}, now)).toBeNull();
    expect(filterLimits([a], { ...DEFAULT_LIMIT_FILTERS, status: "available" }, {}, now)).toEqual([]);
  });
  it("does not forecast metered spend or unknown reset windows", () => {
    const a = account("a", 60); a.windows[0]!.cost = { usedUsdCents: 6000, limitUsdCents: 10000 };
    expect(limitHint(a, historyFor(a, 40), now)).toBeNull();
  });
  it("adds an action to low and exhausted allowances without repeating the reset date", () => {
    expect(limitHint(account("low", 92), {}, now)).toEqual({ kind: "low", title: "Running low", note: "8% left, resets in 16h" });
    expect(limitHint(account("full", 100), {}, now)).toEqual({ kind: "low", title: "Limit reached", note: "Resets in 16h" });
  });
  it("does not show filler for a middle-of-window reading or a missing reset time", () => {
    expect(limitHint(account("new", 60, 72), {}, now)).toBeNull();
    const unknown = account("unknown", 20);
    unknown.windows[0]!.resetsAt = null;
    expect(limitHint(unknown, {}, now)).toBeNull();
  });
  it("qualifies the next known expiry when several credits are reported", () => {
    const a = account("credits", 25, 16, { resetCredits: { availableCount: 2, credits: [{ expiresAt: iso(now + 48 * hour) }] } });
    expect(limitHint(a, {}, now)).toEqual({ kind: "reset", title: "Reset credits expire soon", note: "2 available, next expires in 2d" });
  });
  it("compares with a later usable account, preferring the same provider", () => {
    const selected = account("first", 25, 2);
    const sameProvider = account("same", 20, 72);
    const otherProvider = account("other", 20, 24, { providerId: "claude", providerName: "Claude Code" });
    expect(suggestedAlternative(selected, [selected, otherProvider, sameProvider], {}, now)?.id).toBe("same");
    expect(suggestedAlternative(selected, [selected, otherProvider], {}, now)?.id).toBe("other");
    expect(suggestedAlternative(selected, [selected], {}, now)).toBeNull();
    expect(suggestedAlternative(selected, [account("earlier", 20, 1)], {}, now)).toBeNull();
  });
  it("excludes stale, exhausted, disabled, unknown and fast-depleting comparison accounts", () => {
    const selected = account("first", 25, 2);
    const fast = account("fast", 60, 72);
    const unknown = account("unknown", 20, 48); unknown.windows[0]!.resetsAt = null;
    const candidates = [
      account("old", 20, 48, { lastUpdatedAt: iso(now - hour) }),
      account("full", 100, 48),
      account("disabled", 20, 48, { poolAccount: { id: "d", label: "Backup", status: "disabled", emptyMessage: "" } }),
      account("error", 20, 48, { error: "Partial failure" }), unknown, fast,
    ];
    expect(suggestedAlternative(selected, candidates, historyFor(fast, 40), now)).toBeNull();
  });
  it("ranks by the underused window rather than another busy window", () => {
    const busy = account("busy", 25, 12);
    busy.windows.push({ label: "5 hours", usedPercent: 70, resetsAt: iso(now + hour) });
    const sooner = account("sooner", 25, 8);
    expect(suggestedLimit([busy, sooner], {}, now)?.id).toBe("sooner");
  });
  it("ranks the earliest usable reset within the filtered accounts", () => {
    const first = account("first", 25, 2); const later = account("later", 10, 72);
    expect(suggestedLimit([later, first], {}, now)?.id).toBe("first");
    expect(suggestedLimit([later], {}, now)).toBeNull();
  });
});

describe("quota observation lifecycle", () => {
  it("clears history after a redeemed credit or reset cycle change", () => {
    const a = account("a", 60); const previous = historyFor(a, 40);
    const redeemed = account("a", 10);
    expect(Object.values(recordQuotaSamples(previous, [redeemed], now + 60_000))[0]).toHaveLength(1);
    const nextCycle = account("a", 60, 48);
    expect(Object.values(recordQuotaSamples(previous, [nextCycle], now + 60_000))[0]).toHaveLength(1);
    expect(recordQuotaSamples(previous, [{ ...a, status: "error" }], now + 60_000)).toEqual({});
  });
  it("does not turn repeated cached timestamps into observations", () => {
    const a = account("a", 60, 16, { lastUpdatedAt: iso(now) });
    const first = recordQuotaSamples({}, [a], now);
    expect(recordQuotaSamples(first, [a], now + 5 * 60_000)).toEqual(first);
    expect(recordQuotaSamples(first, [a], now + 11 * 60_000)).toEqual({});
    expect(recordQuotaSamples({}, [{ ...a, lastUpdatedAt: "bad" }], now)).toEqual({});
  });
  it("bounds frequent observations and removes disappeared accounts", () => {
    let history: QuotaHistory = {};
    for (let i = 0; i < 1000; i++) history = recordQuotaSamples(history, [account()], now + i * 1000);
    expect(Object.values(history)[0]!.length).toBeLessThanOrEqual(361);
    expect(Object.values(history)[0]![0]!.at).toBe(now);
    expect(Object.values(history)[0]!.length).toBeGreaterThan(10);
    expect(recordQuotaSamples(history, [], now)).toEqual({});
  });
});

describe("subscription filters", () => {
  const pool = account("pool", 25, 16, { poolAccount: { id: "pool", label: "Work", status: "ready", emptyMessage: "" } });
  const local = account("local", 85, 2, { providerId: "claude", providerName: "Claude Code", machines: [{ machineId: "linux", machineName: "Fedora", agents: [], windows: [], status: "ok", error: null, lastUpdatedAt: null }] });
  const error = account("error", 0, 1, { error: "Authentication failed", status: "error" });
  const limits = [pool, local, error];
  it("combines source, provider, search and status", () => {
    expect(filterLimits(limits, { provider: "claude", source: "machine", query: "fedora", status: "low" }, {}, now).map((l) => l.id)).toEqual(["local"]);
    expect(filterLimits(limits, { ...DEFAULT_LIMIT_FILTERS, source: "pool", status: "unused" }, {}, now)).toEqual([pool]);
    expect(filterLimits(limits, { ...DEFAULT_LIMIT_FILTERS, status: "attention" }, {}, now)).toEqual([error]);
    expect(filterLimits(limits, { ...DEFAULT_LIMIT_FILTERS, query: "no match" }, {}, now)).toEqual([]);
    expect(filterLimits(limits, DEFAULT_LIMIT_FILTERS, {}, now)).toEqual(limits);
  });
  it("uses masked text for search and preserves shared-pool machine visibility", () => {
    expect(filterLimits(limits, { ...DEFAULT_LIMIT_FILTERS, query: "person@example.com" }, {}, now)).toEqual([]);
    expect(isLimitVisibleOnMachine(pool, "another-machine")).toBe(true);
    expect(isLimitVisibleOnMachine(local, "another-machine")).toBe(false);
  });
  it("never calls stale or exhausted accounts available", () => {
    expect(filterLimits(limits, { ...DEFAULT_LIMIT_FILTERS, status: "available" }, {}, now, true)).toEqual([]);
    expect(filterLimits([account("full", 100)], { ...DEFAULT_LIMIT_FILTERS, status: "available" }, {}, now)).toEqual([]);
  });
});
