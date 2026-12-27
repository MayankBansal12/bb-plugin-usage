import { experimental_execHostFile, experimental_spawnHostProcess } from "@get-bb/plugin-sdk/process";
import { randomUUID } from "node:crypto";
import { realpath, rm, writeFile } from "node:fs/promises";
import { constants, homedir } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { HOST_COMMAND_OUTPUT_MAX_BYTES } from "./host-contract";
import { CUSTOM_OUTPUT_MAX_BYTES, CUSTOM_TIMEOUT_MS, customSourceInput, parseCustomEvents } from "./custom-usage-contract";

export type HostShellResult =
  | { status: "exited"; exitCode: number; output: string }
  | { status: "output-limit" };

type HostShellOptions = { tempDir: string; dataDir?: string; signal: AbortSignal };

const WINDOWS_SHELL_MISSING = "__BB_USAGE_ERROR__:Git for Windows (sh.exe) is required to collect usage on Windows.";

let windowsShellLookup: Promise<string | null> | null = null;

// The collectors are POSIX sh. On Windows they run under Git for Windows' sh,
// found the same way bb finds it for lifecycle scripts.
async function gitForWindowsShell() {
  windowsShellLookup ??= experimental_execHostFile("git", ["var", "GIT_SHELL_PATH"], { timeout: 10_000, encoding: "utf8" })
    .then(({ stdout }) => stdout.trim() ? win32.normalize(stdout.trim()) : null, () => null)
    .then((shell) => {
      if (!shell) windowsShellLookup = null;
      return shell;
    });
  return windowsShellLookup;
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function stopProcessTree(pid: number | undefined, windows: boolean) {
  if (pid === undefined) return;
  if (windows) {
    void experimental_execHostFile("taskkill", ["/pid", String(pid), "/T", "/F"], { encoding: "utf8" }).catch(() => undefined);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The process group has already exited.
  }
}

export async function runShellCommand(command: string, options: HostShellOptions): Promise<HostShellResult> {
  const windows = process.platform === "win32";
  let shell = "/bin/sh";
  let script = `${command}\n`;
  // The enrolled daemon can live outside ~/.bb. Resolve its sibling plugin
  // on the host, without listing other machines or sending paths to the server.
  const { dataDir } = options;
  const plugins = dataDir && dirname(dirname(dataDir));
  if (dataDir && plugins && basename(plugins) === "plugins" && basename(dataDir) === "host-data") {
    const sessions = join(plugins, "provider-pi", "bridge-data", "sessions");
    script = `export BB_USAGE_PI_BRIDGE_DIR=${shellQuote(sessions)}\n${script}`;
  }
  if (windows) {
    const windowsShell = await gitForWindowsShell();
    if (!windowsShell) return { status: "exited", exitCode: 127, output: `${WINDOWS_SHELL_MISSING}\n` };
    shell = windowsShell;
    // HOME in C:/ form keeps `$HOME/...` arguments valid for native node and
    // python, and /usr/bin supplies the coreutils the collectors call.
    const home = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
    script = `HOME=${shellQuote(home)}; export HOME; PATH="/usr/bin:$PATH"; export PATH\n${script}`;
  }
  options.signal.throwIfAborted();
  // Scripts go through a file rather than `sh -c`: the serialized collectors
  // are large, and Windows argument quoting would have to survive MSYS parsing.
  const scriptPath = join(options.tempDir, `${randomUUID()}.sh`);
  await writeFile(scriptPath, script, { mode: 0o600 });
  try {
    // Cancellation may have arrived during the write, before we can listen.
    // Keep this check inside the try so the staged script is still removed.
    options.signal.throwIfAborted();
    return await runProcess(shell, [windows ? scriptPath.replace(/\\/g, "/") : scriptPath], options.signal);
  } finally {
    await rm(scriptPath, { force: true });
  }
}

// Custom adapters use argv, not a shell, and stdout alone carries usage data.
export async function runCustomAdapter(adapter: string, since: string, signal: AbortSignal) {
  if (!isAbsolute(adapter) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(adapter))) {
    throw new Error("Adapter path must be absolute on the selected machine's operating system.");
  }
  adapter = customSourceInput.shape.adapter.parse(await realpath(adapter));
  const result = await runProcess("node", [adapter, "--since", since],
    AbortSignal.any([signal, AbortSignal.timeout(CUSTOM_TIMEOUT_MS)]), CUSTOM_OUTPUT_MAX_BYTES, true);
  if (result.status === "output-limit") throw new Error("Adapter output exceeds 4 MiB. Replay fewer days with the same record IDs; do not change IDs for imported usage.");
  // Stderr may contain native log content or credentials; never relay it.
  if (result.exitCode !== 0) throw new Error(`Adapter exited with code ${result.exitCode}. Run it on its machine to inspect the error.`);
  return { adapter, events: parseCustomEvents(result.output) };
}

function runProcess(command: string, args: string[], signal: AbortSignal,
  maxBytes = HOST_COMMAND_OUTPUT_MAX_BYTES, stdoutOnly = false): Promise<HostShellResult> {
  signal.throwIfAborted();
  const windows = process.platform === "win32";
  return new Promise<HostShellResult>((resolve, reject) => {
    const child = experimental_spawnHostProcess(command, args, {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: !windows,
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let byteLength = 0;
    let settled = false;
    const settle = (result: HostShellResult | Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const abort = () => {
      stopProcessTree(child.pid, windows);
      settle(signal.reason instanceof Error ? signal.reason : new Error("Usage command was cancelled."));
    };
    signal.addEventListener("abort", abort, { once: true });
    const collect = (chunk: Buffer, include = true) => {
      if (settled) return;
      byteLength += chunk.length;
      if (byteLength > maxBytes) {
        stopProcessTree(child.pid, windows);
        settle({ status: "output-limit" });
        return;
      }
      if (include) chunks.push(chunk);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", chunk => collect(chunk, !stdoutOnly));
    child.once("error", (error) => settle(error));
    child.once("exit", () => {
      // Helpers can keep the output pipes open after the shell exits, so
      // terminate them before waiting for close to drain the remaining data.
      if (!windows) stopProcessTree(child.pid, false);
    });
    child.once("close", (code, signal) => {
      let output: string;
      try {
        const bytes = Buffer.concat(chunks);
        output = stdoutOnly ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : bytes.toString("utf8");
      } catch {
        settle(new Error("Adapter output is not valid UTF-8."));
        return;
      }
      settle({
        status: "exited",
        exitCode: code ?? 128 + (signal ? constants.signals[signal] : 0),
        output,
      });
    });
  });
}
