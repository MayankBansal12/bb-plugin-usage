import { discoverAgents } from "./lib/agent-discovery";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { usageHostContract } from "./lib/host-contract";
import { runShellCommand, runCustomAdapter } from "./lib/host-shell";

export default experimental_defineHostEntry({
  contract: usageHostContract,
  handlers: {
    discover: input => discoverAgents(input),
    custom: (input, context) => runCustomAdapter(input.adapter, input.since, context.signal),
    run: (input, context) => runShellCommand(input.command, {
      tempDir: context.experimental_paths.tempDir,
      dataDir: context.experimental_paths.dataDir,
      signal: context.signal,
    }),
  },
});
