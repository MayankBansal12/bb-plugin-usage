import { limitAccountLabel } from "./limit-card";
import { clampPercent, maskEmailAddresses, type UnifiedProviderLimit } from "./provider-limits";
import { resetCreditExpiry } from "./provider-resets";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export type QuotaSample = { at: number; used: number };
export type QuotaHistory = Record<string, QuotaSample[]>;
export type LimitHint = { kind: "low" | "unused" | "steady" | "reset" | "unknown"; title: string; note?: string };
export type LimitFilters = { provider: string; source: string; status: string; query: string };
export const DEFAULT_LIMIT_FILTERS: LimitFilters = { provider: "all", source: "all", status: "all", query: "" };

function sampleKey(limit: UnifiedProviderLimit, window: UnifiedProviderLimit["windows"][number]) {
  return JSON.stringify([limit.id, window.label, window.resetsAt]);
}

function healthy(limit: UnifiedProviderLimit) {
  return limit.status === "ok" && !limit.error && (!limit.poolAccount || limit.poolAccount.status === "ready");
}

function oldSnapshot(limit: UnifiedProviderLimit, now: number) {
  if (!limit.lastUpdatedAt) return false;
  const at = Date.parse(limit.lastUpdatedAt);
  return !Number.isFinite(at) || at > now || now - at > 10 * MINUTE;
}

function activeWindows(limit: UnifiedProviderLimit, now: number) {
  return limit.windows.filter((window) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0
    && (!window.resetsAt || Date.parse(window.resetsAt) > now));
}

// Session-only observations: no token-to-quota conversion, storage, or AI calls.
// A new reset cycle, a redeemed credit, or a failed read discards the old pace.
export function recordQuotaSamples(previous: QuotaHistory, limits: UnifiedProviderLimit[], now: number): QuotaHistory {
  const next: QuotaHistory = {};
  for (const limit of limits) {
    if (!healthy(limit)) continue;
    // Pool snapshots can be cached. Do not count repeated reads as fresh observations.
    const observed = limit.lastUpdatedAt ? Date.parse(limit.lastUpdatedAt) : now;
    if (!Number.isFinite(observed) || observed > now || now - observed > 10 * MINUTE) continue;
    for (const window of activeWindows(limit, now)) {
      if (!window.resetsAt || window.cost) continue;
      const key = sampleKey(limit, window);
      const used = clampPercent(window.usedPercent);
      let samples = (previous[key] ?? []).filter((sample) => observed - sample.at <= 6 * HOUR);
      const last = samples.at(-1);
      if (last && observed <= last.at) { next[key] = samples; continue; }
      if (last && used < last.used) samples = [];
      // Preserve the baseline when refreshes arrive more than once a minute.
      else if (last && observed - last.at < MINUTE) { next[key] = samples; continue; }
      next[key] = [...samples, { at: observed, used }].slice(-361);
    }
  }
  return next;
}

function duration(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `${Math.ceil(minutes / 1440)}d`;
}

function pace(limit: UnifiedProviderLimit, window: UnifiedProviderLimit["windows"][number], history: QuotaHistory, now: number) {
  const samples = history[sampleKey(limit, window)];
  const first = samples?.[0];
  const last = samples?.at(-1);
  if (!first || !last || !window.resetsAt || window.cost || last.used !== clampPercent(window.usedPercent)
    || last.at > now || now - last.at > 10 * MINUTE || last.at - first.at < 30 * MINUTE || last.used - first.used < 1) return null;
  const rate = (last.used - first.used) / (last.at - first.at);
  const runsOutAt = last.at + (100 - last.used) / rate;
  return { runsOutAt, beforeReset: runsOutAt < Date.parse(window.resetsAt) };
}

