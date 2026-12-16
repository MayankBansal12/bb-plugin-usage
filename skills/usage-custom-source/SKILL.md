---
name: usage-custom-source
description: Set up, test, or troubleshoot custom coding-agent usage tracking in the BB Usage plugin. Use when a user asks to track a new agent's tokens or cost in the Usage dashboard, or manage a custom usage adapter.
---

# Add a custom coding agent to Usage

## What you need

1. **Name**: the product name, for example `Goose`. Its source ID is the lowercase
   slug (`goose`). Reuse an existing ID from `bb usage source list --json` when updating.
2. **Usage data path**: where the agent writes sessions or usage logs. If none is
   given, check its docs and the usual places (`~/.<agent>`, `~/.config/<agent>`,
   `~/.local/share/<agent>`).
3. **Machines**: the machines named in the request; otherwise every connected
   machine in `bb machine list --json`. Skip machines where the data doesn't exist
   and say which ones you skipped.
4. **Logo**: if the request says a logo was uploaded in Usage settings, pass
   nothing; the upload is kept for that ID. Known names (Cursor, Claude Code, …)
   match a built-in logo automatically, so pass nothing. Otherwise, find the official square logo or favicon
   on the product's own site or repository and pass its HTTPS URL as `--logo-url`.
   If you can't find one, skip it; the dashboard shows the name's initial.

Ask only for what you can't work out yourself.

## Set it up on each machine

1. **Read the usage data** (read-only). Find the per-request token counts. Check
   whether input includes cached tokens, whether counts are cumulative, and
   whether a cost is recorded.
2. **Write an adapter** from [the example](assets/adapter.mjs) and
   [the contract](references/adapter-contract.md). Save it at
   `~/.local/share/bb-usage/adapters/<id>/adapter.mjs` (as an absolute path) with
   `bb file write <path> --host <machine> --stdin --create-parents`.
3. **Test it**, then compare the totals with a real sample from the logs:
   `bb usage source test <id> --name "<Name>" --machine <machine> --adapter <path> --json`
4. **Add it**. This imports the usage now, and it syncs every 15 minutes after that:
   `bb usage source add <id> --name "<Name>" --machine <machine> --adapter <path> [--logo-url <url>] --json`

Use the same ID, name and logo on every machine so the dashboard shows one agent.

## Rules

- Built-in agents (Codex, Claude Code, OpenCode, Pi, Antigravity, Grok, Cursor,
  GitHub Copilot, DeepSeek Harness, Devin, FX, Kilo Code, Prime Agent, Thaura)
  don't need an adapter: tell the user to add them from Settings → Coding agents.
- Check `bb usage source list --json` first. Don't import
  usage already tracked by another source, including copied log directories.
- If the agent doesn't record token usage, stop and say what's missing. Never
  estimate tokens from text or emit made-up records.
- Only read the agent's data. Never change its files or config, and never
  consume a cursor or queue.
- To change a working adapter, stage the new script and any companion config at
  new paths, test it, then run `add` with the same ID. Don't overwrite live files.
- Don't paste prompts, transcripts or secrets into chat.

## Manage

```sh
bb usage source list --json                          # status and last error
bb usage source sync <id> --machine <machine> --json # import now
bb usage source disable <id> --machine <machine> --json  # stop and keep history
```

To fix a failure, run the adapter on that machine to see its stderr, fix it, then
`add` again with the same ID.

Finish with one line per machine: added or skipped, records imported, and the logo used.
