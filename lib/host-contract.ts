import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { customSourceInput, customUsageEvent } from "./custom-usage-contract";

export const HOST_COMMAND_OUTPUT_MAX_BYTES = 900_000;

export const discoveryId = z.enum(["copilot", "dsh", "devin", "fx", "kilocode", "prime", "thaura"]);
export type DiscoveryId = z.infer<typeof discoveryId>;

// The server calls this on each enrolled machine's bb host worker (host.ts).
// `run` executes one POSIX shell collector and returns its combined
// stdout/stderr, so collection opens no terminals.
export const usageHostContract = defineRpcContract({
  discover: { input: z.array(discoveryId).max(7), output: z.array(discoveryId) },
  custom: {
    input: z.object({ adapter: customSourceInput.shape.adapter, since: z.iso.date() }),
    output: z.object({ adapter: z.string(), events: z.array(customUsageEvent).max(10_000) }),
  },
  run: {
    input: z.object({ command: z.string().min(1) }),
    output: z.discriminatedUnion("status", [
      z.object({ status: z.literal("exited"), exitCode: z.number().int(), output: z.string() }),
      z.object({ status: z.literal("output-limit") }),
    ]),
  },
});