// Each hint is a short verdict plus the one fact behind it. The bars already
// show usage and reset times, so a hint appears only when it adds a decision.
// Name the window only when the card shows more than one.
function windowFacts(limit: UnifiedProviderLimit, window: UnifiedProviderLimit["windows"][number], now: number) {
  const left = Math.round(100 - clampPercent(window.usedPercent));
  const reset = window.resetsAt ? duration(Date.parse(window.resetsAt) - now) : null;
  const fact = (text: string) => limit.windows.length > 1 ? `${window.label}: ${text}` : text[0]!.toUpperCase() + text.slice(1);
  return { left, reset, fact };
}

export function limitHint(limit: UnifiedProviderLimit, history: QuotaHistory, now: number, stale = false): LimitHint | null {
  if (stale || !healthy(limit)) return null;
  const outdated: LimitHint = { kind: "unknown", title: "May be out of date", note: "Refresh to see current usage" };
  if (oldSnapshot(limit, now)) return outdated;
  const windows = activeWindows(limit, now);
  if (!windows.length) return null;
  if (windows.length !== limit.windows.length) return outdated;
  const highest = windows.reduce((a, b) => a.usedPercent >= b.usedPercent ? a : b);
  const projected = windows.flatMap((window) => {
    const estimate = pace(limit, window, history, now);
    return estimate ? [{ window, ...estimate }] : [];
  });
  const risk = projected.filter((estimate) => estimate.beforeReset).sort((a, b) => a.runsOutAt - b.runsOutAt)[0];
  if (highest.usedPercent >= 100) {
    const { reset, fact } = windowFacts(limit, highest, now);
    return { kind: "low", title: "Limit reached", ...(reset ? { note: fact(`resets in ${reset}`) } : {}) };
  }
  if (risk) {
    const { fact } = windowFacts(limit, risk.window, now);
    const left = risk.runsOutAt <= now ? "nearly used up" : `~${duration(risk.runsOutAt - now)} left at this pace`;
    return { kind: "low", title: "May run out before reset", note: fact(left) };
  }
  if (highest.usedPercent >= 80) {
    const { left, reset, fact } = windowFacts(limit, highest, now);
    return { kind: "low", title: "Running low", note: fact(`${left}% left${reset ? `, resets in ${reset}` : ""}`) };
  }
  const credits = limit.resetCredits && resetCreditExpiry(limit.resetCredits, now);
  if (credits?.expiresAt && Date.parse(credits.expiresAt) - now <= 3 * DAY) return {
    kind: "reset",
    title: credits.count === 1 ? "Reset credit expires soon" : "Reset credits expire soon",
    note: `${credits.count} available, ${credits.count === 1 ? "expires" : "next expires"} in ${duration(Date.parse(credits.expiresAt) - now)}`,
  };
  const unused = firstUnusedWindow(limit, now);
  if (unused) {
    const { left, reset, fact } = windowFacts(limit, unused, now);
    return { kind: "unused", title: "Good to use now", note: fact(`${left}% left, resets in ${reset}`) };
  }
  if (projected.length === windows.length && projected.every((estimate) => !estimate.beforeReset)) {
    return { kind: "steady", title: "On pace to last until reset" };
  }
  return null;
}

// The window whose unused allowance is lost soonest: at most half used and
// resetting within a day.
export function firstUnusedWindow(limit: UnifiedProviderLimit, now: number) {
  return activeWindows(limit, now).filter((window) => window.resetsAt && Date.parse(window.resetsAt) - now <= DAY && window.usedPercent <= 50)
    .sort((a, b) => Date.parse(a.resetsAt!) - Date.parse(b.resetsAt!))[0] ?? null;
}

export function unusedWindowSummary(limit: UnifiedProviderLimit, now: number) {
  const window = firstUnusedWindow(limit, now);
  if (!window) return null;
  const { left, reset, fact } = windowFacts(limit, window, now);
  return fact(`${left}% left, resets in ${reset}`);
}

export function limitNeedsAttention(limit: UnifiedProviderLimit, now: number, stale = false) {
  return stale || oldSnapshot(limit, now) || limit.status === "error" || Boolean(limit.error)
    || Boolean(limit.poolAccount && !["ready", "disabled"].includes(limit.poolAccount.status))
    || limit.windows.some((window) => window.resetsAt && Date.parse(window.resetsAt) <= now);
}

