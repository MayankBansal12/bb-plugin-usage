import { generatedAt, providers } from "@opencode-ai/models/snapshot";
import type { ModelCost } from "@opencode-ai/models";

export type Price = { input: number; cached: number; cacheWrite: number; output: number };
export type PricingStatus = "models-dev-exact" | "models-dev-alias" | "logged" | "unknown";
export type PricingResult = {
  modelProviderId: string;
  modelProviderName: string;
  price: Price | null;
  status: Exclude<PricingStatus, "logged">;
};

type CatalogModel = { id: string; cost?: ModelCost };
export type CatalogProvider = { id?: string; name?: string; models: Record<string, CatalogModel> };
const catalog = providers as unknown as Record<string, CatalogProvider>;

const pricingCache = new Map<string, PricingResult>();

let activeCatalog: { revision: string; providers: Record<string, CatalogProvider> } | null = null;

export function setPricingCatalog(providers: Record<string, CatalogProvider>, revision: string) {
  activeCatalog = { revision, providers };
  pricingCache.clear();
}

export function resetPricingCatalog() {
  activeCatalog = null;
  pricingCache.clear();
}

function activeProviders() {
  return activeCatalog?.providers ?? catalog;
}

function pricingProvider(providers: Record<string, CatalogProvider>, id: string) {
  if (Object.hasOwn(providers, id)) return providers[id];
  // The old Kimi plan used api.kimi.com. Keep its ID in collector event keys
  // and follow the catalog rename only when looking up prices.
  if (id === "kimi-for-coding") return providers["kimi-code-plan-cn"];
}

const providerAliases: Record<string, string> = {
  "openai-codex": "openai",
  bedrock: "amazon-bedrock",
  vertex: "google-vertex",
  "x-ai": "xai",
  copilot: "github-copilot",
};

// Published first-party rates bridge catalog lag and providers absent from
// models.dev. A live catalog price still takes precedence.
const builtinPrices: Record<string, { name?: string; models: Record<string, Price> }> = {
  deepseek: {
    name: "DeepSeek",
    // Off-peak estimate only. Daily totals cannot distinguish peak hours.
    // https://api-docs.deepseek.com/quick_start/pricing
    models: { "deepseek-v4.1-flash": { input: 0.15, cached: 0.003, cacheWrite: 0.15, output: 0.6 } },
  },
  thaura: {
    name: "Thaura",
    models: { thaura: { input: 0.5, cached: 0.5, cacheWrite: 0.5, output: 2 } },
  },
};

export function pricingRevision() {
  return activeCatalog?.revision ?? generatedAt;
}

export function pricingVersion() {
  const revision = pricingRevision();
  return (revision.includes("@") ? revision.slice(revision.indexOf("@") + 1) : revision).slice(0, 10);
}

export function normalizeProviderId(providerId: string) {
  const normalized = providerId.trim().toLowerCase().replace(/_/g, "-");
  return Object.hasOwn(providerAliases, normalized) ? providerAliases[normalized]! : (normalized || "unknown");
}

function normalizedModelIds(providerId: string, model: string) {
  const normalized = model.trim().toLowerCase();
  const withoutProvider = normalized.startsWith(`${providerId}/`) ? normalized.slice(providerId.length + 1) : normalized;
  return [...new Set([normalized, withoutProvider])];
}

function toPrice(cost: ModelCost): Price | null {
  const input = Number(cost.input);
  const output = Number(cost.output);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  const cached = Number(cost.cache_read ?? input);
  const cacheWrite = Number(cost.cache_write ?? input);
  return {
    input: Math.max(0, input),
    cached: Number.isFinite(cached) ? Math.max(0, cached) : Math.max(0, input),
    cacheWrite: Number.isFinite(cacheWrite) ? Math.max(0, cacheWrite) : Math.max(0, input),
    output: Math.max(0, output),
  };
}

function providerName(providerId: string, provider?: CatalogProvider) {
  return provider?.name?.trim() || providerId.split("-").map((part) => part ? `${part[0]!.toUpperCase()}${part.slice(1)}` : part).join(" ");
}

