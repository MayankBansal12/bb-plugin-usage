// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ rpc: { call: vi.fn() } }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => sdk.rpc,
  useRealtime: () => {},
}));

const { TrackedAgentsSettings } = await import("./tracked-agents-settings");
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;
let agents: Array<{ id: string; name: string; source: string; enabled: boolean; defaultEnabled: boolean; recordCount: number }>;

beforeEach(() => {
  agents = [
    { id: "claude", name: "Claude Code", source: "~/.claude/projects", enabled: true, defaultEnabled: true, recordCount: 12 },
    { id: "pi", name: "Pi", source: "~/.pi/agent/sessions", enabled: false, defaultEnabled: false, recordCount: 0 },
  ];
  sdk.rpc.call.mockReset().mockImplementation(async (method: string, input?: { id: string; enabled: boolean }) => {
    if (method === "trackedAgents") return { agents: structuredClone(agents) };
    agents = agents.map(agent => agent.id === input!.id ? { ...agent, enabled: input!.enabled } : agent);
    return { ok: true };
  });
});
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  container?.remove();
});

describe("tracked agents settings section", () => {
  it("lists tracked agents and adds a template with one click", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root!.render(<TrackedAgentsSettings />); });
    expect(container.querySelector('[aria-label="Stop tracking Claude Code"]')).not.toBeNull();
    expect(container.textContent).toContain("12 records");
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Track Pi"]')!.click(); });
    expect(sdk.rpc.call).toHaveBeenCalledWith("setAgentTracked", { id: "pi", enabled: true });
    expect(container.querySelector('[aria-label="Stop tracking Pi"]')).not.toBeNull();
  });
});
