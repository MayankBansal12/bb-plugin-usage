// Prompts the settings page hands to a new bb chat. The usage-custom-source
// skill owns the setup rules; these prompts only state the request.

export type PromptMachine = { id: string; name: string };

const oneLine = (value: string, max: number) => value.replace(/\s+/g, " ").trim().slice(0, max);

export function addCustomAgentPrompt(input: { id: string; name: string; path: string; logoUploaded: boolean; machines?: PromptMachine[] }): string {
  const name = oneLine(input.name, 80) || "my coding agent";
  const path = input.path.replace(/[\r\n]+/g, " ").trim().slice(0, 500);
  return [
    `Use the usage-custom-source skill to add the coding agent "${name}" to Usage with the ID ${input.id}.`,
    `- Usage data: ${path || "not given, find where it stores its sessions or usage logs"}`,
    input.machines?.length
      ? `- Machines: only ${input.machines.map(machine => `${oneLine(machine.name, 120)} (${machine.id})`).join(", ")} where usage data exists. Keep other adapters unchanged.`
      : "- Machines: every connected machine where it has usage data",
    input.logoUploaded
      ? "- Logo: already uploaded in Usage settings, so don't pass --logo-url"
      : "- Logo: use the matching built-in logo, or find the official one",
  ].join("\n");
}

export function fixCustomAgentPrompt(agent: { id: string; name: string; machines: PromptMachine[]; error?: string | null }): string {
  return [
    `Use the usage-custom-source skill to fix the custom coding agent "${oneLine(agent.name, 80)}" (ID ${agent.id}).`,
    `- Failing on: ${agent.machines.map(machine => `${oneLine(machine.name, 120)} (${machine.id})`).join(", ")}`,
    ...(agent.error ? [`- Last error: ${oneLine(agent.error, 300)}`] : []),
  ].join("\n");
}
