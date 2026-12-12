import { describe, expect, it } from "vitest";
import { summarizeAgentStatus } from "./agent-status";

const laptop = { id: "laptop", name: "Laptop", connected: true };
const fedora = { id: "fedora", name: "fedora", connected: true };
const base = { tokens30d: 0, hasHistory: false, machines: [laptop, fedora] };
const state = (machineId: string, status: string, error: string | null = null) => ({ machineId, status, error });

describe("agent status", () => {
  it("shows tokens when there is recent usage", () => {
    expect(summarizeAgentStatus({ ...base, tokens30d: 10, hasHistory: true, states: [state("laptop", "ready")] }).status).toBe("tracking");
  });
  it("calls an agent with only older history idle", () => {
    expect(summarizeAgentStatus({ ...base, hasHistory: true, states: [state("laptop", "ready"), state("fedora", "not-found")] }).status).toBe("idle");
  });
  it("says the agent isn't installed when every machine was scanned and had no logs", () => {
    const summary = summarizeAgentStatus({ ...base, states: [state("laptop", "not-found"), state("fedora", "not-found")] });
    expect(summary).toMatchObject({ status: "not-found", missingOn: [{ id: "laptop" }, { id: "fedora" }], foundOn: [] });
  });
  it("does not infer an absent database from a missing CLI", () => {
    expect(summarizeAgentStatus({ ...base, states: [state("laptop", "not-found"), state("fedora", "skipped")] }))
      .toMatchObject({ status: "cli-missing", missingOn: [{ id: "laptop" }] });
  });
  it("says logs exist but hold no usage when any machine found them", () => {
    const summary = summarizeAgentStatus({ ...base, states: [state("laptop", "no-data"), state("fedora", "not-found")] });
    expect(summary).toMatchObject({ status: "no-usage", foundOn: [{ name: "Laptop" }], missingOn: [{ name: "fedora" }] });
  });
  it("keeps checking until every connected machine has been scanned", () => {
    expect(summarizeAgentStatus({ ...base, states: [state("laptop", "not-found")] }).status).toBe("checking");
    // A machine that was offline at the last scan but is back counts as unscanned.
    expect(summarizeAgentStatus({ ...base, states: [state("laptop", "not-found"), state("fedora", "offline")] }).status).toBe("checking");
  });
  it("ignores machines that are offline now, and says so when none are connected", () => {
    const offline = { ...fedora, connected: false };
    expect(summarizeAgentStatus({ ...base, machines: [laptop, offline], states: [state("laptop", "not-found")] }).status).toBe("not-found");
    expect(summarizeAgentStatus({ ...base, machines: [{ ...laptop, connected: false }, offline], states: [] }))
      .toMatchObject({ status: "offline", offlineOn: [{ id: "laptop" }, { id: "fedora" }] });
  });
  it("puts failures first, even over recent usage, and names where they happened", () => {
    expect(summarizeAgentStatus({
      ...base, tokens30d: 5, hasHistory: true, states: [state("laptop", "ready"), state("fedora", "partial", "1 source problem")],
    })).toMatchObject({ status: "failed", error: "1 source problem", failedMachines: [{ id: "fedora", name: "fedora" }] });
  });
  it("labels limits-only agents unless a scan failed", () => {
    expect(summarizeAgentStatus({ ...base, limitsOnly: true, states: [] }).status).toBe("limits");
  });
});
