import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { UsageRecord } from "../collectors";
import { CUSTOM_TIMEOUT_MS, customSourceInput, type CustomSourceInput } from "./custom-usage-contract";
import { customSourceKey, customPreview, customUsageRecords } from "./custom-usage";
import { usageHostContract } from "./host-contract";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type ResolvedSource = CustomSourceInput & { machineName: string };
export type CustomSource = ResolvedSource & { enabled: number; stopped: number };
type CustomSourceState = { status: string; lastAttemptAt: string | null; lastSuccessAt: string | null; recordCount: number; error: string | null };
export const customSourcesMigration = `CREATE TABLE custom_usage_sources (
  id TEXT NOT NULL, machine_id TEXT NOT NULL, machine_name TEXT NOT NULL,
  name TEXT NOT NULL, adapter TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (machine_id, id), UNIQUE (machine_id, adapter)
);`;
export const customSourceLogoMigration = "ALTER TABLE custom_usage_sources ADD COLUMN logo_url TEXT;";
// Settings stops only active adapters. A CLI pause stays in force across a restart.
export const customStopMigration = "ALTER TABLE custom_usage_sources ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0;";
const columns = "c.id, c.machine_id machineId, c.machine_name machineName, c.name, c.adapter, c.enabled, c.stopped, COALESCE(c.logo_url,'') logoUrl";

