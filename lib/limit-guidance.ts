import { limitAccountLabel } from "./limit-card";
import { clampPercent, maskEmailAddresses, type UnifiedProviderLimit } from "./provider-limits";
import { resetCreditExpiry } from "./provider-resets";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export type QuotaSample = { at: number; used: number };
export type QuotaHistory = Record<string, QuotaSample[]>;
export type LimitHint = { kind: "low" | "unused" | "steady" | "reset" | "unknown"; text: string; detail: string };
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

export function limitHint(limit: UnifiedProviderLimit, history: QuotaHistory, now: number, stale = false): LimitHint | null {
  if (stale || !healthy(limit)) return null;
  if (oldSnapshot(limit, now)) return { kind: "unknown", text: "Usage may be stale. Try a refresh.", detail: "The last reported values are over ten minutes old or have no valid observation time. Refresh before relying on usage guidance." };
  const windows = activeWindows(limit, now);
  if (!windows.length) return null;
  if (windows.length !== limit.windows.length) return { kind: "unknown", text: "Usage may be stale. Try a refresh.", detail: "A reported window is past its reset time or has an invalid value. Guidance waits for a fresh reading." };
  const highest = windows.reduce((a, b) => a.usedPercent >= b.usedPercent ? a : b);
  const projected = windows.flatMap((window) => {
    const estimate = pace(limit, window, history, now);
    return estimate ? [{ window, ...estimate }] : [];
  });
  const risk = projected.filter((estimate) => estimate.beforeReset).sort((a, b) => a.runsOutAt - b.runsOutAt)[0];
  if (highest.usedPercent >= 100) return {
    kind: "low",
    text: `${highest.label}: maxed out. Switch accounts or wait for reset.`,
    detail: "The provider reports this allowance as fully used. Other model-specific allowances may still be available.",
  };
  if (risk) return {
    kind: "low",
    text: `${risk.window.label}: may run out ${risk.runsOutAt <= now ? "now" : `in ~${duration(risk.runsOutAt - now)}`} at this pace, before reset.`,
    detail: "Linear estimate from at least 30 minutes of observed quota changes in this session, up to the last 6 hours. Consider another account for work that may outlast this allowance. Your pace can change.",
  };
  if (highest.usedPercent >= 80) return {
    kind: "low",
    text: `${highest.label}: ${Math.round(100 - clampPercent(highest.usedPercent))}% left. Keep a backup handy.`,
    detail: "At least one reported allowance is 80% used or more. Without a reliable pace estimate, this is a capacity warning, not a prediction of when it will run out.",
  };
  const credits = limit.resetCredits && resetCreditExpiry(limit.resetCredits, now);
  if (credits?.expiresAt && Date.parse(credits.expiresAt) - now <= 3 * DAY) return {
    kind: "reset",
    text: `${credits.count} ${credits.count === 1 ? "reset" : "resets"} if you hit a limit. ${credits.count === 1 ? "Expires" : "Next known expiry"} in ${duration(Date.parse(credits.expiresAt) - now)}.`,
    detail: "A reset can be useful if you hit a supported limit before the credit expires. Review the provider’s reset options when needed; there is no need to redeem a credit just because it is available. This is reset-credit expiry, not subscription expiry.",
  };
  const unused = windows.filter((window) => window.resetsAt && Date.parse(window.resetsAt) - now <= DAY && window.usedPercent <= 50)
    .sort((a, b) => Date.parse(a.resetsAt!) - Date.parse(b.resetsAt!))[0];
  if (unused) return {
    kind: "unused",
    text: `${unused.label}: ${Math.round(100 - unused.usedPercent)}% left. Use it before reset.`,
    detail: "This allowance is at most half used and resets within 24 hours. Consider moving suitable upcoming work here to use more of the current allowance. Check the other windows before starting a long task.",
  };
  if (projected.length === windows.length && projected.every((estimate) => !estimate.beforeReset)) return {
    kind: "steady",
    text: "On track to last until reset at this pace.",
    detail: "Every reported window has at least 30 minutes of observed usage. A linear estimate puts exhaustion after its reset; this is not a guarantee.",
  };
  // The bars already show usage and reset dates. No extra line unless we can
  // explain a consequence or offer an action grounded in those values.
  return null;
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
