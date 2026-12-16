import { expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverAgents } from "./agent-discovery";

it("only suggests requested agents whose known file or directory exists", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-discovery-"));
  try {
    await mkdir(join(home, ".copilot/session-state"), { recursive: true });
    await mkdir(join(home, ".fx/usage.jsonl"), { recursive: true });
    await mkdir(join(home, "xdg/kilo"), { recursive: true });
    await writeFile(join(home, "xdg/kilo/kilo.db"), "not a database");
    const env = { XDG_DATA_HOME: join(home, "xdg") };
    expect(await discoverAgents(["copilot", "fx", "dsh", "kilocode"], home, env)).toEqual(["copilot", "kilocode"]);
    expect(await discoverAgents(["fx"], home, env)).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
