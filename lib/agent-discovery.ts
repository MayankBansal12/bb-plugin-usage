import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DiscoveryId } from "./host-contract";

// Only check metadata on known paths. A directory is a suggestion, not proof
// of usage. No directory listing, database open or adapter execution.
export async function discoverAgents(ids: DiscoveryId[], home = homedir(), env = process.env) {
  const database = (path: string) => [
    env.XDG_DATA_HOME, env.APPDATA, join(home, ".local/share"), join(home, "Library/Application Support"),
  ].flatMap(root => root ? [join(root, path)] : []);
  const paths: Record<DiscoveryId, string[]> = {
    copilot: [join(home, ".copilot/session-state")],
    dsh: [join(home, ".dsh/sessions")],
    devin: database("devin/cli/sessions.db"),
    fx: [join(home, ".fx/usage.jsonl")],
    kilocode: database("kilo/kilo.db"),
    prime: [join(home, ".prime/agent/sessions"), join(home, ".prime/agent/session-artifacts")],
    thaura: [join(home, ".thaura/usage.jsonl")],
  };
  const results = await Promise.all(ids.map(async id => {
    for (const path of paths[id]) {
      const info = await stat(path).catch(() => null);
      if (info && (path.endsWith(".db") || path.endsWith(".jsonl") ? info.isFile() : info.isDirectory())) return [id];
    }
    return [];
  }));
  return results.flat();
}
