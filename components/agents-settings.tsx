import { settingsWindow } from "../lib/usage-days";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "../server";
import { cn } from "../lib/utils";
import { addCustomAgentPrompt, fixCustomAgentPrompt } from "../lib/custom-agent-prompt";
import { agentSlug, LOGO_FILE_TYPES, logoFromFile } from "../lib/logo-image";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { Icon, type IconName } from "./ui/icon";
import { Input } from "./ui/input";
import { ProviderLogo, ProviderLogoCatalog } from "./provider-logo";

export type SettingsAgent = z.infer<typeof rpcContract.agents.output>["agents"][number];

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const message = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;

export function AgentsSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [agents, setAgents] = useState<SettingsAgent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [undo, setUndo] = useState<SettingsAgent | null>(null);
  const [detected, setDetected] = useState<string[]>([]);
  const logoInput = useRef<HTMLInputElement>(null);
  const logoTarget = useRef<SettingsAgent | null>(null);
  const loadVersion = useRef(0);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    try {
      const result = await rpc.call("agents", settingsWindow());
      if (version !== loadVersion.current) return;
      setAgents(result.agents);
    } catch (reason) {
      if (version !== loadVersion.current) return;
      setError(message(reason, "Couldn't load your agents."));
    }
  }, [rpc]);
  useEffect(() => {
    void load();
    return () => { loadVersion.current++; };
  }, [load]);
  useRealtime("usage-updated", () => { void load(); });

  useEffect(() => {
    if (!adding) return;
    let cancelled = false;
    setDetected([]);
    void rpc.call("discoverAgents").then(ids => {
      if (!cancelled) setDetected(ids);
    }).catch(() => {}); // The catalog works when discovery is unavailable.
    return () => { cancelled = true; };
  }, [adding, rpc]);

  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), 8000);
    return () => window.clearTimeout(timer);
  }, [undo]);

  const setTracked = useCallback(async (agent: SettingsAgent, enabled: boolean) => {
    await rpc.call("setAgentTracked", { id: agent.id, enabled });
    loadVersion.current++;
    setAgents(current => current?.map(row => row.id === agent.id ? { ...row, enabled } : row) ?? current);
    setError(null);
    if (!enabled) {
      setSelected(null);
      setUndo(agent);
    } else {
      setUndo(current => current?.id === agent.id ? null : current);
    }
    void load();
  }, [rpc, load]);

  const openChat = (initialPrompt: string) => navigate.toCompose({ initialPrompt, focusPrompt: true, experimental_replacePrompt: true });

  const changeLogo = async (file: File | undefined) => {
    const agent = logoTarget.current;
    if (!file || !agent) return;
    try {
      await rpc.call("setAgentLogo", { id: agent.id.slice("custom-".length), logo: await logoFromFile(file) });
      setError(null);
      void load();
    } catch (reason) {
      setSelected(null);
      setError(message(reason, "Couldn't save that logo."));
    }
  };

  const catalog = useMemo(() => (agents ?? []).map(({ id, name, logoUrl }) => ({ id, name, ...(logoUrl ? { logoUrl } : {}) })), [agents]);

  if (!agents) {
    return error ? <ErrorLine message={error} onRetry={() => { setError(null); void load(); }} /> : (
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(13.5rem,1fr))] gap-2" aria-busy="true" aria-label="Loading agents">
        {Array.from({ length: 6 }, (_, index) => <li key={index} className="h-[3.75rem] animate-pulse rounded-lg bg-muted/40" />)}
      </ul>
    );
  }
  const tracked = agents.filter(agent => agent.enabled);
  const detail = tracked.find(agent => agent.id === selected);

  return (
    <ProviderLogoCatalog.Provider value={catalog}>
      <div className="flex flex-col gap-3 text-sm">
        {error ? <ErrorLine message={error} onDismiss={() => setError(null)} /> : null}
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(13.5rem,1fr))] gap-2">
          {tracked.map(agent => (
            <AgentTile key={agent.id} agent={agent} onOpen={() => setSelected(agent.id)} />
          ))}
          <li>
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="flex h-full min-h-[3.75rem] w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Icon name="Plus" className="size-4" aria-hidden="true" />
              <span className="font-medium">Add agent</span>
            </button>
          </li>
        </ul>
        {detail && <AgentDetails agent={detail}
          close={() => setSelected(null)}
          stop={() => setTracked(detail, false)}
          check={async () => { await rpc.call("syncAgent", { id: detail.id }); await load(); }}
          changeLogo={() => { logoTarget.current = detail; logoInput.current?.click(); }}
          openChat={prompt => { setSelected(null); openChat(prompt); }}
        />}
        {undo && (
          <div role="status" className="flex items-center justify-between rounded-lg bg-muted px-3 py-1 text-xs">
            Stopped tracking {undo.name}. History kept.
            <Button size="sm" variant="ghost" onClick={() => void setTracked(undo, true).catch(reason => setError(message(reason, "Couldn't resume tracking.")))}>Undo</Button>
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          Tokens cover the last 30 days. Usage checks logs every 15 minutes. Your history stays when you stop tracking.
        </p>
        <input ref={logoInput} type="file" accept={LOGO_FILE_TYPES} className="hidden" tabIndex={-1} aria-hidden="true"
          onChange={event => { void changeLogo(event.target.files?.[0]); event.target.value = ""; }} />
        <AddAgentDialog
          open={adding}
          onOpenChange={setAdding}
          agents={agents}
          detected={detected}
          onAdd={agent => setTracked(agent, true)}
          onSetupCustom={async ({ name, path, logo }) => {
            const id = agentSlug(name);
            if (agents.some(agent => agent.id === id || agent.id === `custom-${id}` || agentSlug(agent.name) === id)) {
              throw new Error("That agent already exists. Choose it from the catalog or use a different name.");
            }
            if (logo) await rpc.call("setAgentLogo", { id, logo, creating: true });
            setAdding(false);
            openChat(addCustomAgentPrompt({ id, name, path, logoUploaded: Boolean(logo) }));
          }}
        />
      </div>
    </ProviderLogoCatalog.Provider>
  );
}

