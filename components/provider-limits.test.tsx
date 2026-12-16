import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { UnifiedProviderLimit } from "../lib/provider-limits";

// The skeleton imports bb's host-only "@/components/ui" alias, which tests can't resolve.
vi.mock("./usage-dashboard-skeleton", () => ({ ProviderLimitsSkeleton: () => null }));
const { ProviderLimits } = await import("./provider-limits");

function account(id: string): UnifiedProviderLimit {
  return { id, providerId: "codex", providerName: "Codex", accountEmail: `${id}@example.com`, planLabel: "Pro",
    windows: [{ label: "Weekly", usedPercent: 25, resetsAt: new Date(Date.now() + 16 * 3_600_000).toISOString() }],
    status: "ok", error: null, lastUpdatedAt: null, machines: [] };
}
function render(count: number) {
  const limits = Array.from({ length: count }, (_, i) => account(`account-${i}`));
  return renderToStaticMarkup(<ProviderLimits limits={limits} contentWidth={800} loading={false} error={null} stale={false}
    onResetOpen={() => {}} history={{}} providerColor={() => "#000"} />);
}

describe("ProviderLimits filters", () => {
  it("shows filters only when there are more than two subscriptions", () => {
    expect(render(1)).not.toContain("Subscription filters");
    expect(render(2)).not.toContain("Subscription filters");
    expect(render(3)).toContain("Subscription filters");
  });
});
