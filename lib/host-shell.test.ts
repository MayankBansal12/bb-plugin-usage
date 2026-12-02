import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runShellCommand, runCustomAdapter } from "./host-shell";

const tempDirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "usage-host-shell-"));
  tempDirs.push(dir);
  return dir;
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("custom adapter execution", () => {
  function adapter(code: string) {
    const path = join(tempDir(), "adapter with ' quotes.mjs");
    writeFileSync(path, code);
    return path;
  }
  it("passes paths and arguments without a shell and keeps stderr out of JSONL", async () => {
    const path = adapter(`console.error('private diagnostic'); console.log(JSON.stringify({
      version: 1, id: JSON.stringify(process.argv.slice(2)), timestamp: '2026-01-01T00:00:00Z',
      modelProviderId: 'unknown', model: 'unknown', project: '/private/work/app',
      uncachedInputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1
    }));`);
    const result = await runCustomAdapter(path, "2026-01-01", new AbortController().signal);
    expect(JSON.parse(result.events[0].id)).toEqual(["--since", "2026-01-01"]);
    expect(result.events[0].project).toBe("app");
    expect(JSON.stringify(result)).not.toContain("private");
    const alias = join(tempDir(), "alias.mjs");
    symlinkSync(path, alias);
    expect((await runCustomAdapter(alias, "2026-01-01", new AbortController().signal)).adapter).toBe(result.adapter);
  });
  it("rejects nonzero exit without relaying private output", async () => {
    const path = adapter("console.log('partial private usage'); console.error('secret'); process.exit(2);");
    await expect(runCustomAdapter(path, "2026-01-01", new AbortController().signal)).rejects.toThrow("Adapter exited with code 2.");
  });
  it("rejects invalid UTF-8 and accepts multibyte identities split across chunks", async () => {
    const row = JSON.stringify({ version: 1, id: "request-😀", timestamp: "2026-01-01T00:00:00Z",
      modelProviderId: "unknown", model: "unknown", uncachedInputTokens: 1,
      cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 });
    const invalid = adapter(`process.stdout.write(Buffer.concat([Buffer.from('{"id":"'), Buffer.from([255]), Buffer.from('"}') ]));`);
    await expect(runCustomAdapter(invalid, "2026-01-01", new AbortController().signal)).rejects.toThrow("Adapter output is not valid UTF-8.");
    const valid = adapter(`const bytes = Buffer.from(${JSON.stringify(row)});
      const split = bytes.indexOf(Buffer.from('😀')) + 1;
      process.stdout.write(bytes.subarray(0, split));
      setTimeout(() => process.stdout.write(bytes.subarray(split)), 10);`);
    expect((await runCustomAdapter(valid, "2026-01-01", new AbortController().signal)).events[0].id).toBe("request-😀");
  });
  it("rejects extra content on the host without including it in the error", async () => {
    const path = adapter(`console.log(JSON.stringify({ message: 'private transcript' }));`);
    await expect(runCustomAdapter(path, "2026-01-01", new AbortController().signal)).rejects.toThrow(/invalid usage fields/);
    try { await runCustomAdapter(path, "2026-01-01", new AbortController().signal); }
    catch (error) { expect(String(error)).not.toContain("private transcript"); }
  });
  it("bounds stdout and stderr rather than importing truncated output", async () => {
    for (const stream of ["stdout", "stderr"]) {
      const path = adapter(`process.${stream}.write('x'.repeat(5 * 1024 * 1024));`);
      await expect(runCustomAdapter(path, "2026-01-01", new AbortController().signal)).rejects.toThrow(/exceeds 4 MiB/);
    }
  });
  it("cancels a hanging adapter", async () => {
    const path = adapter("setInterval(() => {}, 1000);");
    await expect(runCustomAdapter(path, "2026-01-01", AbortSignal.timeout(100))).rejects.toThrow();
  });
  it.skipIf(process.platform === "win32")("rejects a Windows path on a POSIX execution host", async () => {
    await expect(runCustomAdapter("C:/adapters/x.mjs", "2026-01-01", new AbortController().signal)).rejects.toThrow(/absolute on the selected machine/);
  });
});

describe.skipIf(process.platform === "win32")("host shell runner", () => {
  it("returns stdout, stderr, and the exit code, then removes its script", async () => {
    const dir = tempDir();
    await expect(runShellCommand("printf 'out\\n'; printf 'err\\n' >&2; exit 3", {
      tempDir: dir,
      signal: new AbortController().signal,
    })).resolves.toEqual({ status: "exited", exitCode: 3, output: "out\nerr\n" });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("runs scripts far larger than a command-line argument", async () => {
    const padding = "x".repeat(2_000_000);
    await expect(runShellCommand(`: '${padding}'; printf done`, {
      tempDir: tempDir(),
      signal: new AbortController().signal,
    })).resolves.toEqual({ status: "exited", exitCode: 0, output: "done" });
  });

  it("stops a command that exceeds the output limit", async () => {
    await expect(runShellCommand("while :; do printf '%01000d\\n' 0; done", {
      tempDir: tempDir(),
      signal: new AbortController().signal,
    })).resolves.toEqual({ status: "output-limit" });
  });

  it("does not start a collector cancelled while its script is being written", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const reason = new Error("sync cancelled during script staging");
    const run = runShellCommand(`printf started > '${join(dir, "started")}'`, {
      tempDir: dir,
      signal: controller.signal,
    });
    // On POSIX, the first await is the script write. Cancel before it resumes.
    controller.abort(reason);
    await expect(run).rejects.toBe(reason);
    // Neither the collector's marker nor its temporary script should remain.
    expect(readdirSync(dir)).toEqual([]);
  });

  it("finishes when the shell exits with a helper still holding its output pipes", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "child.pid");
    // Bound a broken runner so the helper is still killed if this regresses.
    const signal = AbortSignal.timeout(2_000);
    await expect(runShellCommand(`sleep 30 & printf '%s' "$!" > '${pidFile}'; printf 'collected\\n'; exit 3`, {
      tempDir: dir,
      signal,
    })).resolves.toEqual({ status: "exited", exitCode: 3, output: "collected\n" });
    expect(signal.aborted).toBe(false);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    await expect.poll(() => isRunning(pid)).toBe(false);
    expect(readdirSync(dir)).toEqual(["child.pid"]);
  });

  it("kills the whole process tree when the call is cancelled", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "child.pid");
    const controller = new AbortController();
    const run = runShellCommand(`sleep 30 & printf '%s' "$!" > '${pidFile}'; wait`, {
      tempDir: dir,
      signal: controller.signal,
    });
    let pid = 0;
    while (!pid) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      pid = Number(readFileSync(pidFile, { encoding: "utf8", flag: "a+" }) || 0);
    }
    controller.abort(new Error("sync cancelled"));
    await expect(run).rejects.toThrow("sync cancelled");
    await expect.poll(() => isRunning(pid)).toBe(false);
  });
});
