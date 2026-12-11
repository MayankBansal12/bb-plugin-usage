import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";
import { ProviderLogo } from "./provider-logo";

type TrackedAgent = { id: string; name: string; source: string; enabled: boolean; defaultEnabled: boolean; recordCount: number };

export function TrackedAgentsSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [agents, setAgents] = useState<TrackedAgent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const loadVersion = useRef(0);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    try {
      const result = await rpc.call("trackedAgents");
      if (version !== loadVersion.current) return;
      setAgents(result.agents);
      setError(null);
    } catch (reason) {
      if (version !== loadVersion.current) return;
      setError(reason instanceof Error ? reason.message : "Could not load agents.");
    }
  }, [rpc]);
  useEffect(() => {
    void load();
    return () => { loadVersion.current++; };
  }, [load]);
  useRealtime("usage-updated", () => { void load(); });

  const setTracked = async (agent: TrackedAgent, enabled: boolean) => {
    setPending(agent.id);
    // Move the row right away; the reload below confirms it.
    setAgents(current => current?.map(row => row.id === agent.id ? { ...row, enabled } : row) ?? current);
    try {
      await rpc.call("setAgentTracked", { id: agent.id, enabled });
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `Could not update ${agent.name}.`);
    } finally {
      setPending(null);
      void load();
    }
  };

  if (!agents) {
    return error ? (
      <p className="flex items-center gap-1.5 text-xs text-destructive">
        <Icon name="AlertCircle" className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{error}</span>
        <Button size="sm" variant="outline" onClick={() => { void load(); }}>Retry</Button>
      </p>
    ) : <p className="text-xs text-muted-foreground">Loading agents…</p>;
  }

  const tracked = agents.filter(agent => agent.enabled);
  const templates = agents.filter(agent => !agent.enabled);
  const row = (agent: TrackedAgent) => (
    <li key={agent.id} className="flex items-center gap-3 py-2.5">
      <ProviderLogo id={agent.id} name={agent.name} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium">{agent.name}</span>
        <span className="truncate text-xs text-muted-foreground" title={agent.source}>
          {agent.source}{agent.recordCount > 0 ? ` · ${agent.recordCount.toLocaleString()} records` : ""}
        </span>
      </span>
      {agent.enabled ? (
        <Button size="sm" variant="ghost" disabled={pending === agent.id} onClick={() => { void setTracked(agent, false); }}
          aria-label={`Stop tracking ${agent.name}`}>
          Remove
        </Button>
      ) : (
        <Button size="sm" variant="outline" disabled={pending === agent.id} onClick={() => { void setTracked(agent, true); }}
          aria-label={`Track ${agent.name}`}>
          <Icon name="Plus" className="size-3.5" aria-hidden="true" />
          Add
        </Button>
      )}
    </li>
  );

  return (
    <div className="flex flex-col gap-5 text-sm">
      {error ? (
        <p className="flex items-center gap-1.5 text-xs text-destructive">
          <Icon name="AlertCircle" className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      ) : null}
      <section className="flex flex-col gap-1">
        <h4 className="text-xs font-medium text-muted-foreground">Tracking</h4>
        {tracked.length > 0
          ? <ul className="flex flex-col divide-y divide-border/70">{tracked.map(row)}</ul>
          : <p className="py-2 text-xs text-muted-foreground">No built-in agents are tracked. Add one below.</p>}
      </section>
      {templates.length > 0 ? (
        <section className="flex flex-col gap-1">
          <h4 className="text-xs font-medium text-muted-foreground">Add an agent</h4>
          <ul className="flex flex-col divide-y divide-border/70">{templates.map(row)}</ul>
          <p className="pt-1 text-xs text-muted-foreground">
            Removing an agent stops scanning for it and keeps the usage already collected. Not listed? Add it under Custom coding agents.
          </p>
        </section>
      ) : null}
    </div>
  );
}
