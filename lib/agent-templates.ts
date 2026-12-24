// Built-in agents. Primary agents are tracked out of the box; the rest wait in
// the "Add agent" catalog so a default install scans as little as possible.
export const BUILTIN_AGENTS = [
  { id: "codex", name: "Codex", primary: true, description: "OpenAI's coding agent", source: "~/.codex, ~/.codex-profiles/* and configured homes" },
  { id: "claude", name: "Claude Code", primary: true, description: "Anthropic's coding agent", source: "~/.claude/projects" },
  { id: "opencode", name: "OpenCode", primary: true, description: "Usage and OpenCode Go limits", source: "OpenCode's database" },
  { id: "pi", name: "Pi", primary: true, description: "Pi coding agent sessions", source: "~/.pi/agent/sessions" },
  { id: "antigravity", name: "Antigravity", primary: true, description: "Google's agentic IDE", source: "~/.antigravity-acp/usage.jsonl" },
  { id: "grok", name: "Grok Agent", primary: true, description: "Usage and Grok Build limits", source: "~/.grok/logs" },
  { id: "cursor", name: "Cursor", primary: true, description: "Plan limits from bb's Cursor provider", source: "bb's Cursor provider" },
  { id: "copilot", name: "GitHub Copilot", primary: false, description: "Copilot CLI sessions", source: "~/.copilot/session-state" },
  { id: "dsh", name: "DeepSeek Harness", primary: false, description: "DeepSeek's coding harness", source: "~/.dsh/sessions" },
  { id: "devin", name: "Devin", primary: false, description: "Devin CLI sessions", source: "Devin's sessions.db" },
  { id: "fx", name: "FX", primary: false, description: "FX agent usage log", source: "~/.fx/usage.jsonl" },
  { id: "kilocode", name: "Kilo Code", primary: false, description: "Kilo Code sessions", source: "Kilo Code's session database" },
  { id: "prime", name: "Prime Agent", primary: false, description: "Prime Intellect's agent", source: "~/.prime/agent/sessions" },
  { id: "thaura", name: "Thaura", primary: false, description: "Thaura usage log", source: "~/.thaura/usage.jsonl" },
] as const;

export type BuiltinAgentId = (typeof BUILTIN_AGENTS)[number]["id"];
export const isBuiltinAgentId = (id: string): id is BuiltinAgentId => BUILTIN_AGENTS.some(agent => agent.id === id);

// Frozen: an applied migration must never change. Upgrades keep tracking every
// built-in agent that already has history.
export const trackedAgentsMigration = `CREATE TABLE tracked_agents (
  agent_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL
);
INSERT INTO tracked_agents (agent_id, enabled)
  SELECT DISTINCT CASE WHEN provider_id LIKE 'codex-%' THEN 'codex' ELSE provider_id END, 1
  FROM usage_events
  WHERE provider_id IN ('claude','codex','copilot','dsh','devin','fx','grok','kilocode','opencode','pi','prime','antigravity','thaura') OR provider_id LIKE 'codex-%';`;

type Database = { prepare(sql: string): { all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown } };

export function trackedAgentIds(db: Database): Set<BuiltinAgentId> {
  const saved = new Map((db.prepare("SELECT agent_id id, enabled FROM tracked_agents").all() as Array<{ id: string; enabled: number }>)
    .map(row => [row.id, Boolean(row.enabled)]));
  return new Set(BUILTIN_AGENTS.filter(agent => saved.get(agent.id) ?? agent.primary).map(agent => agent.id));
}

export function setAgentTracked(db: Database, id: BuiltinAgentId, enabled: boolean) {
  db.prepare(`INSERT INTO tracked_agents (agent_id, enabled) VALUES (?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET enabled=excluded.enabled`).run(id, enabled ? 1 : 0);
}