export function createCustomSources(bb: BbPluginApi, db: Database, hooks: {
  since(): string;
  writeRecords(source: ResolvedSource, records: UsageRecord[]): void;
  setState(source: CustomSourceInput, status: string, error: string | null, successful: boolean): void;
}) {
  // All mutations and imports for one source share this queue. Failed tasks do
  // not poison it; an older scan cannot overwrite a subsequent update/disable.
  const pending = new Map<string, Promise<unknown>>();
  function serial<T>(source: Pick<CustomSourceInput, "machineId" | "id">, work: () => Promise<T>): Promise<T> {
    const key = customSourceKey(source);
    const task = (pending.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    pending.set(key, task);
    void task.finally(() => { if (pending.get(key) === task) pending.delete(key); }).catch(() => undefined);
    return task;
  }
  const list = () => db.prepare(`SELECT ${columns} FROM custom_usage_sources c ORDER BY c.machine_name, c.name`).all() as CustomSource[];
  function get(id: string, machineId: string) {
    const source = db.prepare(`SELECT ${columns} FROM custom_usage_sources c WHERE c.id=? AND c.machine_id=?`).get(id, machineId) as CustomSource | undefined;
    if (!source) throw new Error("Custom source not found. Run bb usage source list.");
    return source;
  }
  const publish = () => bb.realtime.publish("usage-updated", { stage: "completed" });

  async function collect(source: CustomSourceInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(CUSTOM_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const hosts = await bb.sdk.hosts.list({ signal: combined });
    const host = hosts.find(host => host.id === source.machineId);
    if (!host) throw new Error("Machine is not enrolled. Use an ID from bb machine list.");
    if (host.status !== "connected") throw new Error("Machine is offline. Reconnect it before collecting usage.");
    const { adapter, events } = await bb.hosts.experimental_client({ contract: usageHostContract }).call("custom", {
      adapter: source.adapter, since: hooks.since(),
    }, { hostId: host.id, signal: combined, timeoutMs: CUSTOM_TIMEOUT_MS });
    combined.throwIfAborted();
    const resolved = { ...source, adapter, machineName: host.name };
    return { source: resolved, records: customUsageRecords(events, resolved) };
  }

  async function test(input: CustomSourceInput, signal?: AbortSignal) {
    const source = customSourceInput.parse(input);
    return customPreview((await collect(source, signal)).records);
  }

  async function add(input: CustomSourceInput, signal?: AbortSignal) {
    const candidate = customSourceInput.parse(input);
    return serial(candidate, async () => {
      signal?.throwIfAborted();
      function checkCapacity() {
        const all = list();
        if (all.length >= 100 && !all.some(row => row.id === candidate.id && row.machineId === candidate.machineId)) {
          throw new Error("At most 100 custom sources can be registered.");
        }
      }
      checkCapacity();
      const { source, records } = await collect(candidate, signal);
      signal?.throwIfAborted();
      db.transaction(() => {
        // Another source may have been added while this adapter was running.
        checkCapacity();
        const duplicate = list().find(row => row.machineId === source.machineId && row.adapter === source.adapter && row.id !== source.id);
        if (duplicate) throw new Error(`That adapter is already registered as ${duplicate.id}. Update that source instead.`);
        const prior = list().find(row => row.id === source.id && row.machineId === source.machineId);
        const logoUrl = source.logoUrl === undefined ? prior?.logoUrl ?? null : source.logoUrl || null;
        db.prepare(`INSERT INTO custom_usage_sources (id,machine_id,machine_name,name,adapter,enabled,logo_url)
          VALUES (?,?,?,?,?,1,?) ON CONFLICT(machine_id,id) DO UPDATE SET
          machine_name=excluded.machine_name,name=excluded.name,adapter=excluded.adapter,enabled=1,stopped=0,logo_url=excluded.logo_url`)
          .run(source.id, source.machineId, source.machineName, source.name, source.adapter, logoUrl);
        hooks.writeRecords(source, records);
        if (prior && prior.name !== source.name) {
          db.prepare(`UPDATE usage_events SET provider_name=? WHERE event_key IN
            (SELECT event_key FROM usage_event_sources WHERE source_id=?)`).run(source.name, customSourceKey(source));
        }
        hooks.setState(source, "ready", null, true);
      })();
      publish();
      return { source: get(source.id, source.machineId), ...customPreview(records.filter(row => row.day >= hooks.since())) };
    });
  }

  async function sync(id: string, machineId: string, signal?: AbortSignal) {
    return serial({ id, machineId }, async () => {
      signal?.throwIfAborted();
      const registered = get(id, machineId);
      if (!registered.enabled) return { skipped: true, reason: "paused" };
      try {
        const { source, records } = await collect(registered, signal);
        signal?.throwIfAborted();
        db.transaction(() => {
          db.prepare("UPDATE custom_usage_sources SET machine_name=? WHERE id=? AND machine_id=?")
            .run(source.machineName, id, machineId);
          hooks.writeRecords(source, records);
          hooks.setState(source, "ready", null, true);
        })();
        publish();
        return customPreview(records.filter(row => row.day >= hooks.since()));
      } catch (error) {
        signal?.throwIfAborted();
        const message = error instanceof Error ? error.message.slice(0, 300) : "Custom usage collection failed.";
        hooks.setState(registered, "unavailable", message, false);
        publish();
        throw error;
      }
    });
  }

  async function disable(id: string, machineId: string, signal?: AbortSignal) {
    return serial({ id, machineId }, async () => {
      signal?.throwIfAborted();
      const source = get(id, machineId);
      db.transaction(() => {
        db.prepare("UPDATE custom_usage_sources SET enabled=0, stopped=0 WHERE id=? AND machine_id=?").run(id, machineId);
        hooks.setState(source, "paused", null, false);
      })();
      publish();
      return { ...source, enabled: 0 };
    });
  }

  async function setTracked(id: string, enabled: boolean) {
    const rows = list().filter(row => row.id === id);
    if (!rows.length) throw new Error("Unknown custom agent.");
    if (enabled && !rows.some(row => row.enabled || row.stopped)) {
      throw new Error("All adapters are paused. Use bb usage source add to resume a machine.");
    }
    await Promise.all(rows.map(row => serial(row, async () => {
      const current = get(id, row.machineId);
      if (enabled ? !current.stopped : !current.enabled) return;
      db.transaction(() => {
        db.prepare("UPDATE custom_usage_sources SET enabled=?, stopped=? WHERE id=? AND machine_id=?")
          .run(Number(enabled), Number(!enabled), id, row.machineId);
        hooks.setState(current, enabled ? "checking" : "paused", null, false);
      })();
    })));
    publish();
  }

  function status() {
    const rows = db.prepare(`SELECT ${columns},
      COALESCE(s.status, 'no-data') status, s.last_attempt_at lastAttemptAt,
      s.last_success_at lastSuccessAt, COALESCE(s.record_count, 0) recordCount, s.error
      FROM custom_usage_sources c LEFT JOIN usage_sync_state s
        ON s.machine_id=c.machine_id AND s.provider_id='custom-' || c.id
      ORDER BY c.machine_name, c.name`).all() as Array<CustomSource & CustomSourceState>;
    return rows.map(source => ({ ...source, enabled: Boolean(source.enabled) }));
  }

  async function syncMachine(machine: { id: string; status: string }, signal?: AbortSignal, only?: string) {
    for (const source of list().filter(row => row.machineId === machine.id && row.enabled && (!only || only === `custom-${row.id}`))) {
      if (signal?.aborted) return;
      if (machine.status !== "connected") {
        hooks.setState(source, "offline", null, false);
        continue;
      }
      await sync(source.id, source.machineId, signal).catch(error => {
        signal?.throwIfAborted();
        bb.log.warn(`Custom source ${source.id}: ${error instanceof Error ? error.message : "collection failed"}`);
      });
    }
  }
  return { add, test, sync, disable, setTracked, list, status, syncMachine };
}
