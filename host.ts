import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { usageHostContract } from "./lib/host-contract";
import { runShellCommand, runCustomAdapter } from "./lib/host-shell";

export default experimental_defineHostEntry({
  contract: usageHostContract,
  handlers: {
    custom: (input, context) => runCustomAdapter(input.adapter, input.since, context.signal),
    run: (input, context) => runShellCommand(input.command, {
      tempDir: context.experimental_paths.tempDir,
      signal: context.signal,
    }),
  },
});
