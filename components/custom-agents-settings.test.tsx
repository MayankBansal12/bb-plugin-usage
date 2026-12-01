// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  rpc: { call: vi.fn() },
  navigate: { toCompose: vi.fn() },
  refresh: () => {},
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => sdk.rpc,
  useBbNavigate: () => sdk.navigate,
  useRealtime: (_event: string, callback: () => void) => { sdk.refresh = callback; },
}));

const { CustomAgentsSettings, groupCustomAgents } = await import("./custom-agents-settings");
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;
const machines = [
  { id: "laptop", name: "Laptop", status: "connected" },
  { id: "server", name: "Server", status: "connected" },
];
async function mount() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(<CustomAgentsSettings />); });
}
async function fill(placeholder: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const checkboxes = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'));
const submit = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
async function send() {
  await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

beforeEach(() => {
  // jsdom has no layout; Radix only uses this observer to size its hidden input.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  sdk.rpc.call.mockReset().mockResolvedValue({ machines, sources: [] });
  sdk.navigate.toCompose.mockReset();
});
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  container?.remove();
  vi.unstubAllGlobals();
});

describe("custom agents settings section", () => {
  it("blocks stale setup after a load error and lets the user retry", async () => {
    await mount();
    await fill("Goose", "Goose");
    expect(submit().disabled).toBe(false);
    sdk.rpc.call.mockRejectedValue(new Error("Host list unavailable"));
    await act(async () => { sdk.refresh(); });
    expect(submit().disabled).toBe(true);
    await send();
    expect(sdk.navigate.toCompose).not.toHaveBeenCalled();
    sdk.rpc.call.mockResolvedValue({ machines, sources: [] });
    const retry = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Retry")!;
    await act(async () => { retry.click(); });
    expect(submit().disabled).toBe(false);
    expect(container.textContent).not.toContain("Host list unavailable");
  });
  it("shows unreachable machines without offering an adapter repair", async () => {
    sdk.rpc.call.mockResolvedValue({ machines: [{ ...machines[0], status: "disconnected" }], sources: [
      { id: "goose", name: "Goose", machineId: "laptop", machineName: "Laptop", enabled: true, status: "unavailable", error: "Scan failed" },
      { id: "goose", name: "Goose", machineId: "removed", machineName: "Old server", enabled: true, status: "unavailable", error: "Machine is no longer enrolled." },
    ] });
    await mount();
    expect(container.textContent).toContain("Laptop · Machine offline");
    expect(container.textContent).toContain("Old server · Machine removed");
    expect(container.textContent).not.toContain("Fix with bb");
  });

  it("asks only for a name, a usage data path and machines", () => {
    const html = renderToStaticMarkup(<CustomAgentsSettings />);
    expect(html).toContain(">Name<");
    expect(html).toContain(">Usage data path<");
    expect(html).toContain(">Machines<");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Add with bb/);
  });
  it("groups one agent across machines and uses the dashboard's logo choice", () => {
    const source = (machineId: string, logoUrl = "") => ({ id: "goose", name: "Goose", machineId, machineName: machineId, enabled: true, logoUrl });
    const [agent, ...rest] = groupCustomAgents([source("c", "https://other.example/x.svg"), source("a"), source("b", "https://goose.example/logo.svg")]);
    expect(rest).toEqual([]);
    expect(agent.sources.map(row => row.machineId)).toEqual(["c", "a", "b"]);
    expect(agent.logoUrl).toBe("https://goose.example/logo.svg");
  });
  it("opens the composer for connected machines and excludes a chosen machine that goes offline", async () => {
    await mount();
    expect(checkboxes().map(box => box.getAttribute("aria-checked"))).toEqual(["true", "true"]);
    expect(submit().disabled).toBe(true);
    await fill("Goose", "Goose");
    await send();
    expect(sdk.navigate.toCompose).toHaveBeenLastCalledWith({
      initialPrompt: expect.stringContaining("- Machines: Laptop (laptop), Server (server)"), focusPrompt: true, experimental_replacePrompt: true,
    });
    // Make the selection explicit, then disconnect its only chosen machine.
    await act(async () => { checkboxes()[1].click(); });
    sdk.rpc.call.mockResolvedValue({ machines: [{ ...machines[0], status: "disconnected" }, machines[1]], sources: [] });
    await act(async () => { sdk.refresh(); });
    expect(checkboxes()[0].disabled).toBe(true);
    expect(checkboxes()[0].getAttribute("aria-checked")).toBe("false");
    expect(submit().disabled).toBe(true);
    sdk.navigate.toCompose.mockClear();
    await send();
    expect(sdk.navigate.toCompose).not.toHaveBeenCalled();
    await act(async () => { checkboxes()[1].click(); });
    await send();
    expect(sdk.navigate.toCompose).toHaveBeenCalledWith({
      initialPrompt: expect.stringContaining("- Machines: Server (server)\n"), focusPrompt: true, experimental_replacePrompt: true,
    });
  });
  it("shows an empty result and a failed load without leaving a loading message", async () => {
    sdk.rpc.call.mockResolvedValue({ machines: [], sources: [] });
    await mount();
    expect(container.textContent).toContain("No machines enrolled.");
    sdk.rpc.call.mockRejectedValue(new Error("Host list unavailable"));
    await act(async () => { sdk.refresh(); });
    expect(container.textContent).toContain("Host list unavailable");
    expect(container.textContent).not.toContain("Loading machines");
    expect(submit().disabled).toBe(true);
  });
  it("keeps the newest machine state when a previous refresh finishes late", async () => {
    let resolveOld!: (value: unknown) => void;
    sdk.rpc.call.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    await mount();
    expect(container.textContent).toContain("Loading machines");
    sdk.rpc.call.mockResolvedValue({ machines: [], sources: [] });
    await act(async () => { sdk.refresh(); });
    await act(async () => { resolveOld({ machines, sources: [] }); });
    expect(container.textContent).toContain("No machines enrolled.");
    expect(checkboxes()).toHaveLength(0);
  });
  it("offers repair only for failed machines, leaving paused sources alone", async () => {
    sdk.rpc.call.mockResolvedValue({ machines, sources: [
      { id: "goose", name: "Goose", machineId: "laptop", machineName: "Laptop", enabled: false, status: "unavailable", error: "Old error" },
      { id: "goose", name: "Goose", machineId: "server", machineName: "Server", enabled: true, status: "unavailable", error: "Missing adapter" },
    ] });
    await mount();
    expect(container.textContent).toContain("Paused");
    const fix = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Fix with bb")!;
    await act(async () => { fix.click(); });
    expect(sdk.navigate.toCompose).toHaveBeenCalledWith({
      initialPrompt: expect.any(String), focusPrompt: true, experimental_replacePrompt: true,
    });
    const prompt = sdk.navigate.toCompose.mock.calls[0][0].initialPrompt;
    expect(prompt).toContain("- Failing on: Server (server)");
    expect(prompt).toContain("Missing adapter");
    expect(prompt).not.toContain("Laptop");
  });
});
