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

const { AgentsSettings, agentStatusText } = await import("./agents-settings");
type SettingsAgent = import("./agents-settings").SettingsAgent;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent = (id: string, name: string, enabled: boolean, extra = {}) => ({
  id, name, kind: "builtin", primary: enabled, description: `${name} sessions`, source: `~/.${id}`, enabled,
  tokens30d: 0, lastUsedDay: null, machines: [], newMachines: [], suggestStop: false, refreshing: false, refreshError: null, status: "checking", error: null, failedMachines: [], foundOn: [], missingOn: [], offlineOn: [], ...extra,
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
    if (method === "discoverAgents") return ["copilot"];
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

describe("agent status text", () => {
  const fedora = { id: "f", name: "fedora" };
  const laptop = { id: "l", name: "Laptop" };
  it("tells apart every reason a tile shows no tokens", () => {
    const text = (extra: object) => agentStatusText(agent("antigravity", "Antigravity", true, extra) as SettingsAgent);
    expect(text({ status: "not-found", missingOn: [fedora] })).toEqual({
      label: "No logs on fedora", hint: "Looked for ~/.antigravity on fedora. Stop tracking Antigravity if you don't use it.",
    });
    expect(text({ status: "not-found", missingOn: [fedora, laptop] }).label).toBe("No logs found");
    expect(text({ status: "no-usage", foundOn: [laptop] }).hint).toBe("Found ~/.antigravity on Laptop, but it holds no token usage yet.");
    expect(text({ status: "idle", lastUsedDay: "2020-11-02" }).label).toMatch(/^Last used .*2020/);
    expect(text({ status: "checking" }).label).toBe("Checking…");
    expect(text({ status: "offline", offlineOn: [fedora] }).hint).toBe("fedora is offline. Usage scans again when it reconnects.");
  });
});

describe("coding agents settings", () => {
  it("shows tracked agents with their 30-day tokens and sync problems", async () => {
    await mount();
    expect(container.textContent).toContain("412.3M tokens");
    expect(container.textContent).toContain("Sync failed");
    expect(container.textContent).not.toContain("GitHub Copilot");
    await act(async () => { buttonWithText("Codex").click(); });
    await act(async () => { buttonWithText("Check again").click(); });
    expect(sdk.rpc.call).toHaveBeenCalledWith("syncAgent", { id: "codex" });
    expect(sdk.rpc.call).toHaveBeenCalledWith("agents", expect.objectContaining({ start: expect.any(String), end: expect.any(String) }));
  });

  it("stops tracking from details and supports undo", async () => {
    await mount();
    await act(async () => { buttonWithText("Codex").click(); });
    await act(async () => { buttonWithText("Stop tracking").click(); });
    expect(sdk.rpc.call).toHaveBeenCalledWith("setAgentTracked", { id: "codex", enabled: false });
    expect(buttonWithText("Codex")).toBeUndefined();
    await act(async () => { buttonWithText("Undo").click(); });
    expect(buttonWithText("Codex")).toBeTruthy();
  });

  it("keeps the token count visible alongside a partial sync", async () => {
    agents[1].tokens30d = 800;
    await mount();
    expect(buttonWithText("Grok Agent").textContent).toContain("800 tokens");
    expect(buttonWithText("Grok Agent").textContent).toContain("Partial");
  });

  it("reports a rejected add inside the catalog and lets the user retry", async () => {
    await mount();
    await act(async () => { buttonWithText("Add agent").click(); });
    expect(button("Add GitHub Copilot")!.textContent).toContain("Detected");
    sdk.rpc.call.mockRejectedValueOnce(new Error("Save failed"));
    await act(async () => { button("Add GitHub Copilot")!.click(); });
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("Save failed");
    expect(button("GitHub Copilot added")).toBeNull();
    await act(async () => { button("Add GitHub Copilot")!.click(); });
    expect(button("GitHub Copilot added")).toBeTruthy();
  });

  it("shows tracked matches and rejects duplicate IDs from the manual form", async () => {
    await mount();
    await act(async () => { buttonWithText("Add agent").click(); });
    await type(document.querySelector<HTMLInputElement>('input[placeholder="Search agents"]')!, "codex");
    expect(button("Codex already tracked")?.disabled).toBe(true);
    expect(buttonWithText("Add “codex”")).toBeUndefined();
    await act(async () => { buttonWithText("Another agent").click(); });
    await type(document.querySelector<HTMLInputElement>('input[placeholder="Goose"]')!, "GOOSE!");
    await act(async () => { buttonWithText("Set up with bb").click(); });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("already exists");
    expect(sdk.navigate.toCompose).not.toHaveBeenCalled();
  });

  it("adds a catalog agent in one click and keeps it marked as added", async () => {
    await mount();
    await act(async () => { buttonWithText("Add agent").click(); });
    await act(async () => { button("Add GitHub Copilot")!.click(); });
    expect(sdk.rpc.call).toHaveBeenCalledWith("setAgentTracked", { id: "copilot", enabled: true });
    expect(button("GitHub Copilot added")).not.toBeNull();
    expect(container.textContent).toContain("GitHub Copilot");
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
    await act(async () => { buttonWithText("Goose").click(); });
    await act(async () => { buttonWithText("Fix with bb").click(); });
    const prompt = sdk.navigate.toCompose.mock.calls[0][0].initialPrompt;
    expect(prompt).toContain("(ID goose)");
    expect(prompt).toContain("- Failing on: fedora (f)");
  });
});
