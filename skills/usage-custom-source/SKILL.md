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

## Write an adapter

Read [the adapter contract](references/adapter-contract.md) and use
[the runnable example](assets/adapter.mjs) as a starting point. Adapt the mapping
to the native format you actually inspected; the example's native fields are
illustrative. Prefer Node built-ins and read-only database access.

Store the adapter on the selected machine, for example
`~/.local/share/bb-usage/adapters/myagent/adapter.mjs`. Keep its native log path
configuration alongside it or in the script. Never put it in the plugin's
installation/cache, a temporary directory, or a project worktree that may be
deleted. Resolve `~` to an absolute path for the CLI. Write remote files using
BB's host file tools; local shell/filesystem operations affect only this thread's
machine. The adapter executes as the selected machine's user.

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

`test` executes the adapter and validates every record but imports nothing.
Compare its preview/counters with native samples, including a cached request.
Test must be replayable: no destructive reads, cursors that consume events, or
changes to the coding agent's configuration.

`add` validates, imports immediately, and enables tracking atomically. Repeat
with the same ID and machine to change the name/path or re-enable it. Failed
updates retain the working registration and history. `sync` imports again;
verify the dashboard's totals do not increase for unchanged native data. Use
the agent and machine filters in **Usage** and check the correct date range.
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
