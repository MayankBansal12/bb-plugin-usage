import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
  const logoInput = useRef<HTMLInputElement>(null);
  const logoTarget = useRef<SettingsAgent | null>(null);
  const loadVersion = useRef(0);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    try {
      const result = await rpc.call("agents");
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

  const setTracked = useCallback(async (agent: SettingsAgent, enabled: boolean) => {
    loadVersion.current++; // A reload already in flight must not undo this.
    setAgents(current => current?.map(row => row.id === agent.id ? { ...row, enabled } : row) ?? current);
    try {
      await rpc.call("setAgentTracked", { id: agent.id, enabled });
      setError(null);
    } catch (reason) {
      setError(message(reason, `Couldn't update ${agent.name}.`));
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

  return (
    <ProviderLogoCatalog.Provider value={catalog}>
      <div className="flex flex-col gap-3 text-sm">
        {error ? <ErrorLine message={error} onDismiss={() => setError(null)} /> : null}
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(13.5rem,1fr))] gap-2">
          {tracked.map(agent => (
            <AgentTile
              key={agent.id}
              agent={agent}
              onRemove={() => { void setTracked(agent, false); }}
              onChangeLogo={agent.kind === "custom" ? () => { logoTarget.current = agent; logoInput.current?.click(); } : undefined}
              onFix={agent.kind === "custom" ? () => openChat(fixCustomAgentPrompt({
                id: agent.id.slice("custom-".length), name: agent.name, error: agent.error, machines: agent.failedMachines,
              })) : undefined}
            />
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
        <p className="text-xs text-muted-foreground">
          Token counts cover the last 30 days. Usage reads each agent's local logs every 15 minutes; removing an agent stops that and keeps its history.
        </p>
        <input ref={logoInput} type="file" accept={LOGO_FILE_TYPES} className="hidden" tabIndex={-1} aria-hidden="true"
          onChange={event => { void changeLogo(event.target.files?.[0]); event.target.value = ""; }} />
        <AddAgentDialog
          open={adding}
          onOpenChange={setAdding}
          agents={agents}
          onAdd={agent => { void setTracked(agent, true); }}
          onSetupCustom={async ({ name, path, logo }) => {
            const id = agentSlug(name);
            if (logo) await rpc.call("setAgentLogo", { id, logo });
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
        hint: `Looked for ${agent.source} on ${machineList(agent.missingOn)}. Remove ${agent.name} if you don't use it.`,
      };
    case "checking":
      return { label: "Checking…", hint: "Looking for its logs on your machines." };
    case "offline":
      return {
        label: agent.offlineOn.length === 1 ? `${agent.offlineOn[0]!.name} offline` : "Machines offline",
        hint: `${machineList(agent.offlineOn)} ${agent.offlineOn.length === 1 ? "is" : "are"} offline. Usage scans again when ${agent.offlineOn.length === 1 ? "it reconnects" : "they reconnect"}.`,
      };
    case "failed": {
      const where = agent.failedMachines.length ? `Failed on ${machineList(agent.failedMachines)}` : "";
      return { label: "Sync failed", hint: [where, agent.error].filter(Boolean).join(": ") || null };
    }
    case "limits":
      return { label: "Plan limits", hint: `${agent.name} has no local usage logs. Its plan limits show with your subscriptions.` };
  }
}

function AgentTile({ agent, onRemove, onChangeLogo, onFix }: {
  agent: SettingsAgent;
  onRemove: () => void;
  onChangeLogo?: () => void;
  onFix?: () => void;
}) {
  const text = agentStatusText(agent);
  const dot = agent.status === "failed" ? "bg-destructive" : agent.status === "offline" ? "bg-amber-500"
    : agent.status === "checking" ? "animate-pulse bg-muted-foreground" : null;
  const status: ReactNode = (
    <span className={cn("flex min-w-0 items-center gap-1.5", agent.status === "failed" && "text-destructive")} title={text.hint ?? undefined}>
      {dot ? <span className={cn("size-1.5 shrink-0 rounded-full", dot)} aria-hidden="true" /> : null}
      <span className="truncate">{text.label}</span>
      {text.hint ? <span className="sr-only">. {text.hint}</span> : null}
    </span>
  );
  return (
    <li className="group relative flex min-h-[3.75rem] items-center gap-3 rounded-lg border border-border/70 bg-card/30 px-3 py-2.5">
      <AgentMark agent={agent} className={agent.status === "not-found" ? "opacity-50 grayscale" : undefined} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium leading-5">{agent.name}</span>
        <span className="flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground">
          <span className="min-w-0 truncate">{status}</span>
          {agent.status === "failed" && onFix ? (
            <button type="button" onClick={onFix} className="shrink-0 font-medium text-foreground underline-offset-2 hover:underline">Fix with bb</button>
          ) : null}
        </span>
      </span>
      {/* Names and numbers keep the full width until the tile is hovered; touch screens always show the actions. */}
      <span className="-my-1 -mr-1.5 flex shrink-0 items-center [@media(hover:hover)]:hidden [@media(hover:hover)]:group-hover:flex [@media(hover:hover)]:group-focus-within:flex">
        {onChangeLogo ? <TileAction icon="ImageUpload" label={`Change ${agent.name} logo`} onClick={onChangeLogo} /> : null}
        <TileAction icon="X" label={`Remove ${agent.name}`} onClick={onRemove} />
      </span>
    </li>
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

export function AddAgentDialog({ open, onOpenChange, agents, onAdd, onSetupCustom }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agents: SettingsAgent[];
  onAdd: (agent: SettingsAgent) => void;
  onSetupCustom: (input: { name: string; path: string; logo: string | null }) => Promise<void>;
}) {
  const [view, setView] = useState<"catalog" | "custom">("catalog");
  const [query, setQuery] = useState("");
  const [added, setAdded] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!open) return;
    setView("catalog");
    setQuery("");
    setAdded(new Set());
  }, [open]);

  // Agents added while the dialog is open stay in place, marked as added.
  const available = agents.filter(agent => !agent.enabled || added.has(agent.id));
  const needle = query.trim().toLowerCase();
  const matches = available.filter(agent => !needle || `${agent.name} ${agent.description}`.toLowerCase().includes(needle));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl gap-0 p-0 sm:max-w-xl">
        {view === "catalog" ? (
          <>
            <DialogHeader className="px-5 pb-3 pt-5">
              <DialogTitle>Add a coding agent</DialogTitle>
              <DialogDescription>Pick an agent to track its tokens and cost.</DialogDescription>
            </DialogHeader>
            <div className="px-5 pb-3">
              <label className="relative flex items-center">
                <Icon name="Search" className="pointer-events-none absolute left-3 size-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="sr-only">Search agents</span>
                <Input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search agents" className="h-9 pl-8" />
              </label>
            </div>
            <div className="max-h-[min(24rem,60vh)] overflow-y-auto px-5 pb-5">
              <ul className="grid gap-2 sm:grid-cols-2">
                {matches.map(agent => {
                  const isAdded = added.has(agent.id);
                  return (
                    <li key={agent.id}>
                      <button
                        type="button"
                        disabled={isAdded}
                        aria-label={isAdded ? `${agent.name} added` : `Add ${agent.name}`}
                        onClick={() => { setAdded(current => new Set(current).add(agent.id)); onAdd(agent); }}
                        className="group flex w-full items-center gap-3 rounded-lg border border-border/70 px-3 py-2.5 text-left transition-colors hover:border-foreground/20 hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:hover:border-border/70 disabled:hover:bg-transparent"
                      >
                        <AgentMark agent={agent} />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-sm font-medium leading-5">{agent.name}</span>
                          <span className="truncate text-xs leading-4 text-muted-foreground">{agent.description}</span>
                        </span>
                        {isAdded ? (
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
