import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { customId, type CustomSourceInput } from "./custom-usage-contract";
import type { createCustomSources } from "./custom-sources";

export function customSourcesCli(bb: BbPluginApi, sources: ReturnType<typeof createCustomSources>) {
  const selection = {
    machine: { type: "string", required: true, description: "Enrolled machine ID from bb machine list; all paths and execution belong to that machine." },
    json: { type: "boolean", description: "Return JSON." },
  } as const;
  const candidate = {
    ...selection,
    name: { type: "string", required: true, description: "Name shown in the Usage dashboard." },
    "logo-url": { type: "string", description: "Official HTTPS logo or favicon image URL. Omit to preserve; pass an empty string to clear. Otherwise the dashboard matches known names or shows an initial." },
    adapter: { type: "string", required: true, description: "Absolute .mjs path on the selected machine. Runs as that machine's user." },
  } as const;
  const positionals = [{ name: "id", required: true, description: "Stable lowercase source slug; reuse it to update or re-enable this source." }] as const;
  const output = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value, null, 2) });
  async function input(id: string, options: { machine: string; name: string; adapter: string; "logo-url"?: string }, signal?: AbortSignal): Promise<CustomSourceInput> {
    customId.parse(id);
    const hosts = await bb.sdk.hosts.list({ signal });
    const machine = hosts.find(host => host.id === options.machine);
    if (!machine) throw new Error("Machine is not enrolled. Use an ID from bb machine list.");
    return { id, machineId: machine.id, machineName: machine.name, name: options.name, adapter: options.adapter, logoUrl: options["logo-url"] };
  }
  const cli = defineCli({
    name: "usage", summary: "Set up and manage custom coding-agent usage tracking. See the usage-custom-source skill.",
    commands: {
      "source list": cliCommand({
        summary: "List custom sources, sync status, and errors.",
        options: { json: selection.json },
        run: () => output(sources.status()),
      }),
      "source test": cliCommand({
        summary: "Run and validate an adapter without registering it or importing records.",
        positionals, options: candidate,
        async run({ positionals: { id }, options }, ctx) {
          return output(await sources.test(await input(id, options, ctx.signal), ctx.signal));
        },
      }),
      "source add": cliCommand({
        summary: "Validate, register/update, enable, and immediately import a custom source. Failed updates leave the previous source intact.",
        positionals, options: candidate,
        async run({ positionals: { id }, options }, ctx) {
          return output(await sources.add(await input(id, options, ctx.signal), ctx.signal));
        },
      }),
      "source sync": cliCommand({
        summary: "Collect one registered source now. Repeated imports replace matching events without double counting.",
        positionals, options: selection,
        async run({ positionals: { id }, options }, ctx) {
          return output(await sources.sync(customId.parse(id), options.machine, ctx.signal));
        },
      }),
      "source disable": cliCommand({
        summary: "Stop collection and keep history. Use source add with the same ID and machine to re-enable.",
        positionals, options: selection,
        async run({ positionals: { id }, options }, ctx) {
          return output(await sources.disable(customId.parse(id), options.machine, ctx.signal));
        },
      }),
    },
  });
  return {
    ...cli,
    async run(argv: string[], ctx: Parameters<typeof cli.run>[1]) {
      try { return await cli.run(argv, ctx); }
      catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 500) : "Custom usage operation failed.";
        return { exitCode: 1, stderr: message, stdout: JSON.stringify({ ok: false, error: { code: "custom_source_failed", message } }) };
      }
    },
  };
}
