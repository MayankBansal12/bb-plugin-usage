# Usage plugin details

Reference for how the [Usage plugin](../README.md) collects, prices, and displays data.

## Behavior

- Track Codex, Claude Code, OpenCode, Pi, Antigravity, Grok, and Cursor by default. GitHub Copilot, DeepSeek Harness, Devin, FX, Kilo Code, Prime Agent, and Thaura are one click away in **Settings → Coding agents → Add agent**. Only tracked agents are scanned. Removing an agent stops scanning and keeps its history. Upgrades keep tracking every agent that already has usage.
- Separate the coding agent from the underlying model provider.
- Group charts and usage shares by agent or model provider.
- Switch the chart and provider shares between cost and tokens.
- Sort breakdowns by tokens or cost using column headers, with each metric’s share shown beneath its value. Unknown costs stay visible without a misleading percentage.
- Break usage down by model, project, or day.
- Filter by machine, agent, model provider, and the last 7, 30, or 90 days.
- Show exact, alias-matched, agent-reported, and unknown pricing in the breakdown table.
- Show Grok Build, OpenCode Go, Claude Code, Cursor, and Codex plan windows in the usage-limits section. The same subscription on several machines is one card with machine tags; different accounts stay separate cards in a horizontal grid.
- Show every Claude and Codex account from BB’s Account Pooler with its account label, reported limit windows, and pool status. Pooled accounts stay visible under every machine filter because the pool is shared. Matching local subscriptions are combined when the account email identifies one pool account; windows from either source are kept, preferring the newer reset cycle and the higher usage within a cycle. Disabled accounts and accounts without reported limits remain visible.
- With more than two subscriptions, filter them by provider, account source (Account Pooler or machine), status, and name, in the same row as the section title. The machine filter at the top still applies, and Account Pooler accounts show under every machine. **Manage accounts** opens Account Pooler when it is installed.
- A card adds a one-line note only when it helps you pick an account: **Good to use now** (at most half used and resetting within a day), **Running low** (80% or more used), **Limit reached**, **May run out before reset**, or **Reset credit expires soon** (within three days). When at least two accounts have room, a banner names the one to use first: the one whose allowance resets soonest. Errors, stale readings, and unknown reset times never produce a recommendation.
- **May run out before reset** is a straight-line estimate from at least 30 minutes of rising usage seen while the dashboard is open. It clears after a reset, a drop in usage, or a failed read. Notes never call an AI model or guess quotas from token counts.
- Offer a reset shortcut when either the five-hour or weekly limit has **less than 20% remaining**. Confirmed credits show **Reset usage**; unknown availability shows **Reset options**. A confirmed empty or expired balance has no reset action. Verified Codex reset credits show their count and expiry even before usage runs low. Both actions open the provider’s usage page; returning to BB refreshes the limits, and an Account Pooler card first asks the pool to re-read that account. If that re-read can’t be confirmed, the card shows its last values as stale without a reset action and retries on the next return.
- Resolve model prices from [models.dev](https://models.dev), refreshed daily at runtime with the bundled snapshot as fallback, without inventing prices for ambiguous models.
- Sync automatically every 15 minutes or manually from the dashboard.

### Routed model estimates

Usage checks the reported provider's price first. For CodeBuddy models ending in
`-ioa` and Ollama Cloud models ending in `:…-cloud`, Usage can remove the routing
suffix and use a single matching first-party rate. Ambiguous matches, bare routed
names without a direct price, and reseller-only matches stay unpriced. These rules
also apply to records from custom adapters. They do not enable new collectors.

A catalog price takes priority over the fallback for `deepseek-v4.1-flash`. When
that price is missing, Usage estimates with the [DeepSeek off-peak rate](https://api-docs.deepseek.com/quick_start/pricing/).
Daily aggregates cannot distinguish peak hours. These estimates may differ from a bill.

Usage keeps the reported provider alongside the pricing match. That lets a later
catalog refresh reprice retained usage even if the original log is gone. Older
records gain this information when their logs are scanned again.

## Data sources

### Built-in agents

**Settings → Coding agents** shows each tracked agent as a tile. When an agent
has no tokens in the last 30 days, the tile explains why. Select a tile to
see the source, token counts, last successful check and errors by machine.
**Check again** scans just this agent. The date range uses the same 30 calendar
days as the dashboard, ending today in your time zone.

| Tile says | Meaning |
| --- | --- |
| *N* tokens | Usage in the last 30 days |
| Last used *date* | Older history, nothing in the last 30 days |
| No usage yet | Its logs exist, but hold no token usage yet |
| No logs found | Every connected machine was scanned and none has its logs |
| OpenCode CLI missing | The CLI is unavailable, so the database could not be checked |
| Checking… | A connected machine hasn't been scanned yet |
| *Machine* offline | No machine that runs it is connected |
| Sync failed | A scan failed or was incomplete. With recent usage, the count stays visible alongside Partial |
| Plan limits | Cursor: limits only, shown with your subscriptions |

**Add agent** checks connected hosts for known files and directories in the
default locations of catalog agents. These checks only read file metadata.
A detected agent stays off until you add it. Manually stopped agents are
excluded from discovery and remain available in the catalog. Adding an agent
checks it right away. Cursor only provides subscription limits.

**Stop tracking** keeps your history. Use **Undo** to resume or add the agent
again later. After three consecutive checks find no logs on any machine, the
details panel suggests stopping. Tracking never stops automatically. Use
**Show only tracked agents** on the dashboard to exclude stopped agents from
charts and totals for the current view.

### Custom coding agents

Track any other coding agent from **Settings → Coding agents → Add agent →
Another agent** (or search for it and pick **Add “name”**). Enter its name,
optionally upload a logo and say where it keeps usage logs, then choose **Set up
with bb**. A chat opens with the request filled in, and bb follows the bundled
[usage-custom-source skill](../skills/usage-custom-source/SKILL.md): it finds the
agent's usage data on your connected machines, writes a small adapter on each,
tests it, and adds it. Without an uploaded logo, bb uses a built-in or official
one. Select the agent’s tile to change it later. **Check other machines** opens a setup chat for connected machines without an adapter. Machines individually paused through the CLI stay paused when you stop and resume tracking. Any bb chat works too: “Use the
usage-custom-source skill to add Goose to Usage.”

Adapters print usage numbers only (see the [adapter contract](../skills/usage-custom-source/references/adapter-contract.md)).
Re-syncing replaces matching record IDs without double counting, and a failed update or disable keeps history.
The `bb usage source` commands (`test`, `add`, `sync`, `list`, `disable`) manage
sources directly.

### Built-in sources

- Codex: `rollout-*.jsonl` files recursively under both `sessions/` and `archived_sessions/` in `~/.codex` and each `~/.codex-profiles/<name>` home; each profile reports as its own agent, `Codex (<name>)`. Additional homes can be configured in plugin settings. A call logged twice in a row is counted once. Forks saved in Codex's older copied-history format replay their ancestors' history; that copy is skipped and counted in the original session's rollout, so it is missing if that rollout was deleted.
- Claude Code: `~/.claude/projects/**/*.jsonl`
- DeepSeek Harness: `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` and older `session.v3.jsonl.zstd` files (requires Node.js 22.15+ on the machine). A migrated session is counted once. If v4 is damaged, the scan can recover previously recorded usage or fall back to v3.
- Devin: `~/.local/share/devin/cli/sessions.db` — the Devin CLI's SQLite session store, opened read-only (`$XDG_DATA_HOME` is honored). Devin runs in BB through the `acp-devin` provider and writes no JSONL session logs.
- Kilo Code: `~/.local/share/kilo/kilo.db` — the Kilo CLI's SQLite session store, opened read-only (`$XDG_DATA_HOME` and `APPDATA` are honored). Kilo Code runs in BB through the `kilocode` provider. Its database is the only Kilo Code source: `~/.kilocode/usage.jsonl` is deliberately not scanned, so a bridge-written log cannot double-count turns the database already reports
- FX: `~/.fx/usage.jsonl`
- Grok Agent: `~/.grok/logs/unified.jsonl`
- Pi: `~/.pi/agent/sessions/**/*.jsonl`, `~/.bb/pi-bridge-sessions`, `~/.bb/plugins/provider-pi/bridge-data/sessions`, and the active bb machine’s provider-pi bridge directory. Resumed sessions copied from the legacy directory count once on new scans. You can add other session directories in plugin settings. If you previously tracked both copies manually, historical totals may still include duplicates because Usage preserves counts from deleted logs.
- Prime Agent: root sessions in `~/.prime/agent/sessions/*.jsonl` and recursive-agent sessions under `~/.prime/agent/session-artifacts/**/*.jsonl`, plus optional custom session directories in plugin settings
- OpenCode: assistant-message usage from the last 90 days, recorded by `opencode db` (v1) or the read-only local database (v2)
- Antigravity: `~/.antigravity-acp/usage.jsonl`, written by the `bb-plugin-antigravity-acp` provider bridge (the `agy` CLI has no session log of its own in a stable, parseable shape, so the bridge is the source of truth, one line per turn it runs)
- Grok Build limits: credit usage and reset times from the Grok billing endpoint, using the local Grok login (`~/.grok/auth.json`, respecting `GROK_HOME` and `GROK_AUTH_PATH`)
- OpenCode Go limits: plan windows from `https://opencode.ai/zen/go/v1/usage`, authenticated with the `opencode-go` credential in `~/.local/share/opencode/auth.json` on each machine
- Account Pooler limits: non-secret account summaries from the enabled BB `account-pool` plugin’s `account.list` RPC, including Codex limit windows and Claude five-hour, weekly, and model-family limits. API key accounts show that subscription limits are unavailable. This adds quota cards, not per-account token or cost attribution. Pool refresh failures retain the last successful snapshot with a warning; an absent or disabled pool plugin needs no configuration.

Collectors run in the plugin's bb host worker on each enrolled machine, one non-interactive `sh` process per collector, so syncing opens no terminal sessions. On Windows they run under Git for Windows' `sh`.

JSON-log collection requires Node.js on each enrolled machine. Logs are streamed and reduced to usage metadata on that machine, so large histories are not transferred through BB's file API. A metadata-only per-file cache in `~/.cache/bb-plugin-usage/json-log-scan-v1/` makes later syncs reparse only changed files. The initial 365-day scan can take longer on machines with large histories.

### Codex accounts

Both active and archived sessions are scanned. In the plugin settings, separate paths with semicolons or newlines. Each machine expands `~` to its own home.

- **Extra Codex homes** (`codexHomes`) adds paths to the main Codex total. These paths and `~/.codex` take precedence over sibling discovery. An existing `~/.codex-profiles/<name>` folder listed by its exact path keeps its original separate profile.
- **Extra Codex profile homes** (`codexProfileHomes`) assigns a display name to a separate account. For example, `Work=~/work-codex; Personal=~/personal-codex`. A bare path uses its last folder name. A label of `codex` groups that profile under Codex. An explicit name overrides a discovered name for the same directory.
- **Discover sibling Codex profiles** (`discoverCodexSiblings`) also checks `~/.codex-<name>` directories. This is off by default because backup folders can contain copies of sessions. The standard `~/.codex-profiles/<name>` layout works without this option.

Profile labels appear in Usage. The collector identifies each separate profile by a digest of its resolved directory and sends no raw home paths in usage rows. Edit the label before the equals sign to rename a profile and its retained history. Removing a profile from the scan keeps its previous usage. Moving logs between separate accounts or switching between grouped and separate tracking can count copied history again. Keep each account in one location.

The first sync after upgrading rebuilds Codex metadata. Primary usage keeps its existing identity. Previously named accounts are matched to their original profile folders. If a Codex scan is incomplete, the plugin keeps the last complete snapshot and retries on the next sync.

Devin collection requires Node.js 22.13 or newer (for `node:sqlite`) on each enrolled machine. The session database is queried read-only and reduced to per-day token aggregates on the host; only usage metadata fields are extracted, so prompts and message content never leave the machine. A missing database reports as no data, while a database that exists but cannot be read (for example under an older Node.js) surfaces as a sync error for the Devin source only. Devin records ACU totals rather than per-request USD, so its usage shows token counts with unknown cost.

Kilo Code collection has the same Node.js 22.13+ requirement and the same read-only, metadata-only contract: each model request's persisted step usage (v1 `step-finish` parts and v2 `session_message` assistant steps; not the session's lifetime counters) is reduced on the host to per-day token aggregates by the host's local day and the model that served the step (history copied into a forked session is counted once, in its source session), and a missing database reports as no data rather than an error. Kilo Code preserves a step's recorded cost when one is logged and otherwise estimates from models.dev token rates; models without recorded costs or catalog rates remain unknown.

FX history follows the rolling retention of FX's local usage ledger. The plugin reads generation usage facts only; FX sessions and prompts are not scanned.

OpenCode v1 collection requires an OpenCode CLI with `opencode db --format json` support. OpenCode v2 collection requires Python 3 on the enrolled machine to read its local SQLite database (the v2 CLI no longer offers `opencode db`). The fixed `SELECT` query aggregates assistant-message usage from the last 90 calendar days—the longest range the dashboard supports—returns only usage metadata, is limited to 900 KB of output, and times out after 60 seconds. OpenCode, Pi, and Prime preserve positive agent-recorded costs and otherwise estimate cost from models.dev token rates. Models without recorded costs or catalog rates remain unknown.

Grok Build limits require Node.js 18+ and a first-party Grok login on the enrolled machine. The collector supports current weekly/monthly credit percentages, legacy monthly budgets, and on-demand caps. Unified credits are labeled as shared across Grok products. Credentials stay on the machine; only normalized limits and a hashed account identity are transferred. API-key-only logins and accounts without a billing plan are skipped. Expired credentials require `grok login`; the plugin does not rotate refresh tokens. The limits card appears only after valid limits have been collected, including 0% usage. First-time failures stay in diagnostics; later failures retain the previous snapshot with a warning. This uses the billing endpoint implemented by [Grok Build](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/extensions/billing.rs), which may change between releases.

OpenCode Go limit collection requires `curl` plus either `jq` or Node.js on the enrolled machine, and an OpenCode Go subscription configured in OpenCode's auth file. The API key stays on that machine: the collector reads it locally, calls the usage endpoint, and reports only window percentages and reset times. Machines without a Go credential or plan are skipped silently. Transient failures retain the last successful snapshot and are shown alongside the cached values.

Reset availability and expiry are separate from each usage window’s automatic rollover. Codex reset details require Node.js and a recent official Codex CLI on a connected machine. The plugin makes read-only `account/read` and `account/rateLimits/read` requests through `codex app-server`; only the matched account’s reset count and expiry metadata leave the machine. It matches the email and personal plan, skips workspace accounts where email alone is ambiguous, and carries details into an unambiguous matching Account Pooler card. Pool-only accounts, workspace accounts, and unsupported CLI versions have unknown availability, so their low-quota action is **Reset options**. This is an integration limitation, not a claim that those accounts cannot receive resets. Unknown expiry is labeled explicitly; expired offers are removed locally. Exact dates are available on hover, and countdowns update every 30 seconds.

Claude’s CLI usage interface does not expose reset offers, so low-quota Claude cards show **Reset options** without a count or expiry. [Claude Settings > Usage](https://claude.ai/settings/usage) shows availability, the affected limit, and any expiry. [Claude’s reset documentation](https://support.claude.com/en/articles/17007452-what-is-a-limit-reset) describes the web/desktop redemption flow. Use the account shown on the card when signing in to a provider page. The plugin does not redeem credits automatically or infer expiry from a normal five-hour/weekly rollover.

The plugin never stores prompts or message content. It stores timestamps, agent/model identifiers, token buckets, pricing status, and aggregate cost. To break usage down by project it also records the working directory's final segment (the project folder name, e.g. `bb-plugin-usage`) for agents that log one; the full directory path is never stored or transferred. FX uses the spend recorded in its local usage ledger, OpenCode, Pi, and Prime prefer positive agent-recorded costs and fall back to standard API-rate estimates, and other agents use standard API-rate estimates when models.dev can resolve a model, then agent-reported cost when available. They are not subscription-billing totals.

Missing log roots are treated as normal “no data” results. Offline machines, unreadable files, malformed collector output, missing runtime tools, query failures, and timeouts are retained as per-agent sync states so available history remains visible with an error notice.

### Cursor through the ACP provider

Cursor subscription limits can also come from BB's `acp-cursor-sdk` provider.
BB names custom ACP providers `acp-<id>`, and this plugin only reads that exact
key, so the `customAgents` entry must already use `"id": "cursor-sdk"`; entries
with other IDs are not discovered here. On that entry, set `"dialect": "cursor"`
and `"providerUsage": true`. BB then reads the native Cursor CLI credentials and
dashboard endpoints; the adapter does not need a quota extension. SDK login
credentials are separate, so this reports the account signed in through the
native Cursor CLI. Native Cursor may stay disabled. When both providers are
enabled on a machine, they contribute a single Cursor entry: native quotas are
used when available, otherwise the SDK provider's. Matching Cursor accounts on
different machines are still grouped into one card. Each machine's subscription
query may take up to 20 seconds.

## Pricing

Recorded and unpriced requests are kept in separate aggregate buckets so a recorded cost never suppresses estimates for other requests. Known providers use only their own catalog rates, including aliases for dated snapshots. Rows from providers the catalog does not list — typically proxy gateways reporting bare model names — instead resolve the model against first-party vendors, trying the full name before decorated variants such as `-high` or `-expires-on-…`, then a catalog-wide unique match. Unknown models remain unpriced. Costs, charts, and shares cover priced usage only. Catalog estimates use current base token rates, without context-tier adjustments or invoice reconciliation.

If normal lookup fails, four community builds reported under `alibaba` or an uncatalogued `local` provider use Alibaba’s `qwen4-35b-a3b` rate when available. These estimates represent equivalent API usage. The [supported build names](../lib/pricing.ts) must match in full.

## Requirements

Requires BB 0.36 or newer. Replacing an existing composer draft from **Add with bb**
or **Fix with bb** needs a BB build with SDK 0.6.214 or newer. On older builds,
clear an existing draft before using these actions.

## Collector builds

Host collector functions stay in TypeScript, but run as standalone JavaScript on
enrolled machines. `npm run generate:collectors` compiles their source into the
checked-in `lib/host-scripts.generated.ts` strings before BB bundles the server.
This prevents bundler helpers from leaking into remote commands. Regenerate and
commit that file when changing a host function; `npm test` checks it is current.
`npm run test:built` executes the commands from `dist/server.js` in fresh Node
processes, so production-only packaging failures are covered too.

## Backlog

- **Voice cost integration**: Thaura bills audio transcription separately ($0.006 per audio minute via `/v1/audio/transcriptions`), which the token-based ledger does not capture. Track per-call audio minutes alongside tokens (or accept a logged `total_cost` covering them) so voice usage prices correctly.
