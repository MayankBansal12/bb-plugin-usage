import { afterEach, describe, expect, it } from "vitest";
import { normalizeProviderId, priceFor, resetPricingCatalog, resolvePricing, setPricingCatalog, pricingVersion } from "./pricing";

describe("models.dev pricing", () => {
  it("uses provider/model rates from the bundled snapshot", () => {
    expect(priceFor("openai", "gpt-5.6-terra")).toEqual({ input: 2, cached: 0.2, cacheWrite: 2.5, output: 12 });
    expect(priceFor("anthropic", "claude-fable-5")).toEqual({ input: 10, cached: 1, cacheWrite: 12.5, output: 50 });
    expect(priceFor("xai", "grok-4.5")).toEqual({ input: 2, cached: 0.3, cacheWrite: 2, output: 6 });
  });

  it("normalizes provider aliases and dated model suffixes", () => {
    expect(normalizeProviderId("x-ai")).toBe("xai");
    expect(priceFor("anthropic", "claude-sonnet-5-20990101")).toEqual(priceFor("anthropic", "claude-sonnet-5"));
  });

  it("keeps the legacy Kimi provider identity when pricing the renamed coding plan", () => {
    expect(normalizeProviderId("kimi-for-coding")).toBe("kimi-for-coding");
    expect(resolvePricing("kimi-for-coding", "k3")).toMatchObject({
      modelProviderId: "kimi-for-coding", status: "models-dev-exact", price: { input: 0, output: 0 },
    });
    expect(resolvePricing("cliproxy", "k3")).toMatchObject({
      modelProviderId: "kimi-for-coding", status: "models-dev-alias", price: { input: 0, output: 0 },
    });
  });

  it("prefers an explicit legacy Kimi rate in a cached catalog", () => {
    setPricingCatalog({
      "kimi-for-coding": catalogProvider({ k3: { input: 1, output: 2 } }),
      "kimi-code-plan-cn": catalogProvider({ k3: { input: 3, output: 4 } }),
    }, "cached");
    expect(priceFor("kimi-for-coding", "k3")?.input).toBe(1);
    expect(priceFor("kimi-code-plan-cn", "k3")?.input).toBe(3);
  });

  it("does not assign an unrelated fallback price to unknown models", () => {
    expect(priceFor("custom-local", "unreleased-model")).toBeNull();
    expect(resolvePricing("custom-local", "unreleased-model")).toMatchObject({ status: "unknown", price: null });
  });

  it("derives the displayed version from the bundled snapshot", () => {
    expect(pricingVersion()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("prefers an activated live catalog over the bundled snapshot", () => {
    setPricingCatalog({
      openai: {
        name: "OpenAI",
        models: { "gpt-test-model": { id: "gpt-test-model", cost: { input: 1, output: 2, cache_read: 0.5, cache_write: 1.5 } } },
      },
    }, "models.dev@2026-08-13T00:00:00.000Z");
    expect(priceFor("openai", "gpt-test-model")).toEqual({ input: 1, cached: 0.5, cacheWrite: 1.5, output: 2 });
    expect(pricingVersion()).toBe("2026-08-13");
    resetPricingCatalog();
    expect(priceFor("openai", "gpt-test-model")).toBeNull();
    expect(pricingVersion()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});


afterEach(() => resetPricingCatalog());
it("does not guess variant prices or substitute explicit providers", () => {
  setPricingCatalog({ openai: { models: { base: { id: "base", cost: { input: 2, output: 3 } } } }, reseller: { models: { exclusive: { id: "exclusive", cost: { input: 99, output: 99 } } } } }, "test");
  expect(priceFor("openai", "base-fast")).toBeNull();
  expect(priceFor("openai", "base:premium")).toBeNull();
  expect(priceFor("openai", "base-2026-09-08")).toEqual(priceFor("openai", "base"));
  expect(resolvePricing("openai", "exclusive")).toMatchObject({ modelProviderId: "openai", price: null });
  expect(resolvePricing("custom-gateway", "exclusive")).toMatchObject({ modelProviderId: "reseller", status: "models-dev-alias" });
  expect(resolvePricing("unknown", "exclusive")).toMatchObject({ modelProviderId: "reseller", status: "models-dev-exact" });
});

function catalogProvider(models: Record<string, { input: number; output: number }>, name?: string) {
  return { name, models: Object.fromEntries(Object.entries(models).map(([id, cost]) => [id, { id, cost }])) };
}

const proxyFixture = {
  openai: catalogProvider({ "gpt-5.6-sol": { input: 1, output: 8 } }, "OpenAI"),
  google: catalogProvider({ "gemini-3.8-flash": { input: 0.3, output: 2.5 } }, "Google"),
  deepseek: catalogProvider({ "deepseek-flash": { input: 0.14, output: 0.28 } }, "DeepSeek"),
  xai: catalogProvider({ "grok-4.6": { input: 3, output: 15 } }, "xAI"),
  alibaba: catalogProvider({ "qwen3.8": { input: 1, output: 4 }, "qwen3.8-max": { input: 2.4, output: 9.6 }, "qwen4-35b-a3b": { input: 2.4, output: 9.6 } }, "Alibaba"),
  "kimi-code-plan-cn": catalogProvider({ k3: { input: 0.6, output: 2.5 } }, "Kimi For Coding (kimi.com)"),
  "reseller-a": catalogProvider({ "exclusive-model": { input: 9, output: 9 }, "shared-model": { input: 9, output: 9 } }),
  "reseller-b": catalogProvider({ "shared-model": { input: 8, output: 8 } }),
};

describe("proxy provider fallback", () => {
  it.each(["MiniMax-M2.5-highspeed", "minimax-m2.5-highspeed", "MINIMAX-M2.5-HIGHSPEED"])("prefers canonical mixed-case catalog pricing for %s", (model) => {
    setPricingCatalog({
      minimax: { models: {
        "MiniMax-M2.5-highspeed": { id: "MiniMax-M2.5-highspeed", cost: { input: 0.6, output: 2.4, cache_read: 0.06 } },
      } },
      llmgateway: { models: {
        "minimax-m2.5-highspeed": { id: "minimax-m2.5-highspeed", cost: { input: 0.6, output: 2.4, cache_read: 0.03 } },
      } },
    }, "test");
    expect(resolvePricing("cliproxy", model)).toMatchObject({
      modelProviderId: "minimax", status: "models-dev-alias", price: { input: 0.6, output: 2.4, cached: 0.06 },
    });
  });

  it("attributes a bare model name to the canonical first-party vendor", () => {
    setPricingCatalog(proxyFixture, "test");
    expect(resolvePricing("cliproxy", "deepseek-flash")).toMatchObject({ modelProviderId: "deepseek", modelProviderName: "DeepSeek", status: "models-dev-alias", price: { input: 0.14, output: 0.28 } });
    expect(resolvePricing("cliproxy", "gemini-3.8-flash")).toMatchObject({ modelProviderId: "google", status: "models-dev-alias" });
    expect(resolvePricing("cliproxy", "grok-4.6")).toMatchObject({ modelProviderId: "xai", status: "models-dev-alias" });
  });

  it("strips effort and promo suffixes only after trying the full name", () => {
    setPricingCatalog(proxyFixture, "test");
    expect(resolvePricing("cliproxy", "gpt-5.6-sol-high")).toMatchObject({ modelProviderId: "openai", status: "models-dev-alias", price: { input: 1, output: 8 } });
    expect(resolvePricing("cliproxy", "deepseek-flash-xhigh")).toMatchObject({ modelProviderId: "deepseek", price: { input: 0.14 } });
    expect(resolvePricing("cliproxy", "k3-expires-on-2026-10-01")).toMatchObject({ modelProviderId: "kimi-for-coding", price: { input: 0.6 } });
    // -max is part of the real model name here, not an effort marker.
    expect(resolvePricing("cliproxy", "qwen3.8-max")).toMatchObject({ modelProviderId: "alibaba", price: { input: 2.4, output: 9.6 } });
  });

  it.each(["local", "alibaba"])("prices only the known Qwen builds reported by %s", (provider) => {
    setPricingCatalog(proxyFixture, "test");
    for (const model of ["dealignai-qwen4-35b-a3b", "qwen4-35b-a3b-dealignai", "qwen4-35b-a3b-unbound", "qwen4-35b-a3b-custom-qwen4-35b-abliterated"]) {
      expect(resolvePricing(provider, model)).toMatchObject({
        modelProviderId: "alibaba", status: "models-dev-alias", price: { input: 2.4, output: 9.6 },
      });
    }
    expect(priceFor(provider, "qwen4-35b-a3b-mini")).toBeNull();
    expect(priceFor(provider, "qwen4-35b-a3b-unbound-HIGH")).toBeNull();
  });

  it("keeps exact build rates and requires an Alibaba base rate for the fallback", () => {
    const model = "dealignai-qwen4-35b-a3b";
    const models = { ...proxyFixture.alibaba.models, ...catalogProvider({ [model]: { input: 0, output: 0 } }).models };
    setPricingCatalog({ ...proxyFixture, alibaba: { models } }, "exact");
    expect(resolvePricing("alibaba", model)).toMatchObject({ status: "models-dev-exact", price: { input: 0 } });
    expect(priceFor("local", model)?.input).toBe(0);
    expect(priceFor("openai", model)).toBeNull();
    setPricingCatalog({ alibaba: catalogProvider({}) }, "missing");
    expect(priceFor("local", model)).toBeNull();
  });

  it("falls back to a globally unique match outside first-party vendors", () => {
    setPricingCatalog(proxyFixture, "test");
    expect(resolvePricing("cliproxy", "exclusive-model")).toMatchObject({ modelProviderId: "reseller-a", status: "models-dev-alias" });
    expect(resolvePricing("cliproxy", "exclusive-model-high")).toMatchObject({ modelProviderId: "reseller-a", status: "models-dev-alias" });
  });

  it("stays unknown when catalog-wide matching is ambiguous", () => {
    setPricingCatalog(proxyFixture, "test");
    expect(resolvePricing("cliproxy", "shared-model")).toMatchObject({ modelProviderId: "cliproxy", price: null, status: "unknown" });
    expect(resolvePricing("cliproxy", "shared-model-high")).toMatchObject({ modelProviderId: "cliproxy", price: null, status: "unknown" });
  });

  it("never substitutes another vendor's rates for a catalog provider", () => {
    setPricingCatalog(proxyFixture, "test");
    expect(resolvePricing("openai", "grok-4.6")).toMatchObject({ modelProviderId: "openai", price: null, status: "unknown" });
    expect(resolvePricing("openai", "gpt-5.6-sol-high")).toMatchObject({ modelProviderId: "openai", price: null, status: "unknown" });
  });

  it("uses canonical prices when a supported route adds only a transport suffix", () => {
    setPricingCatalog({
      ...proxyFixture,
      zai: catalogProvider({ "glm-5.3-flash": { input: 0.075, output: 0.25 } }, "Z.ai"),
      moonshotai: catalogProvider({ "kimi-k3": { input: 3, output: 15 } }, "Moonshot AI"),
      "ollama-cloud": { name: "Ollama Cloud", models: {
        "deepseek-v4-flash:0731": { id: "deepseek-v4-flash:0731" },
      } },
      deepseek: catalogProvider({
        "deepseek-v4-flash": { input: 0.14, output: 0.28 },
      }, "DeepSeek"),
    }, "test");

    expect(resolvePricing("codebuddy", "glm-5.3-flash-ioa")).toMatchObject({ modelProviderId: "zai", modelProviderName: "Z.ai", status: "models-dev-alias", price: { input: 0.075, output: 0.25 } });
    expect(resolvePricing("codebuddy", "kimi-k3-ioa")).toMatchObject({ modelProviderId: "moonshotai", modelProviderName: "Moonshot AI", status: "models-dev-alias", price: { input: 3, output: 15 } });
    expect(resolvePricing("ollama-cloud", "deepseek-v4-flash:0731-cloud")).toMatchObject({ modelProviderId: "deepseek", status: "models-dev-alias", price: { input: 0.14, output: 0.28 } });
  });

  it("does not infer another vendor for an undecorated routed-provider model", () => {
    setPricingCatalog({
      moonshotai: catalogProvider({ "kimi-k3": { input: 3, output: 15 } }, "Moonshot AI"),
      "ollama-cloud": { name: "Ollama Cloud", models: { "kimi-k3": { id: "kimi-k3" } } },
    }, "test");

    expect(resolvePricing("ollama-cloud", "kimi-k3")).toMatchObject({ modelProviderId: "ollama-cloud", status: "unknown", price: null });
  });

  it("does not choose between ambiguous first-party vendors", () => {
    setPricingCatalog({
      codebuddy: { name: "CodeBuddy", models: { "glm-5.1-ioa": { id: "glm-5.1-ioa" } } },
      zai: catalogProvider({ "glm-5.1": { input: 1, output: 2 } }, "Z.ai"),
      zhipuai: catalogProvider({ "glm-5.1": { input: 3, output: 4 } }, "Zhipu AI"),
    }, "test");

    expect(resolvePricing("codebuddy", "glm-5.1-ioa")).toMatchObject({ modelProviderId: "codebuddy", status: "unknown", price: null });
  });

  it("stays unpriced when builtin and catalog vendors disagree", () => {
    setPricingCatalog({
      codebuddy: { name: "CodeBuddy", models: { "deepseek-v4.1-flash-ioa": { id: "deepseek-v4.1-flash-ioa" } } },
      zai: catalogProvider({ "deepseek-v4.1-flash": { input: 1, output: 2 } }, "Z.ai"),
    }, "test");

    // builtinPrices already carries a DeepSeek rate for this model, so the
    // first-party pass is ambiguous; the catalog pass must not crown Z.ai.
    expect(resolvePricing("codebuddy", "deepseek-v4.1-flash-ioa")).toMatchObject({ modelProviderId: "codebuddy", status: "unknown", price: null });
  });

  it("does not use a builtin vendor rate for an undecorated routed-provider model", () => {
    setPricingCatalog({
      "ollama-cloud": { name: "Ollama Cloud", models: { "deepseek-v4.1-flash": { id: "deepseek-v4.1-flash" } } },
    }, "test");

    expect(resolvePricing("ollama-cloud", "deepseek-v4.1-flash")).toMatchObject({ modelProviderId: "ollama-cloud", status: "unknown", price: null });
  });

  it("returns a fresh copy of builtin prices", () => {
    setPricingCatalog({}, "test");
    const first = priceFor("deepseek", "deepseek-v4.1-flash")!;
    first.input = 99;

    expect(priceFor("deepseek", "deepseek-v4.1-flash")).toEqual({ input: 0.15, cached: 0.003, cacheWrite: 0.15, output: 0.6 });
  });

  it("leaves models missing from the catalog unpriced", () => {
    setPricingCatalog(proxyFixture, "test");
    for (const model of ["swe-2-max", "codex-auto-review"]) {
      expect(resolvePricing("cliproxy", model)).toMatchObject({ modelProviderId: "cliproxy", price: null, status: "unknown" });
    }
  });

  it("resolves catalog models reported through proxies in the bundled snapshot", () => {
    expect(resolvePricing("cliproxy", "gpt-5.6-terra")).toMatchObject({ modelProviderId: "openai", status: "models-dev-alias", price: { input: 2 } });
    expect(resolvePricing("cliproxy", "gpt-5.6-terra-high")).toMatchObject({ modelProviderId: "openai", status: "models-dev-alias", price: { input: 2 } });
    expect(priceFor("cliproxy", "swe-2-max")).toBeNull();
  });
});


it("reuses known and unknown lookups and invalidates them when the catalog changes", () => {
  let reads = 0;
  const models = { small: { id: "small", get cost() { reads++; return { input: 1, output: 2 }; } } };
  setPricingCatalog({ openai: { models } }, "cached");
  const known = resolvePricing("openai", "small");
  const unknown = resolvePricing("local", "unlisted");
  const before = reads;
  for (let i = 0; i < 100; i++) {
    expect(resolvePricing("openai", "small")).toEqual(known);
    expect(resolvePricing("local", "unlisted")).toEqual(unknown);
  }
  expect(reads).toBe(before);
  setPricingCatalog({ openai: catalogProvider({ small: { input: 3, output: 4 } }),
    local: catalogProvider({ unlisted: { input: 5, output: 6 } }) }, "updated");
  expect(priceFor("openai", "small")?.input).toBe(3);
  expect(priceFor("local", "unlisted")?.input).toBe(5);
  resetPricingCatalog();
  expect(priceFor("local", "unlisted")).toBeNull();
});

describe("routed model boundaries", () => {
  it.each(["codebuddy", "ollama-cloud"])("requires a routing suffix even when %s is missing from the catalog", provider => {
    setPricingCatalog(proxyFixture, "no-route");
    expect(priceFor(provider, "gpt-5.6-sol")).toBeNull();
    expect(priceFor(provider, "deepseek-v4.1-flash")).toBeNull();
  });

  it("keeps a direct price and rejects reseller-only or speculative matches", () => {
    setPricingCatalog({
      ...proxyFixture,
      codebuddy: catalogProvider({ "grok-4.6-ioa": { input: 7, output: 8 } }),
    }, "routes");
    expect(resolvePricing("codebuddy", "grok-4.6-ioa")).toMatchObject({
      modelProviderId: "codebuddy", status: "models-dev-exact", price: { input: 7 },
    });
    expect(priceFor("codebuddy", "exclusive-model-ioa")).toBeNull();
    expect(priceFor("ollama-cloud", "exclusive-model:0731-cloud")).toBeNull();
    expect(priceFor("codebuddy", "grok-4.6-high-ioa")).toBeNull();
    expect(priceFor("codebuddy", "grok-4.6-ioa-high")).toBeNull();
    expect(priceFor("ollama-cloud", "grok-4.6:0731-cloud-high")).toBeNull();
  });

  it("preserves explicit provider boundaries and handles provider-prefixed routes", () => {
    setPricingCatalog(proxyFixture, "prefix");
    expect(resolvePricing("CodeBuddy", "CodeBuddy/GROK-4.6-IOA")).toMatchObject({
      modelProviderId: "xai", status: "models-dev-alias",
    });
    expect(priceFor("openai", "grok-4.6-ioa")).toBeNull();
    expect(priceFor("constructor", "unknown-model")).toBeNull();
    expect(priceFor("codebuddy", "constructor-ioa")).toBeNull();
  });

  it("prefers catalog rates over the DeepSeek fallback, including on routed calls", () => {
    setPricingCatalog({}, "fallback");
    expect(priceFor("ollama-cloud", "deepseek-v4.1-flash:0731-cloud")?.input).toBe(0.15);
    setPricingCatalog({ deepseek: catalogProvider({ "deepseek-v4.1-flash": { input: 9, output: 10 } }) }, "live");
    expect(priceFor("ollama-cloud", "deepseek-v4.1-flash:0731-cloud")?.input).toBe(9);
  });
});