export function filterLimits(limits: UnifiedProviderLimit[], filters: LimitFilters, history: QuotaHistory, now: number, stale = false) {
  const query = filters.query.trim().toLowerCase();
  return limits.filter((limit) => {
    if (filters.provider !== "all" && limit.providerId !== filters.provider) return false;
    if (filters.source === "pool" && !limit.poolAccount) return false;
    if (filters.source === "machine" && limit.poolAccount) return false;
    const searchable = maskEmailAddresses([limit.providerName, limitAccountLabel(limit), limit.planLabel, ...limit.machines.map((machine) => machine.machineName)].join(" ")).toLowerCase();
    if (query && !searchable.includes(query)) return false;
    const hint = limitHint(limit, history, now, stale);
    if (filters.status === "attention") return limitNeedsAttention(limit, now, stale);
    if (filters.status === "low") return hint?.kind === "low" || (!stale && !oldSnapshot(limit, now) && limit.status === "ok" && !limit.error && limit.poolAccount?.status === "exhausted");
    if (filters.status === "unused") return hint?.kind === "unused";
    if (filters.status === "available") return !stale && healthy(limit) && activeWindows(limit, now).length > 0
      && activeWindows(limit, now).every((window) => window.usedPercent < 100)
      && !limitNeedsAttention(limit, now);
    return true;
  });
}

// Rank only usable, known windows; never recommend an account with another
// exhausted, expired, or unknown-reset window. Keep providers distinguishable.
function soonestUnusedReset(limit: UnifiedProviderLimit, now: number) {
  return Math.min(...limit.windows.filter((window) => window.usedPercent <= 50 && window.resetsAt
    && Date.parse(window.resetsAt) > now && Date.parse(window.resetsAt) - now <= DAY)
    .map((window) => Date.parse(window.resetsAt!)));
}

export function suggestedLimit(limits: UnifiedProviderLimit[], history: QuotaHistory, now: number, stale = false) {
  if (stale) return null;
  return limits.filter((limit) => healthy(limit) && limitHint(limit, history, now)?.kind === "unused"
    && limit.windows.every((window) => Number.isFinite(window.usedPercent) && window.usedPercent < 80
      && window.resetsAt && Date.parse(window.resetsAt) > now))
    .sort((a, b) => soonestUnusedReset(a, now) - soonestUnusedReset(b, now) || a.id.localeCompare(b.id))[0] ?? null;
}

// Add a summary only when it can compare two usable accounts. Otherwise the
// per-account helper already provides the actionable advice.
export function suggestedAlternative(selected: UnifiedProviderLimit, limits: UnifiedProviderLimit[], history: QuotaHistory, now: number) {
  const selectedReset = soonestUnusedReset(selected, now);
  return limits.filter((limit) => limit.id !== selected.id && healthy(limit) && !oldSnapshot(limit, now)
    && limit.windows.length > 0 && limitHint(limit, history, now)?.kind !== "low"
    && limit.windows.every((window) => Number.isFinite(window.usedPercent) && window.usedPercent >= 0
      && window.usedPercent < 80 && window.resetsAt && Date.parse(window.resetsAt) > selectedReset))
    .sort((a, b) => Number(b.providerId === selected.providerId) - Number(a.providerId === selected.providerId)
      || Math.min(...a.windows.map((window) => Date.parse(window.resetsAt!)))
      - Math.min(...b.windows.map((window) => Date.parse(window.resetsAt!))) || a.id.localeCompare(b.id))[0] ?? null;
}

export function limitDisplayName(limit: UnifiedProviderLimit) {
  const account = limitAccountLabel(limit) || maskEmailAddresses(limit.machines.map((machine) => machine.machineName).join(", "));
  return `${limit.providerName}${account ? ` · ${account}` : ""}`;
}
