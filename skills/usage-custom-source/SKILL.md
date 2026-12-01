---
name: usage-custom-source
description: Set up, test, or troubleshoot custom coding-agent usage tracking in the BB Usage plugin. Use when a user asks to track a new agent's tokens or cost in the Usage dashboard, or manage a custom usage adapter.
---

# Custom usage tracking

Complete an authorized request such as "Track MyAgent on my laptop" by creating
a persistent local adapter, testing its accounting, and registering it. The
plugin runs it on that machine during automatic (15-minute) and manual syncs.
No plugin source edit, rebuild, cron job, or ongoing AI call is needed.

## Find the source

- Run `bb machine list --json` and `bb usage source list --json`. Resolve the
  requested machine and reuse an existing source's ID when updating it. Commands
  require its exact `--machine` ID; paths refer to that machine, not the server.
- Check Usage's built-in coverage first. Do not add a custom collector for data
  already collected by a built-in, another custom source, or a copied log tree.
- Inspect the target agent's actual usage logs/database read-only. Determine
  whether counts are per request or cumulative, whether input includes cached
  tokens, and whether output already includes reasoning tokens. Verify against
  a native usage sample or documented totals. Never infer usage from text length.
- If no usage data is available, explain what is missing. Do not claim tracking
  works, emit invented records, or present an empty import as verified accounting.

## Find its logo

Use the coding agent's actual product name for `--name`. The dashboard matches
known names/slugs to its bundled brand marks (for example Cursor or Claude Code).
For another product, inspect its official website or official repository for
a logo asset or a declared favicon (`link rel="icon"` / `apple-touch-icon`).
Resolve relative URLs against that page and verify the result is a public HTTPS
image for the correct product. Pass it as `--logo-url` during registration.
Prefer a square mark that remains readable at small sizes and in both themes.

Do not guess the website from the name, use the underlying model provider's
logo, scrape unrelated search results, or use a favicon aggregation service.
Do not block usage setup if no reliable logo is found: the agent's initial is
the fallback. Broken images also fall back to a bundled mark or initial.
Logos load directly in the browser with no referrer; they are not downloaded
during recurring usage scans. Verify the displayed logo in the dashboard when
possible; CLI usage validation does not check that a remote image loads.

`--logo-url` is optional. Omitting it on an update preserves the saved URL;
`--logo-url ''` clears that registration's URL. For the same source slug on
several machines, use the same product name and logo: the dashboard groups them
as one agent and uses the first saved URL ordered by immutable machine ID.
Clearing one registration can reveal another machine's saved URL; automatic
matching/initials apply when no registration has an override.

## Write an adapter

Read [the adapter contract](references/adapter-contract.md) and use
[the runnable example](assets/adapter.mjs) as a starting point. Adapt the mapping
to the native format you actually inspected; the example's native fields are
illustrative. Prefer Node built-ins and read-only database access.

Store the adapter on the selected machine, for example
`~/.local/share/bb-usage/adapters/myagent/adapter.mjs`. Keep its native log path
configuration alongside it or in the script. Never put it in the plugin's
installation/cache, a temporary directory, or a project worktree that may be
deleted. Resolve `~` to an absolute path for the CLI. Write and read remote files with:

```sh
bb file write /absolute/path/adapter.mjs --host HOST_ID --stdin --create-parents < adapter.mjs
bb file read /absolute/path/adapter.mjs --host HOST_ID
```

The input file is local to this thread; the destination is on the selected
machine. The adapter executes as that machine's user.

When changing a registered adapter, stage its code and companion configuration
at a **different persistent path**. Test that candidate, then run `source add`
with the original source ID and the candidate path. Do not overwrite the live
adapter or its configuration: scheduled scans would use unvalidated code, and
a failed update cannot undo a file overwrite.

## Test, register, and verify

Use the user's requested scope and existing authorization; registration is the
normal completion of a setup request. Commands below are examples; substitute
the actual ID, display name, host ID, and absolute path.

```sh
bb usage source test myagent --name "MyAgent" --machine HOST_ID --adapter /absolute/path/adapter.mjs --json
bb usage source add myagent --name "MyAgent" --machine HOST_ID --adapter /absolute/path/adapter.mjs --json
bb usage source sync myagent --machine HOST_ID --json
bb usage source list --json
```

Append `--logo-url 'https://official.example/path/to/logo.svg'` to `add` after
discovering and verifying the actual asset URL (the example URL is a placeholder).

`test` executes the adapter and validates every record but imports nothing.
Compare its preview/counters with native samples, including a cached request.
Test must be replayable: no destructive reads, cursors that consume events, or
changes to the coding agent's configuration.

`add` validates, imports immediately, and enables tracking atomically. Repeat
with the same ID and machine to change the name/path or re-enable it. Failed
updates retain the working registration and history. `sync` imports again;
verify the dashboard's totals do not increase for unchanged native data. Use
the machine and date controls in **Usage**, then check the agent chart or breakdown.
The command's record count describes this scan, not new records added.

Report the source name, machine, imported history range, last sync status, and
any unknown pricing. If there is no history yet, report "configured; awaiting
usage" and explain how to generate a real request and sync it. Do not promise
subscription limit/reset cards: this feature imports token/cost history only.

To stop future collection while retaining history:

```sh
bb usage source disable myagent --machine HOST_ID --json
```

For failures, inspect `source list` for the error and last successful sync.
Run the adapter directly on its machine to inspect stderr; do not paste raw
transcripts or secrets into chat. Fix it and use the same source ID again.