function matchWithinProvider(providerId: string, provider: CatalogProvider, model: string): PricingResult | null {
  const modelIds = normalizedModelIds(providerId, model);
  for (const modelId of modelIds) {
    const exact = provider.models[modelId]
      ?? Object.values(provider.models).find((candidate) => candidate.id.toLowerCase() === modelId);
    const price = exact?.cost ? toPrice(exact.cost) : null;
    if (price) return { modelProviderId: providerId, modelProviderName: providerName(providerId, provider), price, status: "models-dev-exact" };
  }

  const alias = Object.values(provider.models)
    .filter((candidate) => candidate.cost && modelIds.some((modelId) =>
      modelId.startsWith(`${candidate.id.toLowerCase()}-`) && /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(modelId.slice(candidate.id.length))))
    .sort((a, b) => b.id.length - a.id.length)[0];
  const price = alias?.cost ? toPrice(alias.cost) : null;
  return price ? { modelProviderId: providerId, modelProviderName: providerName(providerId, provider), price, status: "models-dev-alias" } : null;
}

// Prefer a single first-party match over reseller mirrors. Check the most
// specific model name across all vendors before trying a shorter variant.
const firstPartyProviders = [
  "openai", "anthropic", "google", "google-vertex", "deepseek", "xai",
  "zai", "zhipuai", "alibaba", "meta", "kimi-for-coding", "moonshotai",
  "mistral", "minimax",
];

// Gateways decorate catalog model names with routing hints: promo tags
// (-expires-on-…) and reasoning effort (-low/-medium/-high/-xhigh/-max). -max
// is also part of real model names (qwen3.8-max), so variants are always tried
// from most to least specific.
const proxyDecorationPatterns = [/-expires-on-.+$/, /-(?:low|medium|high|xhigh|max)$/];

// These routing labels identify the model but append a transport-only suffix
// and do not publish their own base rate. Only this restricted set may use the
// underlying model's public price.
const routedProviderDecorations = new Map([
  ["codebuddy", /-ioa$/],
  ["ollama-cloud", /:[a-z0-9._-]+-cloud$/],
]);

function proxyModelIds(providerId: string, model: string) {
  const seen = new Set<string>();
  const modelIds: string[] = [];
  const queue = normalizedModelIds(providerId, model);
  while (queue.length > 0) {
    const candidate = queue.shift()!;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    modelIds.push(candidate);
    for (const pattern of proxyDecorationPatterns) {
      const stripped = candidate.replace(pattern, "");
      if (stripped && stripped !== candidate) queue.push(stripped);
    }
  }
  return modelIds;
}

// "No vendor matched" falls through to the catalog pass, but "more than one
// vendor matched" must not: the catalog would see only its own candidates and
// happily resolve a price that first-party matching already proved ambiguous.
const AMBIGUOUS = Symbol("ambiguous");

function matchViaFirstParty(modelIds: string[]): PricingResult | typeof AMBIGUOUS | null {
  const providers = activeProviders();
  for (const modelId of modelIds) {
    const matches: PricingResult[] = [];
    for (const vendorId of firstPartyProviders) {
      const vendor = pricingProvider(providers, vendorId);
      if (vendor) {
        const match = matchWithinProvider(vendorId, vendor, modelId);
        // Attribution is inferred rather than reported, hence alias status.
        if (match) {
          matches.push({ ...match, status: "models-dev-alias" });
          continue;
        }
      }
      const builtin = builtinPrices[vendorId];
      const price = builtin && Object.hasOwn(builtin.models, modelId) ? builtin.models[modelId] : undefined;
      if (price) matches.push({ modelProviderId: vendorId, modelProviderName: builtin.name ?? providerName(vendorId), price: { ...price }, status: "models-dev-alias" });
    }
    if (matches.length > 0) return matches.length === 1 ? matches[0]! : AMBIGUOUS;
  }
  return null;
}

function uniqueCatalogMatch(modelIds: string[]): PricingResult | null {
  for (const modelId of modelIds) {
    const matches = Object.entries(activeProviders()).flatMap(([candidateId, candidate]) => {
      const price = candidate.models[modelId]?.cost ? toPrice(candidate.models[modelId]!.cost!) : null;
      return price ? [{ modelProviderId: normalizeProviderId(candidateId), modelProviderName: providerName(candidateId, candidate), price }] : [];
    });
    // Only a globally unique hit resolves; an ambiguous variant stops the walk
    // so a less specific name cannot silently price a different model.
    if (matches.length > 0) return matches.length === 1 ? { ...matches[0]!, status: "models-dev-alias" } : null;
  }
  return null;
}

