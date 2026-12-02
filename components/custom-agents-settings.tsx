import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Icon } from "./ui/icon";
import { Input } from "./ui/input";
import { ProviderLogo, ProviderLogoCatalog } from "./provider-logo";
import { customAgentLogos } from "../lib/agent-logo";
import { addCustomAgentPrompt, fixCustomAgentPrompt } from "../lib/custom-agent-prompt";

type Machine = { id: string; name: string; status?: string };
type CustomSource = {
  id: string; name: string; machineId: string; machineName: string;
  enabled: boolean; logoUrl?: string; status?: string; recordCount?: number; error?: string | null;
};
type CustomAgent = { id: string; name: string; logoUrl?: string; sources: CustomSource[] };

const STATUS_DOT: Record<string, string> = {
  ready: "bg-emerald-500", "no-data": "bg-muted-foreground/50", offline: "bg-amber-500",
  unavailable: "bg-destructive", removed: "bg-muted-foreground/50", paused: "bg-muted-foreground/30",
};
const STATUS_TEXT: Record<string, string> = {
  ready: "Tracking", "no-data": "Waiting for usage", offline: "Machine offline", unavailable: "Sync failed", removed: "Machine removed", paused: "Paused",
};
const sourceStatus = (source: CustomSource) => source.enabled ? source.status ?? "no-data" : "paused";
const connected = (machine: Machine) => machine.status === "connected";

// One dashboard agent per slug, however many machines it runs on. Like the
// dashboard, the shared logo is the first saved URL by machine ID.
export function groupCustomAgents(sources: CustomSource[]): CustomAgent[] {
  const agents = new Map<string, CustomAgent>();
  for (const source of sources) {
    const agent = agents.get(source.id) ?? { id: source.id, name: source.name, sources: [] };
    agent.sources.push(source);
    agents.set(source.id, agent);
  }
  const logos = customAgentLogos(sources);
  for (const agent of agents.values()) agent.logoUrl = logos.get(`custom-${agent.id}`);
  return [...agents.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function CustomAgentsSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [sources, setSources] = useState<CustomSource[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const loadVersion = useRef(0);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    try {
      const result = await rpc.call("customSources");
      if (version !== loadVersion.current) return;
      setMachines(result.machines);
      setSources(result.sources);
      setLoadError(null);
    } catch (error) {
      if (version !== loadVersion.current) return;
      setLoadError(error instanceof Error ? error.message : "Could not load custom agents.");
    }
  }, [rpc]);
  useEffect(() => {
    void load();
    return () => { loadVersion.current++; };
  }, [load]);
  useRealtime("usage-updated", () => { void load(); });

  // Every connected machine is selected until the user changes the choice.
  const chosen = selected ?? new Set(machines.filter(connected).map(machine => machine.id));
  const toggle = (id: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(id); else next.delete(id);
    setSelected(next);
  };
  const targets = machines.filter(machine => connected(machine) && chosen.has(machine.id));
  const canAdd = !loadError && name.trim().length > 0 && targets.length > 0;

  const openChat = (initialPrompt: string) => navigate.toCompose({ initialPrompt, focusPrompt: true, experimental_replacePrompt: true });
  const agents = useMemo(() => groupCustomAgents(sources ?? []), [sources]);
  const logoCatalog = useMemo(() => agents.map(agent => ({
    id: `custom-${agent.id}`, name: agent.name, ...(agent.logoUrl ? { logoUrl: agent.logoUrl } : {}),
  })), [agents]);

  return (
    <div className="flex flex-col gap-5 text-sm">
      <form
        className="flex flex-col gap-3"
        onSubmit={event => {
          event.preventDefault();
          if (canAdd) openChat(addCustomAgentPrompt({ name, path, machines: targets }));
        }}
      >
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]">
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Name</span>
            <Input value={name} maxLength={80} placeholder="Goose" onChange={event => setName(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Usage data path</span>
            <Input value={path} maxLength={500} placeholder="~/.local/share/goose/sessions (optional)" onChange={event => setPath(event.target.value)} />
          </label>
        </div>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1.5 text-xs font-medium text-muted-foreground">Machines</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {machines.length === 0 ? <span className="text-xs text-muted-foreground">
              {loadError ? "Could not load machines." : sources === null ? "Loading machines…" : "No machines enrolled."}
            </span> : machines.map(machine => (
              <label key={machine.id} className={`flex items-center gap-2 ${connected(machine) ? "" : "opacity-50"}`}>
                <Checkbox
                  checked={connected(machine) && chosen.has(machine.id)}
                  disabled={!connected(machine)}
                  onCheckedChange={value => toggle(machine.id, value === true)}
                />
                <span>{machine.name}{connected(machine) ? "" : " (offline)"}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={!canAdd}>
            <Icon name="Plus" className="size-3.5" aria-hidden="true" />
            Add with bb
          </Button>
          <span className="text-xs text-muted-foreground">Opens a chat where bb connects the agent and finds its logo.</span>
        </div>
      </form>

      {loadError ? (
        <p className="flex items-center gap-1.5 text-xs text-destructive">
          <Icon name="AlertCircle" className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{loadError}</span>
          <Button size="sm" variant="outline" onClick={() => { void load(); }}>Retry</Button>
        </p>
      ) : agents.length > 0 ? (
        <ProviderLogoCatalog.Provider value={logoCatalog}>
          <ul className="flex flex-col divide-y divide-border/70 border-t border-border/70">
            {agents.map(agent => {
              const failed = agent.sources.filter(source => sourceStatus(source) === "unavailable" && machines.some(machine => machine.id === source.machineId && connected(machine)));
              const records = agent.sources.reduce((sum, source) => sum + (source.recordCount ?? 0), 0);
              return (
                <li key={agent.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5">
                  <ProviderLogo id={`custom-${agent.id}`} name={agent.name} />
                  <span className="min-w-0 break-words font-medium">{agent.name}</span>
                  <span className="text-xs text-muted-foreground">{records.toLocaleString()} records</span>
                  <span className="order-last flex basis-full flex-wrap gap-x-3 gap-y-1 pl-7 sm:order-none sm:flex-1 sm:basis-auto sm:justify-end sm:pl-0">
                    {agent.sources.map(source => {
                      const machine = machines.find(machine => machine.id === source.machineId);
                      const status = !source.enabled ? "paused" : !machine ? "removed"
                        : !connected(machine) ? "offline" : sourceStatus(source);
                      return (
                        <span key={source.machineId} className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
                          title={source.error || STATUS_TEXT[status]}>
                          <span className={`size-1.5 shrink-0 rounded-full ${STATUS_DOT[status] ?? STATUS_DOT["no-data"]}`} aria-hidden="true" />
                          <span className="min-w-0 break-words">{source.machineName} · {STATUS_TEXT[status] ?? status}</span>
                        </span>
                      );
                    })}
                  </span>
                  {failed.length > 0 ? (
                    <Button size="sm" variant="outline" className="ml-auto sm:ml-0" onClick={() => openChat(fixCustomAgentPrompt({
                      id: agent.id, name: agent.name, error: failed[0].error,
                      machines: failed.map(source => ({ id: source.machineId, name: source.machineName })),
                    }))}>Fix with bb</Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </ProviderLogoCatalog.Provider>
      ) : null}
    </div>
  );
}
