// Prompts the settings page hands to a new bb chat. The usage-custom-source
// skill owns the setup rules; these prompts only state the request.

export type PromptMachine = { id: string; name: string };

const oneLine = (value: string, max: number) => value.replace(/\s+/g, " ").trim().slice(0, max);
const machineList = (machines: PromptMachine[]) =>
  machines.map(machine => `${oneLine(machine.name, 120)} (${machine.id})`).join(", ");

export function addCustomAgentPrompt(input: { name: string; path: string; machines: PromptMachine[] }): string {
  const name = oneLine(input.name, 80) || "my coding agent";
  const path = input.path.replace(/[\r\n]+/g, " ").trim().slice(0, 500);
  return [
    `Use the usage-custom-source skill to add the coding agent "${name}" to Usage.`,
    `- Usage data: ${path || "not given, find where it stores its sessions or usage logs"}`,
    `- Machines: ${input.machines.length ? machineList(input.machines) : "every connected machine"}`,
    "- Logo: use the matching built-in logo, or find the official one",
  ].join("\n");
}

export function fixCustomAgentPrompt(agent: { id: string; name: string; machines: PromptMachine[]; error?: string | null }): string {
  return [
    `Use the usage-custom-source skill to fix the custom coding agent "${oneLine(agent.name, 80)}" (ID ${agent.id}).`,
    `- Failing on: ${machineList(agent.machines)}`,
    ...(agent.error ? [`- Last error: ${oneLine(agent.error, 300)}`] : []),
  ].join("\n");
}
