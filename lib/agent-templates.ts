// Built-in collectors. Only the main agents are tracked out of the box; the
// rest are templates the user turns on from settings, so a default install
// scans as little of each machine as possible.
export const BUILTIN_AGENTS = [
  { id: "claude", name: "Claude Code", source: "~/.claude/projects", defaultEnabled: true },
  { id: "codex", name: "Codex", source: "~/.codex and ~/.codex-profiles/*", defaultEnabled: true },
  { id: "copilot", name: "GitHub Copilot", source: "~/.copilot/session-state", defaultEnabled: false },
  { id: "dsh", name: "DeepSeek Harness", source: "~/.dsh/sessions", defaultEnabled: false },
  { id: "devin", name: "Devin", source: "Devin's sessions.db", defaultEnabled: false },
  { id: "fx", name: "FX", source: "~/.fx/usage.jsonl", defaultEnabled: false },
  { id: "grok", name: "Grok Agent", source: "~/.grok/logs and Grok Build limits", defaultEnabled: false },
  { id: "kilocode", name: "Kilo Code", source: "Kilo Code's session database", defaultEnabled: false },
  { id: "opencode", name: "OpenCode", source: "OpenCode's database and OpenCode Go limits", defaultEnabled: false },
  { id: "pi", name: "Pi", source: "~/.pi/agent/sessions", defaultEnabled: false },
  { id: "prime", name: "Prime Agent", source: "~/.prime/agent/sessions", defaultEnabled: false },
  { id: "antigravity", name: "Antigravity", source: "~/.antigravity-acp/usage.jsonl", defaultEnabled: false },
  { id: "thaura", name: "Thaura", source: "~/.thaura/usage.jsonl", defaultEnabled: false },
] as const;

export type BuiltinAgentId = (typeof BUILTIN_AGENTS)[number]["id"];
export const isBuiltinAgentId = (id: string): id is BuiltinAgentId => BUILTIN_AGENTS.some(agent => agent.id === id);

export const trackedAgentsMigration = `CREATE TABLE tracked_agents (
  agent_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL
);
INSERT INTO tracked_agents (agent_id, enabled)
  SELECT DISTINCT CASE WHEN provider_id LIKE 'codex-%' THEN 'codex' ELSE provider_id END, 1
  FROM usage_events
  WHERE provider_id IN (${BUILTIN_AGENTS.map(agent => `'${agent.id}'`).join(",")}) OR provider_id LIKE 'codex-%';`;

type Database = { prepare(sql: string): { all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown } };

// Upgrades keep every agent that already has history (seeded by the migration);
// otherwise an agent falls back to its default until the user changes it.
export function trackedAgentIds(db: Database): Set<BuiltinAgentId> {
  const saved = new Map((db.prepare("SELECT agent_id id, enabled FROM tracked_agents").all() as Array<{ id: string; enabled: number }>)
    .map(row => [row.id, Boolean(row.enabled)]));
  return new Set(BUILTIN_AGENTS.filter(agent => saved.get(agent.id) ?? agent.defaultEnabled).map(agent => agent.id));
}

export function setAgentTracked(db: Database, id: BuiltinAgentId, enabled: boolean) {
  db.prepare(`INSERT INTO tracked_agents (agent_id, enabled) VALUES (?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET enabled=excluded.enabled`).run(id, enabled ? 1 : 0);
}