function AgentMark({ agent, className }: { agent: Pick<SettingsAgent, "id" | "name">; className?: string }) {
  return (
    <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-md bg-muted/60", className)}>
      <ProviderLogo id={agent.id} name={agent.name} size="lg" fallback />
    </span>
  );
}

const machineList = (machines: Array<{ name: string }>) => {
  const names = machines.map(machine => machine.name);
  return names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
};
const formatDay = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  const sameYear = date.getUTCFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" });
};

// The tile's short status, plus a sentence that explains it on hover. A zero
// token count has several causes, and each gets its own words.
export function agentStatusText(agent: SettingsAgent): { label: string; hint: string | null } {
  const custom = agent.kind === "custom";
  switch (agent.status) {
    case "tracking":
      return { label: `${compact.format(agent.tokens30d)} tokens`, hint: "Tokens in the last 30 days." };
    case "idle":
      return { label: agent.lastUsedDay ? `Last used ${formatDay(agent.lastUsedDay)}` : "No recent usage", hint: "No usage in the last 30 days." };
    case "no-usage":
      return {
        label: "No usage yet",
        hint: custom
          ? `Connected on ${machineList(agent.foundOn)}, but its adapter hasn't reported any usage yet.`
          : `Found ${agent.source} on ${machineList(agent.foundOn)}, but it holds no token usage yet.`,
      };
    case "not-found":
      return {
        label: agent.missingOn.length === 1 ? `No logs on ${agent.missingOn[0]!.name}` : "No logs found",
        hint: `Looked for ${agent.source} on ${machineList(agent.missingOn)}. Stop tracking ${agent.name} if you don't use it.`,
      };
    case "cli-missing":
      return { label: "OpenCode CLI missing", hint: "Install the OpenCode CLI to check its local database." };
    case "checking":
      return { label: "Checking…", hint: "Looking for its logs on your machines." };
    case "offline":
      return {
        label: agent.offlineOn.length === 1 ? `${agent.offlineOn[0]!.name} offline` : "Machines offline",
        hint: `${machineList(agent.offlineOn)} ${agent.offlineOn.length === 1 ? "is" : "are"} offline. Usage scans again when ${agent.offlineOn.length === 1 ? "it reconnects" : "they reconnect"}.`,
      };
    case "failed": {
      const where = agent.failedMachines.length ? `Failed on ${machineList(agent.failedMachines)}` : "";
      return { label: agent.tokens30d ? `${compact.format(agent.tokens30d)} tokens` : "Sync failed", hint: [where, agent.error].filter(Boolean).join(": ") || null };
    }
    case "limits":
      return { label: "Plan limits", hint: `${agent.name} has no local usage logs. Its plan limits show with your subscriptions.` };
  }
}

