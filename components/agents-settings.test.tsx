// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ rpc: { call: vi.fn() }, navigate: { toCompose: vi.fn() } }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => sdk.rpc,
  useBbNavigate: () => sdk.navigate,
  useRealtime: () => {},
}));

const { AgentsSettings } = await import("./agents-settings");
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = (id: string, name: string, enabled: boolean, extra = {}) => ({
  id, name, kind: "builtin", primary: enabled, description: `${name} sessions`, enabled,
  tokens30d: 0, status: "waiting", error: null, failedMachines: [], ...extra,
});
let agents: ReturnType<typeof agent>[];
let root: Root | undefined;
let container: HTMLDivElement;
const button = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
const buttonWithText = (text: string) => Array.from(document.querySelectorAll("button")).find(item => item.textContent?.includes(text))!;
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  agents = [
    agent("codex", "Codex", true, { tokens30d: 412_300_000, status: "tracking" }),
    agent("grok", "Grok Agent", true, { status: "failed", error: "Scan timed out", failedMachines: [{ id: "f", name: "fedora" }] }),
    agent("copilot", "GitHub Copilot", false),
    { ...agent("custom-goose", "Goose", true, { status: "failed", failedMachines: [{ id: "f", name: "fedora" }], error: "Adapter exited" }), kind: "custom" },
  ];
  sdk.navigate.toCompose.mockReset();
  sdk.rpc.call.mockReset().mockImplementation(async (method: string, input?: { id: string; enabled: boolean }) => {
    if (method === "agents") return { agents: structuredClone(agents) };
    if (method === "setAgentTracked") agents = agents.map(row => row.id === input!.id ? { ...row, enabled: input!.enabled } : row);
    return { ok: true };
  });
});
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  container?.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});
async function mount() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AgentsSettings />); });
}

describe("coding agents settings", () => {
  it("shows tracked agents with their 30-day tokens and sync problems", async () => {
    await mount();
    expect(container.textContent).toContain("412.3M tokens");
    expect(container.textContent).toContain("Sync failed");
    expect(container.textContent).not.toContain("GitHub Copilot");
    // Only custom agents can be repaired from here; a built-in failure explains itself on hover.
    expect(Array.from(container.querySelectorAll("button")).filter(item => item.textContent === "Fix with bb")).toHaveLength(1);
  });

  it("removes an agent from its tile", async () => {
    await mount();
    await act(async () => { button("Remove Codex")!.click(); });
    expect(sdk.rpc.call).toHaveBeenCalledWith("setAgentTracked", { id: "codex", enabled: false });
    expect(button("Remove Codex")).toBeNull();
  });

  it("adds a catalog agent in one click and keeps it marked as added", async () => {
    await mount();
    await act(async () => { buttonWithText("Add agent").click(); });
    await act(async () => { button("Add GitHub Copilot")!.click(); });
    expect(sdk.rpc.call).toHaveBeenCalledWith("setAgentTracked", { id: "copilot", enabled: true });
    expect(button("GitHub Copilot added")).not.toBeNull();
    expect(button("Remove GitHub Copilot")).not.toBeNull();
  });

  it("turns an unmatched search into a custom agent set up by bb", async () => {
    await mount();
    await act(async () => { buttonWithText("Add agent").click(); });
    await type(document.querySelector<HTMLInputElement>('input[placeholder="Search agents"]')!, "amp code");
    await act(async () => { buttonWithText("Add “amp code”").click(); });
    const name = document.querySelector<HTMLInputElement>('input[placeholder="Goose"]')!;
    expect(name.value).toBe("Amp code");
    await type(document.querySelector<HTMLInputElement>('input[placeholder="~/.local/share/goose/sessions"]')!, "~/.amp/logs");
    await act(async () => { buttonWithText("Set up with bb").click(); });
    expect(sdk.rpc.call).not.toHaveBeenCalledWith("setAgentLogo", expect.anything());
    expect(sdk.navigate.toCompose).toHaveBeenCalledWith(expect.objectContaining({
      initialPrompt: expect.stringContaining('add the coding agent "Amp code" to Usage with the ID amp-code.'),
    }));
    expect(sdk.navigate.toCompose.mock.calls[0][0].initialPrompt).toContain("- Usage data: ~/.amp/logs");
  });

  it("opens a repair chat for a failing custom agent", async () => {
    await mount();
    await act(async () => { buttonWithText("Fix with bb").click(); });
    const prompt = sdk.navigate.toCompose.mock.calls[0][0].initialPrompt;
    expect(prompt).toContain("(ID goose)");
    expect(prompt).toContain("- Failing on: fedora (f)");
  });
});
