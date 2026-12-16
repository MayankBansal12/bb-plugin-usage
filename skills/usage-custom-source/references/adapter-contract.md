# Adapter protocol v1

The plugin runs `node /absolute/path/adapter.mjs --since YYYY-MM-DD` on the
registered machine, without a shell. The adapter path is resolved through symlinks
and stored as its canonical absolute .mjs path. Node must be available there. Await any helper processes before exiting. The cutoff
is the same server-local calendar day used by the 365-day retention policy; the dashboard shows up to 90 days. Emit retained
native usage on every run, including corrections, filtered by this cutoff.
Use absolute paths or paths derived from the adapter file/home, never the cwd.

Stdout is JSONL, one complete usage record per line. Stderr is diagnostics only.
Exit zero only after a complete scan. Empty stdout means no usage found and
does not delete history. A malformed record or nonzero exit rejects the entire
scan and preserves the last successful data. Never advance a destructive cursor.

```json
{"version":1,"id":"session-42:request-3","timestamp":"2026-11-08T14:30:00+05:30","modelProviderId":"openai","model":"gpt-6-astra","project":"my-app","uncachedInputTokens":800,"cachedInputTokens":200,"cacheWriteTokens":0,"outputTokens":100,"costUsd":0.002}
```

- `id`: stable native request ID (combine with session ID if necessary), max 300
  characters. Never use the file path, timestamp, scan time, line position, or
  counter values as identity. Duplicate IDs within one output are rejected;
  deduplicate native copies before emitting them.
- `timestamp`: valid ISO timestamp with `Z` or an explicit timezone offset.
  Its calendar date determines the dashboard day; include the event's local
  offset if local-day reporting matters. Do not shift timestamps through the
  plugin server's timezone. Timestamps over a day into the future are rejected.
- `modelProviderId` and `model`: actual model provider and model, not the coding
  agent. Unknown model prices are shown as unknown.
- All four token fields are required nonnegative integers, at most 10^12 each.
  They are **disjoint**: uncached input excludes both cache reads and writes;
  output includes reasoning tokens if the native total already includes them.
  A request's processed tokens are their sum. Convert cumulative native usage
  into per-request deltas or stable aggregate buckets; never sum running totals.
- `costUsd`: optional nonnegative actual recorded USD, **including zero**.
  When present it wins over catalog estimates; when omitted the plugin estimates
  using known model prices. Do not use zero to mean unknown.
- `project`: optional project name (max 80 characters), never a full transcript.
  If a directory is supplied, only its final segment is stored.
  Names, model fields, and IDs must be printable strings. Unknown fields are
  rejected so prompts/message bodies cannot accidentally enter storage.

`test` previews all scanned records. `add` and `sync` report only records from
that scan retained within the cutoff, not newly added records or all stored history.

Identity is `(machine ID, source slug, record ID)`. Reruns replace matching
records, including lower/zero counts or corrected timestamps. Absent records
remain until a successful rescan prunes them by the retention cutoff. Paused
and offline sources keep their stored history until scanned again. Moving/renaming the adapter
with the same source slug preserves this identity. Copies on different machines
are separate sources: do not register the same synced logs twice.

Limits: 60 seconds per scan, 4 MiB combined stdout/stderr, 10,000 records, and
100 registered custom sources. Exceeding a limit fails the scan; no truncation
or partial import occurs. For large histories, choose aggregation at initial setup: emit one record per day/model/
provider/project/**cost mode** using a stable bucket ID. Keep records with
recorded USD separate from those needing estimates: summing only known costs
in a mixed bucket would suppress estimation for the other requests. Recompute
whole buckets so later corrections replace them. When a correction moves usage
between buckets, also emit the old bucket with its corrected totals (zero if
empty); omitting it deliberately preserves its previous usage. Choose request
or bucket IDs at initial setup and keep
that scheme stable; switching schemes would create additional records.
If an existing source hits a limit, replay fewer days using the same IDs.
Start a different aggregation scheme only on a new, non-overlapping day;
never re-emit already imported requests as new daily buckets.

Before registering, prove native sample totals agree with the normalized
output. Schema validation alone cannot detect a wrong interpretation of an
agent's cache or cumulative counters.