function AgentTile({ agent, onOpen }: { agent: SettingsAgent; onOpen: () => void }) {
  const text = agentStatusText(agent);
  const partial = agent.status === "failed" && agent.tokens30d > 0;
  const checking = agent.refreshing || agent.status === "checking";
  return (
    <li>
      <button type="button" onClick={onOpen} aria-haspopup="dialog"
        className="group flex h-full min-h-[3.75rem] w-full items-center gap-3 rounded-lg border border-border/70 bg-card/30 px-3 py-2.5 text-left transition-colors hover:border-foreground/30 hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
        <AgentMark agent={agent} className={agent.status === "not-found" ? "opacity-60 grayscale" : undefined} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium leading-5">{agent.name}</span>
          <span className="flex items-center gap-1.5 text-xs leading-4 text-muted-foreground" title={text.hint ?? undefined}>
            {checking && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-muted-foreground" />}
            <span className={cn("truncate", agent.status === "failed" && !partial && "text-destructive", agent.status === "offline" && "text-amber-500")}>
              {agent.refreshing && !agent.tokens30d ? "Checking…" : text.label}
            </span>
            {partial && <span className="text-amber-500">Partial</span>}
          </span>
        </span>
        <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground/60 group-hover:text-foreground" aria-hidden="true" />
      </button>
    </li>
  );
}

const scanLabels: Record<string, string> = {
  ready: "Synced", "not-found": "No logs found", "no-data": "No usage yet", skipped: "OpenCode CLI missing",
  offline: "Offline", partial: "Incomplete", unavailable: "Sync failed", checking: "Checking…", paused: "Paused",
};

function AgentDetails({ agent, close, stop, check, changeLogo, openChat }: {
  agent: SettingsAgent;
  close: () => void;
  stop: () => Promise<void>;
  check: () => Promise<void>;
  changeLogo: () => void;
  openChat: (prompt: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const custom = agent.kind === "custom";
  const slug = agent.id.slice("custom-".length);
  const text = agentStatusText(agent);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try { await action(); }
    catch (reason) { setError(message(reason, "Couldn't update this agent.")); }
    finally { setBusy(false); }
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="max-h-[85dvh] gap-4 overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <AgentMark agent={agent} />
            <div className="min-w-0 text-left">
              <DialogTitle className="break-words">{agent.name}</DialogTitle>
              <DialogDescription className="mt-1 text-xs">
                {agent.tokens30d ? agent.tokens30d.toLocaleString() + " tokens in the last 30 days" : text.label}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        {agent.status === "limits" ? <p className="text-sm text-muted-foreground">{text.hint}</p> : (
          <>
            <div className="text-xs text-muted-foreground">
              {custom ? "Custom usage adapter" : <code className="break-all">{agent.source}</code>}
              {agent.status === "not-found" && <p className="mt-2">{agent.suggestStop ? "No logs in three or more consecutive checks. If you don’t use this agent, stop tracking to skip future checks." : "Usage will start counting tokens when logs appear."}</p>}
              {agent.status === "cli-missing" && <p className="mt-2">{text.hint}</p>}
            </div>
            <ul className="divide-y divide-border rounded-lg border border-border px-3 text-xs">
              {agent.machines.map(machine => (
                <li key={machine.id} className="py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="break-all font-medium">{machine.name}</span>
                    <span className={cn("text-muted-foreground", ["partial", "unavailable"].includes(machine.status) && "text-destructive")}>
                      {machine.tokens30d > 0 && `${compact.format(machine.tokens30d)} tokens · `}
                      {scanLabels[machine.status] ?? machine.status}
                    </span>
                  </div>
                  {machine.lastSuccessAt && <p className="mt-1 text-muted-foreground">Last successful check {new Date(machine.lastSuccessAt).toLocaleString()}</p>}
                  {machine.error && <p className="mt-1 break-words text-destructive">{machine.error}</p>}
                </li>
              ))}
              {!agent.machines.length && <li className="py-3 text-muted-foreground">No machines available.</li>}
            </ul>
          </>
        )}
        {custom && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={changeLogo}>Change logo</Button>
            {agent.status === "failed" && (
              <Button size="sm" variant="outline" onClick={() => openChat(fixCustomAgentPrompt({
                id: slug, name: agent.name, machines: agent.failedMachines, error: agent.error,
              }))}>Fix with bb</Button>
            )}
            {agent.newMachines.length > 0 && (
              <Button size="sm" variant="outline" onClick={() => openChat(addCustomAgentPrompt({
                id: slug, name: agent.name, path: "", logoUploaded: Boolean(agent.logoUrl), machines: agent.newMachines,
              }))}>Check other machines ({agent.newMachines.length})</Button>
            )}
          </div>
        )}
        {(error || agent.refreshError) && <p role="alert" className="text-xs text-destructive">{error || agent.refreshError}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <Button variant="ghost" size="sm" className="text-destructive" disabled={busy} onClick={() => void run(stop)}>Stop tracking</Button>
          {agent.status !== "limits" && <Button size="sm" disabled={busy || agent.refreshing} onClick={() => void run(check)}>
            {agent.refreshing ? "Checking…" : "Check again"}
          </Button>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function TileAction({ icon, label, onClick }: { icon: IconName; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
      <Icon name={icon} className="size-3.5" aria-hidden="true" />
    </button>
  );
}

function ErrorLine({ message, onRetry, onDismiss }: { message: string; onRetry?: () => void; onDismiss?: () => void }) {
  return (
    <p role="alert" className="flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <Icon name="AlertCircle" className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onRetry ? <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button> : null}
      {onDismiss ? <TileAction icon="X" label="Dismiss" onClick={onDismiss} /> : null}
    </p>
  );
}

export function AddAgentDialog({ open, onOpenChange, agents, detected = [], onAdd, onSetupCustom }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agents: SettingsAgent[];
  detected?: string[];
  onAdd: (agent: SettingsAgent) => Promise<void>;
  onSetupCustom: (input: { name: string; path: string; logo: string | null }) => Promise<void>;
}) {
  const [view, setView] = useState<"catalog" | "custom">("catalog");
  const [query, setQuery] = useState("");
  const [saves, setSaves] = useState<Record<string, "pending" | "added" | "error">>({});
  const [failure, setFailure] = useState<string | null>(null);
  async function add(agent: SettingsAgent) {
    const update = (state: "pending" | "added" | "error") => setSaves(current => ({ ...current, [agent.id]: state }));
    update("pending");
    setFailure(null);
    try {
      await onAdd(agent);
      update("added");
    } catch (reason) {
      update("error");
      setFailure(message(reason, `Couldn't add ${agent.name}.`));
    }
  }
  useEffect(() => {
    if (!open) return;
    setView("catalog");
    setQuery("");
    setSaves({});
    setFailure(null);
  }, [open]);

  // Agents added while the dialog is open stay in place, marked as added.
  const needle = query.trim().toLowerCase();
  const matches = agents.filter(agent => {
    const id = agent.id.replace(/^custom-/, "");
    if (needle && (id === agentSlug(needle) || agentSlug(agent.name) === agentSlug(needle))) return true;
    return (!agent.enabled || saves[agent.id]) && (!needle || `${agent.name} ${agent.description}`.toLowerCase().includes(needle));
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl gap-0 p-0 sm:max-w-xl">
        {view === "catalog" ? (
          <>
            <DialogHeader className="px-5 pb-3 pt-5">
              <DialogTitle>Add a coding agent</DialogTitle>
              <DialogDescription>Choose an agent to start tracking usage or plan limits.</DialogDescription>
            </DialogHeader>
            <div className="px-5 pb-3">
              <label className="relative flex items-center">
                <Icon name="Search" className="pointer-events-none absolute left-3 size-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="sr-only">Search agents</span>
                <Input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search agents" className="h-9 pl-8" />
              </label>
            </div>
            {failure && <p role="alert" className="px-5 pb-3 text-xs text-destructive">{failure}</p>}
            <div className="max-h-[min(24rem,60vh)] overflow-y-auto px-5 pb-5">
              <ul className="grid gap-2 sm:grid-cols-2">
                {matches.map(agent => {
                  const state = saves[agent.id];
                  const isAdded = state === "added";
                  const pending = state === "pending";
                  const existing = agent.enabled && !isAdded && !pending;
                  return (
                    <li key={agent.id}>
                      <button
                        type="button"
                        disabled={isAdded || pending || existing}
                        aria-label={existing ? `${agent.name} already tracked` : pending ? `Adding ${agent.name}` : isAdded ? `${agent.name} added` : `Add ${agent.name}`}
                        onClick={() => void add(agent)}
                        className="group flex w-full items-center gap-3 rounded-lg border border-border/70 px-3 py-2.5 text-left transition-colors hover:border-foreground/20 hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:hover:border-border/70 disabled:hover:bg-transparent"
                      >
                        <AgentMark agent={agent} />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium leading-5">{agent.name}</span>
                          <span className="truncate text-xs leading-4 text-muted-foreground">{existing ? "Already tracking" : detected.includes(agent.id) ? "Detected locally" : agent.description}</span>
                        </span>
                        {pending || state === "error" ? (
                          <span className="text-xs">{pending ? "Adding…" : "Retry"}</span>
                        ) : existing ? <Icon name="Check" className="size-4" aria-hidden="true" /> : isAdded ? (
                          <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-emerald-500">
                            <Icon name="Check" className="size-3.5" aria-hidden="true" />Added
                          </span>
                        ) : (
                          <Icon name="Plus" className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden="true" />
                        )}
                      </button>
                    </li>
                  );
                })}
                <li className={matches.length % 2 === 0 ? "sm:col-span-2" : undefined}>
                  <button
                    type="button"
                    onClick={() => setView("custom")}
                    className="group flex w-full items-center gap-3 rounded-lg border border-dashed border-border px-3 py-2.5 text-left transition-colors hover:border-foreground/30 hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-dashed border-border text-muted-foreground group-hover:text-foreground">
                      <Icon name="Plus" className="size-4" aria-hidden="true" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium leading-5">
                        {needle && matches.length === 0 ? `Add “${query.trim()}”` : "Another agent"}
                      </span>
                      <span className="truncate text-xs leading-4 text-muted-foreground">Set up any agent with bb</span>
                    </span>
                    <Icon name="ChevronRight" className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </button>
                </li>
              </ul>
            </div>
          </>
        ) : (
          <CustomAgentForm initialName={matches.length === 0 ? query.trim().replace(/^./, letter => letter.toUpperCase()) : ""} onBack={() => setView("catalog")} onSubmit={onSetupCustom} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function CustomAgentForm({ initialName, onBack, onSubmit }: {
  initialName: string;
  onBack: () => void;
  onSubmit: (input: { name: string; path: string; logo: string | null }) => Promise<void>;
}) {
  const [name, setName] = useState(initialName);
  const [path, setPath] = useState("");
  const [logo, setLogo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const initial = Array.from(name.trim())[0]?.toUpperCase();

  return (
    <form
      className="flex flex-col"
      onSubmit={async event => {
        event.preventDefault();
        if (!name.trim() || busy) return;
        setBusy(true);
        try {
          await onSubmit({ name: name.trim(), path, logo });
        } catch (reason) {
          setError(message(reason, "Couldn't start the setup."));
          setBusy(false);
        }
      }}
    >
      <DialogHeader className="gap-1 px-5 pb-4 pt-5">
        <button type="button" onClick={onBack}
          className="-ml-1 mb-1 flex w-fit items-center gap-1 rounded px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
          <Icon name="ChevronLeft" className="size-3.5" aria-hidden="true" />All agents
        </button>
        <DialogTitle>Add another agent</DialogTitle>
        <DialogDescription>bb opens a chat, finds the agent on your connected machines, and connects it.</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4 px-5 pb-5">
        <div className="flex items-end gap-4">
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              aria-label={logo ? "Change logo" : "Upload logo"}
              className="group relative flex size-16 items-center justify-center overflow-hidden rounded-xl border border-dashed border-border bg-muted/30 text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {logo ? <img src={logo} alt="" className="size-10 object-contain" />
                : initial ? <span className="text-xl font-semibold">{initial}</span>
                : <Icon name="ImageUpload" className="size-5" aria-hidden="true" />}
              <span className="absolute inset-0 flex items-center justify-center bg-background/80 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                <Icon name="ImageUpload" className="size-4" aria-hidden="true" />
              </span>
            </button>
            {logo ? (
              <button type="button" onClick={() => setLogo(null)} className="text-xs text-muted-foreground hover:text-foreground">Remove</button>
            ) : <span className="text-xs text-muted-foreground">Logo</span>}
            <input ref={fileInput} type="file" accept={LOGO_FILE_TYPES} className="hidden" tabIndex={-1} aria-hidden="true"
              onChange={async event => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                try { setLogo(await logoFromFile(file)); setError(null); } catch (reason) { setError(message(reason, "That image couldn't be read.")); }
              }} />
          </div>
          <label className="flex min-w-0 flex-1 flex-col gap-1.5 pb-[1.375rem]">
            <span className="text-xs font-medium">Name</span>
            <Input autoFocus value={name} maxLength={80} placeholder="Goose" onChange={event => setName(event.target.value)} />
          </label>
        </div>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium">Usage logs <span className="font-normal text-muted-foreground">· optional</span></span>
          <Input value={path} maxLength={500} placeholder="~/.local/share/goose/sessions" onChange={event => setPath(event.target.value)} />
          <span className="text-xs text-muted-foreground">Leave it empty and bb will look for them. Without a logo, bb finds the official one.</span>
        </label>
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-border/70 px-5 py-3">
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>Back</Button>
        <Button type="submit" size="sm" disabled={!name.trim() || busy}>Set up with bb</Button>
      </div>
    </form>
  );
}