// Only these reported builds use the upstream API rate. Arbitrary suffixes
// like "-mini" can identify separately priced models.
const qwen4Builds = new Set([
  "dealignai-qwen4-35b-a3b",
  "qwen4-35b-a3b-dealignai",
  "qwen4-35b-a3b-unbound",
  "qwen4-35b-a3b-custom-qwen4-35b-abliterated",
]);

export function resolvePricing(rawProviderId: string, model: string): PricingResult {
  const key = JSON.stringify([rawProviderId, model]);
  const cached = pricingCache.get(key);
  if (cached) return cached;
  let result = lookupPricing(rawProviderId, model);
  if (result.status === "unknown" && qwen4Builds.has(model.trim().toLowerCase())) {
    const { alibaba, local } = activeProviders();
    if (alibaba && (result.modelProviderId === "alibaba" || (result.modelProviderId === "local" && !local))) {
      const base = matchWithinProvider("alibaba", alibaba, "qwen4-35b-a3b");
      if (base) result = { ...base, status: "models-dev-alias" };
    }
  }
  // Bound memory even when adapters report many distinct or unknown models.
  if (pricingCache.size >= 1000) pricingCache.delete(pricingCache.keys().next().value!);
  pricingCache.set(key, result);
  return result;
}

function lookupPricing(rawProviderId: string, model: string): PricingResult {
  const modelProviderId = normalizeProviderId(rawProviderId);
  if (modelProviderId === "openai") {
    model = model.trim().replace(/^(?:openai\/)?codex\/(gpt-[^/]+)$/i, (_match, id: string) => id.toLowerCase());
  }
  const providers = activeProviders();
  const provider = pricingProvider(providers, modelProviderId);
  if (provider) {
    const match = matchWithinProvider(modelProviderId, provider, model);
    if (match) return match;
  }

  const pinned = Object.hasOwn(builtinPrices, modelProviderId) ? builtinPrices[modelProviderId] : undefined;
  const modelId = model.trim().toLowerCase();
  const builtin = pinned && Object.hasOwn(pinned.models, modelId) ? pinned.models[modelId] : undefined;
  if (builtin) {
    return { modelProviderId, modelProviderName: providerName(modelProviderId, provider) || pinned!.name!, price: { ...builtin }, status: "models-dev-exact" };
  }

  // A missing route in a catalog snapshot must not turn it into an unrestricted
  // proxy. Strip only its transport suffix, never a possible model variant.
  const suffix = routedProviderDecorations.get(modelProviderId);
  if (suffix || provider || pinned) {
    if (suffix && suffix.test(modelId)) {
      const base = normalizedModelIds(modelProviderId, modelId).at(-1)!.replace(suffix, "");
      const match = base && matchViaFirstParty([base]);
      if (match && match !== AMBIGUOUS) return match;
    }
    return { modelProviderId, modelProviderName: providerName(modelProviderId, provider), price: null, status: "unknown" };
  }

  // Catalog-less providers (proxy gateways like cliproxy) can still resolve to
  // the vendor actually serving the model: first-party vendors over decorated
  // name variants, then a catalog-wide unique exact match.
  if (modelProviderId !== "unknown") {
    const modelIds = proxyModelIds(modelProviderId, model);
    const firstParty = matchViaFirstParty(modelIds);
    const inferred = firstParty === AMBIGUOUS ? null : (firstParty ?? uniqueCatalogMatch(modelIds));
    return inferred ?? { modelProviderId, modelProviderName: providerName(modelProviderId, provider), price: null, status: "unknown" };
  }

  const exactMatches = Object.entries(activeProviders()).flatMap(([candidateId, candidate]) => {
    const exact = normalizedModelIds(modelProviderId, model).map((modelId) => candidate.models[modelId]).find((item) => item?.cost);
    const price = exact?.cost ? toPrice(exact.cost) : null;
    return price ? [{ modelProviderId: normalizeProviderId(candidateId), modelProviderName: providerName(candidateId, candidate), price }] : [];
  });
  if (exactMatches.length === 1) return { ...exactMatches[0]!, status: "models-dev-exact" };

  return { modelProviderId, modelProviderName: providerName(modelProviderId, provider), price: null, status: "unknown" };
}

export function priceFor(providerId: string, model: string): Price | null {
  const price = resolvePricing(providerId, model).price;
  return price ? { ...price } : null;
}
