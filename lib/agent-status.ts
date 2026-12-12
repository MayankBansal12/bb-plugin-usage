// What a tracked agent's tile says. Each state answers a different question a
// user has when the token count is zero: is it broken, still scanning, simply
// unused lately, set up but unused, or not on any of my machines at all?
export type AgentStatus =
  | "tracking"   // tokens in the last 30 days
  | "idle"       // older history, nothing in the last 30 days
  | "no-usage"   // its logs exist, but hold no token usage yet
  | "not-found"  // every checked machine was scanned and has no logs for it
  | "cli-missing"
  | "checking"   // a machine that should be scanned hasn't been yet
  | "offline"    // no machine that runs it is connected
  | "failed"     // a scan failed or was incomplete
  | "limits";    // plan limits only (Cursor)

export type MachineRef = { id: string; name: string };
type SyncState = { machineId: string; status: string; error: string | null };

export type AgentStatusSummary = {
  status: AgentStatus;
  error: string | null;
  failedMachines: MachineRef[];
  foundOn: MachineRef[];
  missingOn: MachineRef[];
  offlineOn: MachineRef[];
};

const FAILED = new Set(["partial", "unavailable"]);


export function summarizeAgentStatus(input: {
  tokens30d: number;
  hasHistory: boolean;
  limitsOnly?: boolean;
  // Machines the agent should be scanned on, with their connection state.
  machines: Array<MachineRef & { connected: boolean }>;
  states: SyncState[];
}): AgentStatusSummary {
  const byMachine = new Map(input.states.map(state => [state.machineId, state]));
  const connected = input.machines.filter(machine => machine.connected);
  const offlineOn = input.machines.filter(machine => !machine.connected).map(({ id, name }) => ({ id, name }));
  const ref = ({ id, name }: MachineRef) => ({ id, name });
  const failed = connected.filter(machine => FAILED.has(byMachine.get(machine.id)?.status ?? ""));
  const pending = connected.filter(machine => !byMachine.has(machine.id) || byMachine.get(machine.id)!.status === "offline");
  const missingOn = connected.filter(machine => byMachine.get(machine.id)?.status === "not-found").map(ref);
  const foundOn = connected.filter(machine => ["ready", "no-data"].includes(byMachine.get(machine.id)?.status ?? "")).map(ref);
  const summary = (status: AgentStatus) => ({
    status,
    error: status === "failed" ? byMachine.get(failed[0]!.id)?.error ?? null : null,
    failedMachines: status === "failed" ? failed.map(ref) : [],
    foundOn, missingOn, offlineOn,
  });

  if (failed.length > 0) return summary("failed");
  if (input.limitsOnly) return summary("limits");
  if (input.tokens30d > 0) return summary("tracking");
  if (input.hasHistory) return summary("idle");
  if (pending.length > 0) return summary("checking");
  if (foundOn.length > 0) return summary("no-usage");
  if (connected.some(machine => byMachine.get(machine.id)?.status === "skipped")) return summary("cli-missing");
  if (missingOn.length > 0) return summary("not-found");
  return summary(connected.length === 0 && input.machines.length > 0 ? "offline" : "checking");
}
