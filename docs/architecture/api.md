# API reference

The Shadow API is a [Fastify 5](https://fastify.dev) service. Every request and response is
validated against Zod schemas from `@shadow/schemas` (via `fastify-type-provider-zod`), and an
OpenAPI 3.1 document is generated from them:

- Swagger UI: `http://localhost:4000/docs`
- Raw document: `http://localhost:4000/openapi.json`

This page is a human-readable summary; the OpenAPI document is authoritative for field-level
detail. Types referenced below (`Trace`, `Branch`, `ShadowEvent`, `Fork`, `Replay`,
`Comparison`, `ReconstructedState`, `TraceExport`, ...) are defined in `packages/schemas/src`.

## Conventions

- Base URL: `http://<SHADOW_API_HOST>:<SHADOW_API_PORT>` (default `http://127.0.0.1:4000`).
  Versioned routes are prefixed with `/api/v1`; `/health`, `/docs` and `/openapi.json` are not.
- Content type: `application/json` for request and response bodies.
- Ids are opaque strings (`^[A-Za-z0-9_.:-]+$`, max 128 chars). Shadow generates prefixed ids
  (`trc_…`, `br_…`, `evt_…`), but clients may supply their own where the schema allows.
- Timestamps are ISO 8601 with offset.
- Every response carries an `x-request-id` header. Clients may send their own `x-request-id`;
  otherwise one is generated (`req_…`). Request ids appear in structured logs and error bodies.
- Authentication is off by default. With `SHADOW_API_TOKEN` set, every `/api/*` request (and
  `/metrics`) must
  send `Authorization: Bearer <token>` or receives `401 unauthorized`; `/health`, `/docs` and
  `/openapi.json` stay open (see [SECURITY.md](../../SECURITY.md)).
- CORS is enabled for the origins in `SHADOW_CORS_ORIGINS` (default the local web app). A page
  on one of them may read `content-disposition`, `x-request-id` and the `x-shadow-*` response
  headers (`x-shadow-truncated`, `x-shadow-matched`, `x-shadow-missing`,
  `x-shadow-trace-count`), so a browser client can tell that an export was cut.
- Request bodies are limited to `SHADOW_MAX_BODY_BYTES` (default 10 MiB).
- With `SHADOW_RATE_LIMIT_PER_MINUTE` set, each client gets that many `/api/*` requests per
  minute: per API key when the request carries one, per client IP otherwise (`x-ratelimit-*`
  headers report the budget; `429 rate_limited` when spent). `/health`, `/metrics` and the docs
  are never limited. Off by default.

### Pagination

Two paginated shapes exist:

- **Sequence cursors** (events): `{ items: T[], nextCursor: string | null }`. Pass `nextCursor`
  back as `cursor`. The cursor encodes the last returned `sequence`; `limit` is 1–1000, default 200.
- **Trace listing**: `{ items: TraceSummary[], nextCursor: string | null, total: number }`.
  The cursor encodes an offset; `limit` is 1–200, default 50.

`GET /comparisons`, `GET /audit` and `GET /shares` use the first shape with a cursor that
encodes the last returned row, newest first.

### Errors

All errors use one envelope:

```json
{
  "error": {
    "code": "not_found",
    "message": "trace trc_123 was not found",
    "details": { "resource": "trace", "id": "trc_123" },
    "requestId": "req_5f0c…"
  }
}
```

| Status | `code`                                           | When                                                                                                                       |
| ------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 400    | `validation_error`                               | Body, query or params failed schema validation (`details` lists issues), or a query or path value has a NUL character      |
| 400    | `bad_request`                                    | Semantically invalid input (invalid cursor, bundle validation failure, invalid event, branch/trace mismatch)               |
| 400    | `unsupported_schema_version`                     | An ingested event's `schemaVersion` has another major than the server (`details.supported`); the batch is not stored       |
| 404    | `not_found`                                      | Unknown route or entity (`details.resource`, `details.id`)                                                                 |
| 409    | `conflict`                                       | Duplicate project slug, trace id, branch name, event id or sequence; import of an existing trace with `idStrategy: "keep"` |
| 413    | `payload_too_large`                              | Body exceeds `SHADOW_MAX_BODY_BYTES`                                                                                       |
| 415    | `unsupported_media_type`                         | Missing or non-JSON content type, empty JSON body                                                                          |
| 422    | `not_forkable`                                   | Fork point is a replay bookkeeping event                                                                                   |
| 422    | `not_forked`                                     | Replay requested on a root branch                                                                                          |
| 422    | `unsupported_mode`                               | `mode: "historical"` sent to the replay endpoint                                                                           |
| 422    | `agent_not_replayable`                           | No program registered for the trace's agent (`details.replayable` lists registered slugs)                                  |
| 422    | `invalid_plan`, `no_program`, `history_mismatch` | Replay plan could not be built                                                                                             |
| 422    | `root_branch`                                    | Attempt to delete the root branch                                                                                          |
| 422    | `same_branch`                                    | Comparison of a branch with itself                                                                                         |
| 429    | `rate_limited`                                   | Client exceeded `SHADOW_RATE_LIMIT_PER_MINUTE` (`retry-after` header, `details.retryAfterMs`)                              |
| 500    | `internal_error`                                 | Unhandled error (logged with the request id)                                                                               |
| 500    | `serialization_error`                            | Response did not match its schema                                                                                          |
| 501    | `live_replay_disabled`                           | `mode: "live"` is not enabled in this release                                                                              |

A request body may nest arrays and objects up to 256 levels deep; a deeper one answers
`400 validation_error`. PostgreSQL keeps neither the NUL character nor half of a surrogate pair
(what remains of an emoji when text is cut inside it), so in the strings and keys of a body
each becomes U+FFFD, the replacement character, and the request is stored.

## Health

### `GET /health`

Returns `200` when the database answers, `503` otherwise.

```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptimeSeconds": 42,
  "database": { "kind": "pglite", "location": "pglite:/…/.shadow/data", "healthy": true },
  "agents": { "replayable": ["refund-agent", "inventory-agent"] },
  "features": {
    "auth": false,
    "retention": { "enabled": true, "days": 30, "intervalMinutes": 60 },
    "otlp": { "path": "/api/v1/otlp/v1/traces", "defaultProject": "otel" }
  }
}
```

`agents.replayable` lists the agent slugs with a registered program (bundled scenarios plus
`SHADOW_REPLAY_MODULES`), so a client can tell before forking whether replay is possible.
`features` reflects the server configuration without exposing secrets.

### `GET /metrics`

Prometheus text exposition (`text/plain; version=0.0.4`). Counters: `shadow_http_requests_total`
(`method`, `route`, `status`) with the `shadow_http_request_duration_ms` histogram,
`shadow_traces_created_total` (`source`), `shadow_events_ingested_total` (`source`),
`shadow_forks_total`, `shadow_replays_total` (`status`), `shadow_comparisons_total` (`kind`),
`shadow_otlp_requests_total`, `shadow_otlp_buffer_flushes_total` (`reason`),
`shadow_s3_exports_total` (`result`) and `shadow_traces_pruned_total`. Gauges sampled at scrape
time:
`shadow_traces`, `shadow_branches`, `shadow_events`, `shadow_replayable_agents`,
`shadow_share_links_active` (share links that are neither revoked nor expired),
`shadow_api_keys_active` (API keys that are neither revoked nor expired),
`shadow_api_keys_expiring_soon` (active keys that expire within 7 days), plus
`process_uptime_seconds`, `process_resident_memory_bytes` and `nodejs_heap_used_bytes`. Counters
reset when the process restarts. When `SHADOW_API_TOKEN` is set the scrape must carry the bearer
token (`/health` stays open).

## Projects and agents

### `GET /api/v1/projects`

`{ items: Project[] }`, ordered by name.

### `POST /api/v1/projects`

Body: `{ slug, name, description?, metadata? }` (`slug` must match `^[a-z0-9][a-z0-9-]*$`).
Returns `201 Project`; `409` if the slug exists. Projects are also created implicitly by
`POST /traces` and by import.

### `GET /api/v1/agents?projectId=`

```json
{
  "items": [Agent],
  "replayable": [{ "slug": "refund-agent", "name": "Refund Agent", "description": "…" }]
}
```

`replayable` lists programs registered in the API's `AgentRegistry`; `Agent.replayable` is true
when the agent slug matches one of them.

CLI: `shadow projects list` and `shadow projects create <slug> [--name] [--description]`.

### `GET /api/v1/stats/agents?from=&to=&project=&collection=&format=`

Per-agent aggregates over traces started in the range (both bounds optional, ISO timestamps;
`project` is a slug; `collection` is a collection's name and counts only the traces in it, so
an unknown name answers no rows):

```json
{
  "from": null,
  "to": null,
  "items": [
    {
      "agentId": "agt_…",
      "agentSlug": "refund-agent",
      "agentName": "Refund Agent",
      "projectSlug": "support-agent",
      "projectName": "Support Agent",
      "traces": 12,
      "completed": 9,
      "failed": 3,
      "running": 0,
      "policyViolations": 2,
      "toolErrors": 1,
      "avgDurationMs": 4210,
      "p95DurationMs": 6100,
      "totalEstimatedCost": 0.0576,
      "avgEstimatedCost": 0.0048,
      "totalTokens": 7476,
      "lastStartedAt": "2026-09-10T08:00:00.000Z"
    }
  ]
}
```

Sorted by trace count, then slug. Computed from the stored trace metrics, so the cost stays
constant in the number of events. `format=csv` answers the same rows as a spreadsheet
(`shadow-agent-stats.csv`: one column per field except the internal `agentId`, an empty cell
where an average is `null`, the header alone when no trace is in range).
CLI: `shadow agents [--project] [--collection] [--from] [--to] [--csv | --out <file>]`, for example
`shadow agents --from 7d`. The Agents page has a Download CSV link for the range, project and
collection on screen.

### `GET /api/v1/stats/models?from=&to=&project=&agent=&collection=`

Model requests grouped by provider and model over the traces in range (every branch, replays
included): `{ from, to, items: [{ provider, model, calls, traces, inputTokens, outputTokens,
totalTokens, estimatedCost, pricedCalls, lastUsedAt }] }`, most expensive first. Tokens and cost
come from the response that answered each request; `pricedCalls` below `calls` means some
responses had no price, so the model should be added with `SHADOW_PRICING_FILE`.
`format=csv` answers the same rows as a spreadsheet (`shadow-model-usage.csv`, one column per
field). CLI:
`shadow models [--project] [--agent] [--collection] [--status] [--outcome] [--from] [--to]
[--csv | --out <file>]`; the Overview page lists the models of
its window.

### `GET /api/v1/stats/tools?from=&to=&project=&agent=&collection=`

Finished tool calls (`tool.response` and `tool.error` events of every branch, replays included)
grouped by tool over the traces in range: `{ from, to, items: [{ tool, calls, traces, errors,
blocked, errorRate, avgDurationMs, p95DurationMs, estimatedCost, lastUsedAt }] }`, busiest
first. `blocked` counts the errors a guard policy raised (`policy_blocked`), a subset of
`errors`; a call still waiting for its result is not counted. Both usage views take
`collection=<name>` to cover only the traces of that collection, so two experiments' tool
and model usage can be compared. They also take `status=` and `outcome=` (an outcome kind, or
`none` for traces without one) to cover only traces in that state or with that ending:
`/stats/tools?outcome=policy_violation` shows which tools the violating runs called and which
calls were blocked. `format=csv` answers the rows as a spreadsheet (`shadow-tool-usage.csv`,
one column per field, the header alone when nothing was called). CLI: `shadow tools [--project] [--agent] [--collection] [--status]
[--outcome] [--from] [--to] [--csv | --out <file>]`; the Overview page lists the tools of its window, each linking to
the explorer filtered by that tool, and each error count to the traces in which it failed; the
Agents page lists an agent's tools under its trend.

### `GET /api/v1/stats/overview?days=&to=&project=&collection=`

Everything the Overview page shows in one call, for the window of `days` days (1 to 90, default 14) ending at `to` (default now), optionally for one project or for the traces in one
collection (`collection` is its name; an unknown name answers zeros): `{ from, to, previousFrom,
totals, previous, daily, topAgents }`. `totals` is `{ traces, completed, failed, running,
failureRate, policyViolations, toolErrors, totalEstimatedCost, totalTokens, p95DurationMs,
agents }`; `previous` is the same for the window of the same length just before `from`, so
deltas can be shown; `daily` is the per-day series across all agents (every day the window
touches, as in the timeseries endpoint); `topAgents` is the five busiest agents of the window,
as `GET /stats/agents` rows. CLI: `shadow overview [--days 7] [--to] [--project] [--collection]` prints the
totals next to the previous period's with the change, then the busiest agents. The Overview and
Agents pages have a Collection filter that applies to everything on them, links included, and
the Overview's Models and Tools tables have CSV links for the period and filters on screen.

### `GET /api/v1/pricing`

`{ version, items: [ModelPricing] }`: the price table used to estimate costs for model
responses that arrive without one (see [cost tracking](../concepts/cost-tracking.md)), sorted by
provider and model. CLI: `shadow pricing [--provider anthropic]`.

### `GET /api/v1/stats/agents/:agentSlug/timeseries?bucket=&from=&to=&project=&collection=&format=`

One agent's traces grouped into UTC buckets (`bucket=day`, the default, or `hour`):
`{ agent, project, bucket, from, to, points }` where each point is `{ start, traces, completed,
failed, policyViolations, avgDurationMs, p95DurationMs, totalEstimatedCost, totalTokens }`.
Every bucket in the range is present, empty ones as zeros with `null` latencies, so charts need
no gap handling. The window defaults to the 30 days (or 48 hours) up to `to`, which defaults to
now; `from` and `to` snap to bucket boundaries and `to` is exclusive in the response. At most
1000 buckets; `400` for larger or inverted ranges and `404` for an unknown agent (or one that is
not in `project`). `collection` counts only the agent's traces in the collection with that name;
the buckets stay the same, and an unknown name leaves them all empty. `format=csv` answers the buckets as a spreadsheet (`shadow-agent-trend.csv`:
one row per bucket and one column per field, empty buckets included, with an empty cell where
a latency is `null`). The Agents page charts it with a "Trend" button per agent, ending the window
at the agent's latest run. CLI: `shadow trend <agent> [--bucket hour] [--metric
totalEstimatedCost] [--from 14d] [--collection] [--csv | --out <file>]`; the CSV holds every bucket with all
its metrics, whatever `--metric` says.

## Traces

### `GET /api/v1/traces`

Query parameters:

| Name            | Type                                                                                                          | Notes                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `cursor`        | string                                                                                                        | from a previous `nextCursor`                                             |
| `limit`         | 1–200 (default 50)                                                                                            |                                                                          |
| `project`       | project slug                                                                                                  |                                                                          |
| `agent`         | agent slug                                                                                                    |                                                                          |
| `status`        | `running` \| `completed` \| `failed`                                                                          |                                                                          |
| `outcome`       | string                                                                                                        | outcome kind, e.g. `policy_violation`; `none` for traces without one     |
| `tag`           | string                                                                                                        | exact tag match                                                          |
| `tool`          | string                                                                                                        | traces that called this tool                                             |
| `toolError`     | string                                                                                                        | traces in which this tool raised an error (on any branch)                |
| `q`             | string                                                                                                        | free text over ids, names, tags, metadata, tools                         |
| `meta`          | `key=value` or `key`                                                                                          | exact top-level metadata match (JSON values understood), or key presence |
| `from`, `to`    | ISO timestamp                                                                                                 | `startedAt` range                                                        |
| `minCost`       | number                                                                                                        | `metrics.totalEstimatedCost >=`                                          |
| `minDurationMs` | number                                                                                                        |                                                                          |
| `sort`          | `startedAt` \| `durationMs` \| `totalEstimatedCost` \| `totalTokens` \| `toolCalls` \| `toolErrors` \| `name` | default `startedAt`                                                      |
| `order`         | `asc` \| `desc`                                                                                               | default `desc`                                                           |
| `format`        | `json` \| `csv`                                                                                               | `csv` returns one document for spreadsheets (see below)                  |

Response: `{ items: TraceSummary[], nextCursor, total }`. `TraceSummary` is a `Trace` plus
`projectSlug`, `projectName`, `agentSlug`, `agentName`.

`format=csv` returns every matching trace as one `text/csv` document instead (columns `id, name,
project, agent, status, outcomeKind, outcomeLabel, startedAt, completedAt, durationMs,
eventCount, modelCalls, toolCalls, toolErrors, inputTokens, outputTokens, totalTokens,
estimatedCost, currency, branchCount, tags, metadata`, with tags space separated and metadata
as JSON), following the cursors server-side in the listing's order up to 10,000 rows;
`x-shadow-truncated: true` says the cap was hit. CLI: `shadow traces list --csv [--out <file>]`
with the usual filters; the explorer's Download CSV link carries the current filters. The
CLI's CSV exports (this one, a branch's events and the audit log) say on stderr when the cap
was hit and how many rows were written.

### `GET /api/v1/traces/summary`

What the traces matching a set of filters add up to. It takes the list's filters (`project`,
`agent`, `status`, `outcome`, `tag`, `tool`, `toolError`, `q`, `from`, `to`, `minCost`,
`minDurationMs`, `meta`, `collection`), without paging or sorting, and answers one object:
`{ traces, running, completed, failed, policyViolations, failureRate, totalEstimatedCost,
avgEstimatedCost, totalTokens, modelCalls, toolCalls, toolErrors, avgDurationMs, p95DurationMs,
firstStartedAt, lastStartedAt }`. `failureRate` is failed over finished traces and the
durations cover finished traces only; they, `avgEstimatedCost` and the two timestamps are
`null` when there is nothing to compute them from. The totals come from one aggregate query
over the same conditions as the list, so "what did last week's failed refund runs cost" is
one request instead of a page-through. A project-pinned key gets its own project's totals.
CLI: `shadow traces summary [--agent … --status … --from 7d …]`, with `--json` for scripts.

With `groupBy=agent|project|status|outcome|tag|day` the answer also carries `groups`: the same
totals for each agent slug, project slug, status, outcome kind (`none` for traces without an
outcome) or UTC day the traces started on, each under its `key` and inside the same filters. Groups come largest first, days oldest first, and stop at 200
(for days, the most recent 200). "Which agent's failures cost the most last week" is
`?status=failed&from=…&groupBy=agent`. Without `groupBy` there is no `groups` field.
`groupBy=tag` answers one group per tag in use: a trace counts under every tag it carries and
an untagged trace under none, so these groups can overlap and need not add up to the totals.
CLI: `shadow traces summary --by agent|project|status|outcome|tag|day` prints the groups as
a table under the totals.

`format=csv` answers the same numbers as a CSV document (`shadow-trace-summary.csv`): one row
per group with the dimension's name heading the first column, or without `groupBy` a single
`all` row under `group`. The other columns are the fields above in that order; a value that
is `null` in JSON is an empty cell. CLI: `shadow traces summary [--by …] --csv` prints the
document and `--out <file>` writes it.

The CLI's `shadow traces summary --from <cutoff> [--to <cutoff>] --compare` asks for two
summaries with the same filters, the window given and the equally long one right before it,
and prints them side by side with the change in each metric.

### `GET /api/v1/traces/facets`

Distinct filter values for the explorer:
`{ projects: [{slug,name}], agents: [{slug,name,projectSlug}], tags: string[], tools: string[],
outcomes: string[] }`. `outcomes` are the outcome kinds traces have declared, sorted.
Query `project=<slug>` limits every list to that project.

### `POST /api/v1/traces`

Body:

```json
{
  "id": "trc_optional",
  "project": "support-agent",
  "agent": "refund-agent",
  "name": "refund-request: defective headphones",
  "startedAt": "2026-09-01T09:12:04.000Z",
  "tags": ["refund"],
  "metadata": { "ticketId": "TCK-20931" }
}
```

Project and agent are slugs and are created on first use. Returns `201 Trace` with
`rootBranchId` (the `main` branch); `409` if `id` already exists.

### `POST /api/v1/traces/export`

Body `{ traceIds?, query?, limit? }`, at least one of the first two. `traceIds` (up to 500)
names traces; `query` takes the trace list's filters (`project`, `agent`, `status`, `outcome`,
`tag`, `tool`, `toolError`, `q`, `from`, `to`, `minCost`, `minDurationMs`, `meta`,
`collection`, without paging or sorting) and adds the newest traces they match, so "every run
that ended in a policy violation last week" leaves as one file for an evaluation set or a bug
report. `limit` (1 to 500, default 500) is how many of the matches are exported at most; it
does not cap the traces named. Returns
the traces as newline-delimited JSON, one `shadow.trace` bundle per line: the named ones in
the order given, then the matched ones newest first, each trace once. The document is
`application/x-ndjson` named `shadow-traces.shadow.ndjson`; `x-shadow-trace-count` carries the
number of lines, `x-shadow-matched` how many traces the selection added,
`x-shadow-truncated` whether more traces matched than `limit` let through (`true` or `false`,
only with a `query`), and
`x-shadow-missing` lists ids that do not exist instead of failing the call. A selection that
matches nothing answers an empty document. A key pinned to a project is refused (`403`) when
any of the traces belongs to another project, and its selection covers its own project. The
call only reads, so a `read` key may make it although it is a `POST`. CLI: `shadow
traces export <id> <id>… [--out <dir> | --out <file>.ndjson]` writes one `<traceId>.json` per
trace or the stream, and takes the list's filters (`--agent`, `--outcome`, `--from`, …) in
place of or next to ids, with `--limit <n>` for the newest few of the matches (a note on
stderr says when more traces matched than were exported); the explorer's bulk bar exports the ticked traces and its "Export bundles" button every
trace the current filters match. `shadow traces import`
loads either form.

### `POST /api/v1/traces/import`

Body: `{ bundle: TraceExport, idStrategy?: "keep" | "regenerate" }` (default `keep`). Validates
the bundle (schema version, references, sequence ordering) and inserts it. With `keep` a trace
with the same id yields `409`; with `regenerate` every id is replaced while references are
preserved. Returns `201 Trace`. Events inserted this way keep their original `source` and
metadata.

### `POST /api/v1/traces/prune`

Retention helper. Body:

```json
{
  "before": "2026-06-01T00:00:00Z",
  "project": "support-agent",
  "agent": "refund-agent",
  "status": "completed",
  "tag": "archived",
  "excludeTag": "keep",
  "keepCollected": true,
  "dryRun": true,
  "limit": 1000
}
```

Only `before` is required. Traces carrying `excludeTag` are never deleted; the CLI sends
`keep` unless told otherwise. With `keepCollected` (`shadow traces prune --keep-collected`),
traces that are in any collection are never deleted either. Deletes (or, with `dryRun`, lists) traces whose `startedAt` is
earlier than the cutoff and that match every given filter, oldest first, up to `limit`
(1–10000, default 1000). Deletion cascades like `DELETE /traces/:traceId`. Response:
`{ dryRun, matched, traceIds, truncated }`; `truncated` is `true` when more traces matched than
`limit` allowed, so call again to continue. From the CLI: `shadow traces prune --before 30d
--dry-run`, then add `--yes`; `--archive <dir>` exports each trace to
`<dir>/<traceId>.shadow.json` before deleting it, so pruned data can be re-imported later.

### `POST /api/v1/traces/tags`

Adds or removes tags on many traces in one call. Body `{ traceIds?, query?, limit?, add?,
remove? }`: `traceIds` (up to 500) names traces, `query` takes the trace list's filters and
selects the newest traces they match (as in `POST /collections/:collection/traces`; `limit`,
1 to 500 and 500 by default, is how many), and at least one of the two is required, as is at
least one of `add` and `remove` (up to 16 tags each). Returns `{ matched, truncated, updated,
missing }`: how many traces the selection added, whether it matched more than `limit` let
through, the ids whose tags were edited, and the named ids that do not exist. Tags stay de-duplicated and searchable as with
`PATCH /traces/:traceId`, and a call that changed something is audited as `traces.tagged`.
CLI: `shadow traces tag triage --agent refund-agent --status failed`, or
`shadow traces tag triage --remove --id <traceId>`. The command takes the list's filters,
`--meta key=value` and `--collection <name>` included, and `--limit <n>` for the newest few
of the matches; it says on stderr when more traces matched than were tagged.

### `GET /api/v1/traces/:traceId`

`{ trace: TraceSummary, branches: Branch[] }`.

### `PATCH /api/v1/traces/:traceId`

Body (at least one field):

```json
{
  "name": "refund-request: escalated",
  "tags": ["refund"],
  "addTags": ["triaged"],
  "removeTags": ["email"],
  "metadata": { "owner": "jordan", "region": null }
}
```

`tags` replaces the list; `addTags`/`removeTags` are applied afterwards and the result is
de-duplicated. `metadata` is merged key by key; a `null` value deletes the key. The trace's
search text is extended with the new values (`?q=` and `?tag=` pick them up immediately).
Returns the updated `Trace`.

### `DELETE /api/v1/traces/:traceId`

`204`. Cascades to branches, events, snapshots, forks, replays, comparisons and artifacts.

## Events

### `GET /api/v1/traces/:traceId/events`

Query: `cursor`, `limit` (1–1000, default 200), `branchId` (default root), `eventType`,
`name` (exact), `severity` (`debug` | `info` | `warn` | `error`), `q` (case-insensitive
substring of the name or type), `afterSequence` (only events with a greater sequence; the
stable way for a poller to read what is new, and the later position wins when combined with
`cursor`) and `inherited` (default `true`; `false` returns only rows stored on the branch). The same filters apply to `GET /api/v1/branches/:branchId/events`. Returns the
effective lineage of the branch ordered by sequence:

```json
{ "items": [ShadowEvent], "nextCursor": "eyJzIjo1OX0" }
```

### `POST /api/v1/traces/:traceId/events`

Body: `{ branchId?: string, events: IngestEvent[] }` with 1–5000 events. `IngestEvent` is a
`ShadowEvent` without `traceId` and with optional `id`, `branchId`, `sequence` and `timestamp`:
the server fills missing ids, assigns the next sequence per branch (explicit sequences are
honoured and must not collide) and stamps the current time. `input`, `output` and `metadata` are
redacted server-side. Returns:

```json
{ "accepted": 12, "branch": Branch, "eventIds": ["evt_…"] }
```

`201` on success; `409` on duplicate id or sequence; `400` if an event fails validation.
Ingesting a `trace.completed` / `trace.failed` event on the root branch closes the trace.

### `GET /api/v1/traces/:traceId/tree?branchId=`

Execution hierarchy for a branch (default root), flattened depth-first:

```json
{
  "branchId": "br_…",
  "events": [ShadowEvent],
  "nodes": [{ "id": "evt_…", "depth": 1, "childCount": 2, "spanDurationMs": 900 }]
}
```

`nodes[i]` describes `events` by id; children nest under `parentEventId`, or under the opener of
their span (see [Events](../concepts/events.md#spans-and-hierarchy)).

`format=csv` returns every matching event of the branch as one `text/csv` document instead
(columns `sequence, timestamp, eventType, name, severity, source, branchId, durationMs, spanId,
parentEventId, inputTokens, outputTokens, totalTokens, estimatedCost, tags, input, output, id`,
with `input` and `output` as JSON), following the cursors server-side up to 100,000 rows;
`x-shadow-truncated: true` says the cap was hit. CLI: `shadow inspect <traceId> --csv [--out
<file>]` with the usual `--branch`, `--type`, `--grep` and `--severity` filters; the trace
page's header links to the selected branch's document.

### `GET /api/v1/traces/:traceId/events/:eventId`

A single `ShadowEvent`.

### `GET /api/v1/traces/:traceId/events/:eventId/state?branchId=`

State and context before and after the event, as seen from a branch lineage (default: the
event's own branch):

```json
{
  "event": { "id": "evt_…", "sequence": 17 },
  "branchId": "br_…",
  "before": ReconstructedState,
  "after": ReconstructedState,
  "stateDiff": [{ "path": "/step", "op": "changed", "before": "decide", "after": "refund" }],
  "contextDiff": []
}
```

`ReconstructedState` is `{ state, context, stateVersion, asOfSequence, fromSnapshotSequence,
appliedEvents, branchId }`.

## Branches, forks and replays

### `GET /api/v1/traces/:traceId/branches`

`{ items: Branch[] }` ordered by creation. CLI: `shadow branches list <traceId>`, which adds
how each fork's last replay went.

### `GET /api/v1/traces/:traceId/forks`

`{ items: Fork[] }`.

### `POST /api/v1/traces/:traceId/forks`

Body:

```json
{
  "forkEventId": "evt_refund_request",
  "parentBranchId": "br_main",
  "name": "limit-100",
  "overrides": [
    { "kind": "context", "op": "set", "key": "refundLimit", "value": 100, "label": "Real limit" }
  ],
  "metadata": {}
}
```

`parentBranchId` defaults to the branch the event is stored on. The fork point is normalised to
an operation boundary (a response forks at its request; a policy outcome at its evaluation or
the guarded tool request). Up to 200 overrides; see
[Forks and overrides](../concepts/forks-and-overrides.md). Returns `201 { branch, fork }` where
`branch.status` is `pending`. Errors: `404` unknown event, `422 not_forkable`, `409` duplicate
branch name.

### `POST /api/v1/traces/:traceId/forks/matrix`

Scenario matrix: fork the same event once per variant, replay each fork deterministically and
compare it with the parent branch.

```json
{
  "forkEventId": "evt_…",
  "variants": [
    {
      "name": "limit-100",
      "overrides": [{ "kind": "context", "op": "set", "key": "refundLimit", "value": 100 }]
    },
    {
      "name": "limit-500",
      "overrides": [{ "kind": "context", "op": "set", "key": "refundLimit", "value": 500 }]
    }
  ]
}
```

1 to 20 variants, each with at least one override; names must be unique and default to the
next `fork-N`. Returns `201 { traceId, forkEventId, parentBranchId, variants }` where every
variant carries its `branch`, `replay`, `comparisonId`, the `outcome` pair with `changed`,
`policyChanged`, a compact `firstDivergence` (or `null` when the run is identical) and metric
`deltas`. Forks, replays and comparisons are stored like manually created ones. A variant whose
replay failed carries that `failed` replay, also when the replay could not be run at all or was
abandoned after `SHADOW_REPLAY_TIMEOUT_SECONDS`; the variants after it still run. `422
agent_not_replayable` is returned before any fork is created, and so is `409 conflict` when a
variant's name is taken by a branch of the trace (`details.names` lists every such name). A
variant whose replay failed has no outcome of its own, so its `outcome.changed` and deltas
describe a fork that stopped part of the way; read `replay.status` first. CLI: `shadow matrix
<traceId> --at <eventId> --vary refundLimit=50,100,500`, which prints the reason under the
table for such a variant and leaves it out of the count of changed outcomes; `--vary-tool tool=json` and `--vary-policy
policy=json` add tool-result and policy-configuration axes (repeat the same name to add values
to an axis; every axis multiplies the grid). The web app's matrix dialog offers the same three
axes.

### `POST /api/v1/batch/counterfactuals`

Batch counterfactual: apply one override set to many recorded traces of an agent, answering
"how many past runs would have gone differently?".

```json
{
  "agent": "refund-agent",
  "at": { "eventType": "tool.request", "name": "refund_order" },
  "overrides": [{ "kind": "context", "op": "set", "key": "refundLimit", "value": 100 }],
  "branchName": "policy-fix",
  "from": "2026-09-01T00:00:00Z",
  "limit": 20
}
```

`at.eventType` defaults to `tool.request`. Optional filters: `project`, `status`, `outcome`
(an outcome kind such as `policy_violation`, or `none`), `tag`, `from`, `to`; `limit` is 1 to
50 (default 20), newest traces first. With `outcome`, "would the runs that ended in a policy
violation still have, under the new limit?" is one request. Each trace is forked on its root
branch at the first matching event, replayed deterministically and compared with the original.
Returns `201 { agent, at, matched, summary: { changed, unchanged, skipped, failed }, results }`
where each result is `ok` (with the branch, replay, `comparisonId`, outcome pair, first
divergence and deltas), `skipped` (no matching event) or `failed` (for example a branch-name
conflict) with a `reason`; one trace's failure never aborts the batch. `422
agent_not_replayable` when the agent has no registered program. CLI: `shadow batch --agent
refund-agent --at refund_order --set refundLimit=100`, with `--status`, `--outcome`, `--tag`,
`--from` and `--to` to pick the traces.

With `"background": true` the batch runs as a job instead: `limit` may go up to 500, and the
response is `202` with a `Location` header and the `BatchJob`
`{ id, kind: "batch_counterfactual", status, request, progress, result, error, createdAt,
startedAt, finishedAt }`. `status` moves from `queued` to `running` to `completed`, `failed` or
`cancelled`; `progress` is `{ total, done, changed, unchanged, skipped, failed }`, updated after
every trace, and `result` holds the usual batch result once the job has finished. Jobs run one at
a time in the API process, in submission order; jobs that were queued or running when the API
stopped are marked `failed` ("interrupted by an API restart") at the next start.

### `GET /api/v1/batch/jobs?status=&limit=`

`{ items: [BatchJob] }`, newest first (`limit` 1 to 100, default 20); `result` is left out
(`null`) in the list.

### `GET /api/v1/batch/jobs/:jobId`

One `BatchJob` with its `result`, or `404`.

### `POST /api/v1/batch/jobs/:jobId/cancel`

Cancels a queued job before it starts, or asks a running one to stop before its next trace (it
then finishes as `cancelled` with the partial result). Returns the `BatchJob`; `409 conflict`
for a job that has already finished. CLI: `shadow batch … --background` (print the job id) or
`--wait` (poll and print the results), and `shadow jobs list|show <jobId>|cancel <jobId>`.

With `SHADOW_WEBHOOK_URL` set, every job that ends posts a `job.finished` notification
regardless of `SHADOW_WEBHOOK_EVENTS`, with `job.status` `completed`, `failed` or `cancelled`,
the agent, project and fork point, the progress counts, the error if any and the start and
finish times (as JSON, or as a chat message with `SHADOW_WEBHOOK_FORMAT=slack` or `discord`).

### `GET /api/v1/traces/:traceId/replays`

`{ items: Replay[] }`, oldest first: every replay of the trace's branches with its status,
start and end, event count and, for a failed one, the error. CLI: `shadow replays <traceId>
[--branch <branchId>] [--failed] [--json]`.

### `GET /api/v1/traces/:traceId/export`

Query `format=shadow` (default) or `format=otlp`. The default is the `shadow.trace` bundle for
the trace, with a `content-disposition` attachment header (`<traceId>.shadow.json`):

```json
{
  "format": "shadow.trace",
  "schemaVersion": "1.0",
  "exportedAt": "…",
  "project": { "slug", "name", "description", "metadata" },
  "agent": { "slug", "name", "description", "metadata" },
  "trace": Trace,
  "branches": [Branch],
  "forks": [Fork],
  "replays": [Replay],
  "events": [ShadowEvent],
  "comparisons": [Comparison]
}
```

With `format=otlp` the response is an OpenTelemetry `ExportTraceServiceRequest` (every branch as
one OTel trace; see [the OTLP integration](../integrations/opentelemetry.md#export-shadow-to-otlp)),
as JSON (`<traceId>.otlp.json`) or, with `encoding=protobuf` or `Accept: application/x-protobuf`,
as `application/x-protobuf` (`<traceId>.otlp.bin`). Unknown formats or encodings are
`400 bad_request`. CLI: `shadow otlp export <traceId> [--out file] [--protobuf] [--collector
<url>]`.

`format=markdown` returns a human-readable report instead (`text/markdown`): a summary table,
the branches with their fork overrides, the root branch's execution as a nested list (capped at
60 events), and the trace's replays and comparisons. `GET /comparisons/:id?format=markdown`
renders a comparison the same way (overrides, outcome and metric deltas, first divergence, tool
call and state differences). CLI: `shadow traces export <id> --markdown [--max-events <n>]` and
`shadow comparisons show <id> --markdown`.

### `GET /api/v1/branches/:branchId`

`Branch`.

### `PATCH /api/v1/branches/:branchId`

Body `{ name?, metadata? }`. Returns the updated `Branch`. A name is unique within its trace:
`409 conflict` when another branch of the trace has it (`details.branchId` says which), as
when a fork is created with a name that is taken. Spaces around a name are dropped, here and
wherever a fork is named. CLI: `shadow branches rename <branchId> <name>`.

### `DELETE /api/v1/branches/:branchId`

Deletes a forked branch and all its descendants: `{ deleted: ["br_…"], comparisons: 2 }`. The
comparisons made with any of the deleted branches are deleted with them, on either side and
from other traces too; `comparisons` says how many. `422 root_branch` for the root. CLI:
`shadow branches delete <branchId...> --yes`, which says which branches and how many
comparisons went with each one.

### `GET /api/v1/branches/:branchId/events`

Same as the trace-scoped events endpoint with `inherited=true`; query `cursor`, `limit`,
`eventType`.

### `GET /api/v1/branches/:branchId/state?eventId=&sequence=`

`ReconstructedState` at the given boundary (inclusive). Defaults to the latest event; `sequence`
may be `-1` for the empty state.

### `POST /api/v1/branches/:branchId/replay`

Body `{ mode?: "historical" | "deterministic" | "live", budget? }` (default `deterministic`).
Runs a deterministic counterfactual replay of a forked branch synchronously and returns
`201 { replay: Replay, branch: Branch }`. Previous replay output on the branch is discarded first.

- `replay.status` is `completed` or `failed`; a history mismatch is reported as `failed` with
  `replay.error` set and a `replay.failed` event on the branch.
- A replay that cannot be run at all (the agent's adapters cannot be created, its events cannot
  be stored) answers with that error. The replay and the branch are marked `failed` and
  `replay.error` starts with `the replay could not be run`.
- A replay runs inside its request, so one that was still running when the API stopped cannot
  finish. At the next start it is marked `failed` ("interrupted by an API restart") together
  with its branch, which can then be replayed again.
- `budget` (`{ maxEvents?, maxCostUsd?, maxDurationMs? }`) aborts the replay once it has produced
  more events, accumulated more estimated model cost, or taken more replayed (virtual) time than
  allowed. The replay is then `failed` with `replay.error` starting `replay budget exceeded`, and
  the `replay.failed` event carries `code: "budget_exceeded"` with the limit, the value reached
  and the totals so far in `details`. CLI: `shadow replay <branchId> --max-events 500
--max-cost 2 --max-duration 60000`. `POST /traces/:id/forks/matrix` and
  `POST /batch/counterfactuals` take the same `budget` and apply it to every replay they run
  (`shadow matrix` and `shadow batch` take the same flags); a variant over budget carries a
  `failed` replay, a batch trace over budget (or whose replay failed for any reason) is a
  `failed` result with the reason, and the rest continue. That holds for a replay that could
  not be run or timed out as well: asked for on its own it answers with the error, inside a
  matrix or a batch it is that variant's or that trace's failure.
- `504 replay_timeout` when the agent program has not finished after
  `SHADOW_REPLAY_TIMEOUT_SECONDS` (default 300; `0` waits for as long as it takes). The replay
  is abandoned: it and the branch are marked `failed`, `replay.error` says so, and the branch can
  be replayed again. This is wall time, and guards against a program that waits for something
  that never comes; `budget.maxDurationMs` bounds the replayed, virtual time instead. The
  program itself cannot be stopped, but whatever it still does is not stored.
- `422 not_forked` for root branches; `422 unsupported_mode` for `historical` (read the events
  instead); `501 live_replay_disabled` for `live`; `422 agent_not_replayable` when no program is
  registered for the agent.
- `409 conflict` while another replay of the same branch is running (the branch reads
  `replaying`): the running replay is left alone and nothing is discarded. Other branches of the
  trace can be replayed at the same time.
- `409 conflict` when the branch, or its trace, was deleted while the replay was running:
  the deletion stands and nothing of the replay is kept.
- `409 conflict` when branches were forked from the branch's replayed events: a new replay
  would delete the events those forks start from. `details.forks` lists them
  (`{ id, name, forkSequence }`); delete them to replay the branch again. Forks that start from
  an event the branch inherited do not stand in the way.

With `SHADOW_WEBHOOK_URL` set, a replay that ends with status `failed` (a history mismatch, an
adapter failure or a replay that could not be run at all, as opposed to a program that fails on
purpose) posts a `replay.failed` notification regardless of `SHADOW_WEBHOOK_EVENTS`:

```json
{
  "type": "replay.failed",
  "sentAt": "2026-09-01T09:20:00.000Z",
  "replay": {
    "id": "rpl_…",
    "mode": "deterministic",
    "error": "replay could not reproduce the recorded prefix: …",
    "startedAt": "…",
    "completedAt": "…"
  },
  "trace": {
    "id": "trc_…",
    "name": "refund-request: defective headphones",
    "projectSlug": "support-agent",
    "agentSlug": "refund-agent"
  },
  "branch": { "id": "br_…", "name": "limit 100" }
}
```

## Artifacts

Documents attached to a trace: an email that was sent, a retrieved page, a generated report.
Content is JSON (strings are fine for text) and is redacted like event payloads.

### `GET /api/v1/traces/:traceId/artifacts?branchId=&eventId=&limit=`

`{ items: Artifact[] }`, oldest first.

### `POST /api/v1/traces/:traceId/artifacts`

Body: `{ branchId?, eventId?, kind, name, contentType? = "application/json", content }`.
`branchId` defaults to the root branch; `eventId` must belong to the trace. Returns `201` with the
stored `Artifact`.

### `GET /api/v1/traces/:traceId/artifacts/:artifactId`

Returns one `Artifact` or `404`. An `Artifact` is `{ id, traceId, branchId, eventId, kind, name,
contentType, content, createdBy, createdAt }`; `createdBy` is the request's actor at creation
(`x-shadow-actor`, `key:<name>` for an API key, else `anonymous`), so notes show who wrote them.

### `DELETE /api/v1/traces/:traceId/artifacts/:artifactId`

Removes the artifact (a note that is no longer right, a document attached by mistake) and
answers `204`; audited as `artifact.deleted` with the kind, name, event and original author.
CLI: `shadow artifacts remove <traceId> <artifactId>`; the web app's notes have a Delete button.

## Collections

Named groups of traces, for example the runs behind an incident, an experiment's variants or a
review queue. A trace can be in any number of collections; deleting a trace removes it from
them, and deleting a collection never deletes traces.

### `GET /api/v1/collections?traceId=`

`{ items: [Collection] }` sorted by name; with `traceId`, only the collections containing that
trace. A `Collection` is `{ id, name, description, traceCount, stats, createdAt, updatedAt }`
where `stats` sums up its traces: `{ completed, failed, running, totalEstimatedCost,
totalTokens }`, so two experiments or incidents can be compared at a glance (`shadow
collections list` shows the failed count and the cost, `shadow collections show <name>` the
totals and the traces, and `shadow collections compare <a> <b>` two collections side by side
with the change). `shadow traces import … --collection <name>` puts imported bundles straight
into a collection, creating it when it is new.

### `POST /api/v1/collections`

Body `{ name, description?, traceIds? }`. Names are unique, up to 64 characters of letters,
digits, spaces and `_ . : -`. Returns `201 { collection, added, missing }`; `409` for a duplicate
name. At most 500 collections.

### `GET | PATCH | DELETE /api/v1/collections/:collection`

`:collection` is the collection id (`col_…`) or its name. `PATCH` accepts `{ name?,
description? }`; `DELETE` answers `204`.

### `GET /api/v1/collections/:collection/export`

Every trace of the collection as newline-delimited JSON: one `shadow.trace` bundle (the body of
`GET /traces/:traceId/export`) per line, oldest trace first, as `application/x-ndjson` named
`<collection>.shadow.ndjson`; `x-shadow-trace-count` carries the number of lines. The whole
document is built in memory, so it suits collections of hundreds of traces, not archives. CLI:
`shadow collections export <collection> [--out <dir> | --out <file>.ndjson]` writes one
`<traceId>.json` per trace into a directory (which `shadow traces import <dir>` loads) or saves
the stream; `shadow traces import <file>.ndjson` loads such a file directly. The Collections
page has an Export link.

### `POST /api/v1/collections/:collection/traces`

Body `{ traceIds?, query?, limit? }`, at least one of the first two. `traceIds` (up to 500)
names traces; `query` takes the trace list's filters (`project`, `agent`, `status`, `outcome`,
`tag`, `tool`, `toolError`, `q`, `from`, `to`, `minCost`, `minDurationMs`, `meta`,
`collection`, without paging or sorting) and adds the newest traces they match, the way the
explorer lists them, so an incident's or an experiment's traces are collected by what they
have in common rather than one id at a time. `limit` (1 to 500, default 500) is how many of
the matches are added at most. Returns `{ collection, added, missing, matched, truncated }`:
traces already in the collection are left alone, unknown ids are reported in `missing`
instead of failing the call, `matched` is how many traces the selection added, and
`truncated` is `true` when it matched more than `limit` let through. CLI: `shadow collections add <name> [ids...] [--agent …
--status … --from 7d …] [--limit <n>]`, which creates the collection when it does not exist
and says on stderr when more traces matched than were added.

### `DELETE /api/v1/collections/:collection/traces/:traceId`

Removes one trace from the collection and returns the `Collection`; `404` when it was not in it.

`GET /api/v1/traces?collection=<name>` filters the trace list (and therefore saved views and
the explorer) to a collection; an unknown name matches nothing. Changes are audited. In the web
app, tick traces in the explorer and use "Add to collection", then filter with the Collection
dropdown. CLI: `shadow collections list|create <name> [traceId…]|add|remove|delete` and `shadow
traces list --collection <name>`.

## Alerts

Threshold rules over recent traces, the first step towards anomaly alerting. A rule measures one
metric over the traces that started inside its window, optionally scoped to an agent or project,
and fires while the value is at or above its threshold.

| Metric              | Value                                                     |
| ------------------- | --------------------------------------------------------- |
| `failure_rate`      | failed traces divided by finished traces (0 to 1)         |
| `policy_violations` | traces whose outcome is a policy violation                |
| `tool_errors`       | failed tool calls, summed                                 |
| `total_cost`        | estimated cost, summed                                    |
| `avg_cost`          | estimated cost per finished trace (mean)                  |
| `p95_duration_ms`   | 95th percentile duration of finished traces, milliseconds |

### `GET /api/v1/alerts/rules`

`{ items: [AlertRule] }` sorted by name. An `AlertRule` is `{ id, name, agent, project, tag,
tool, metric, threshold, windowMinutes, minTraces, keepFiringMinutes, enabled, state, lastValue,
lastTraces, lastEvaluatedAt, lastTriggeredAt, createdAt, updatedAt }` with `state` `ok` or
`firing`.

### `POST /api/v1/alerts/rules`

Body `{ name, metric, threshold, mode?, baselineWindows?, agent?, project?, tag?, tool?,
windowMinutes?, minTraces?, keepFiringMinutes?, enabled? }`. `agent`, `project`, `tag` and
`tool` narrow which traces the rule measures; with `tag`, only traces carrying that tag count,
so one rule can watch `prod` and another `staging`; with `tool`, only traces that called that
tool (on any branch) count, and `tool_errors` counts that tool's errors instead of the traces'
totals, so a rule can watch one flaky integration.
`windowMinutes` is 1 to 43200 (default 60); `minTraces` (default 1) is how many traces the window
must hold before the rule can fire, which keeps a single failed run from tripping a rate rule.
`keepFiringMinutes` (0 to 10080, default 0) is how long a rule keeps firing after it fired even
if the value drops back under the limit, so a metric hovering around the limit raises one alert
and one resolution instead of a burst; the rule resolves at the first evaluation after the hold
that finds it under the limit.
Returns `201`; `409` for a duplicate name, `400` for a `failure_rate` threshold above 1. At most
200 rules.

`mode` is `threshold` (default) or `baseline`. A baseline rule compares the metric with its own
recent history instead of a fixed number: `threshold` is then a multiplier (above 1) and the rule
fires while the current window's value is at least `threshold` times the baseline. The baseline
is the same metric over the `baselineWindows` windows (1 to 90, default 7) immediately before
the current one: sums (`policy_violations`, `tool_errors`, `total_cost`) are averaged per
window, while `failure_rate`, `avg_cost` and `p95_duration_ms` are taken over the whole baseline
period. A
rule with no baseline data, or a baseline of zero, stays `ok`, since there is nothing to
compare against. The window plus its baseline may span at most 90 days. `lastBaseline` on the
rule and `baseline` in the webhook payload carry the value used.

### `POST /api/v1/alerts/preview`

Takes the same body as `POST /api/v1/alerts/rules` and measures it against the recorded traces
now, without storing anything: `{ value, baseline, traces, limit, wouldFire }`, where `limit` is
the threshold (or the baseline times it, `null` without a baseline yet) and `wouldFire` says
whether the rule would be firing after its next evaluation. CLI: `shadow alerts add … --dry-run`;
the web dialog's Preview button.

### `GET | PATCH | DELETE /api/v1/alerts/rules/:ruleId`

`PATCH` accepts `{ name?, threshold?, baselineWindows?, windowMinutes?, minTraces?,
keepFiringMinutes?, tag?, tool?, enabled? }` (`tag: null` and `tool: null` clear a scope)
(the metric and mode are fixed; delete and recreate to change them); disabling a rule
resets it to `ok`. `DELETE` answers `204`. Creating, changing and deleting rules is audited.
CLI: `shadow alerts pause <name>` and `shadow alerts resume <name>` flip `enabled` (the web
dialog has the same toggle), `shadow alerts remove <name>` deletes.

### `POST /api/v1/alerts/evaluate`

Evaluates every enabled rule now and returns `{ items: [{ rule, transition, held }] }` with
`transition` `fired`, `resolved` or `none` and `held` true while only `keepFiringMinutes` keeps
the rule firing. The API also evaluates on a timer, every
`SHADOW_ALERT_INTERVAL_MINUTES` (default 5; `0` turns the timer off). Only a change of state
notifies: with `SHADOW_WEBHOOK_URL` set, the webhook receives `alert.firing` when a rule crosses
its threshold and `alert.resolved` when it recovers, regardless of `SHADOW_WEBHOOK_EVENTS`.
Each transition is also written to the audit log as `alert.fired` or `alert.resolved` by the
actor `system:alerts`, with the rule's name, metric, threshold, scope, the measured value,
baseline and trace count, so `GET /api/v1/audit?actor=system:alerts`, `shadow alerts history
[--rule <nameOrId>] [--from 7d] [--to 1h]` (or the Audit page) is the
alert history; with `--rule` the CLI asks for that rule's entries (`targetType=alert&targetId=`):

```json
{
  "type": "alert.firing",
  "sentAt": "2026-09-30T09:05:00.000Z",
  "rule": {
    "id": "alr_…",
    "name": "refund failures",
    "agent": "refund-agent",
    "project": null,
    "metric": "failure_rate",
    "mode": "threshold",
    "threshold": 0.5,
    "windowMinutes": 360
  },
  "value": 0.75,
  "baseline": null,
  "traces": 4
}
```

`shadow_alert_transitions_total{transition}` on `/metrics` counts state changes. The Agents page
shows firing rules in a banner. CLI: `shadow alerts list`, `shadow alerts add <name> --metric
failure_rate --threshold 0.5 --agent refund-agent --window 6h` (add `--baseline
[--baseline-windows 14]` to make `--threshold` a multiple of the baseline and `--keep-firing 30m`
to hold a fired rule), `shadow alerts remove
<nameOrId>` and `shadow alerts check`, which evaluates and exits 1 while any rule is firing.

## Share links

Read-only links that hand one trace to someone who has no API token, for example a vendor or a
teammate running their own Shadow. The link serves the same `shadow.trace` bundle as `GET
/traces/:traceId/export`, which `shadow traces import <url>` (or `POST /traces/import`) loads.
The trace page's Share button creates, lists and revokes them from the web app.

### `POST /api/v1/traces/:traceId/shares`

Body `{ expiresInHours?, note? }` (1 to 720 hours, default 168). Returns `201 { share, token,
path }` where `path` is `/api/v1/shared/<token>`. The token (`shs_` plus 32 random bytes) is shown
only here; the API stores its SHA-256 hash. A `TraceShare` is `{ id, traceId, note, createdAt,
expiresAt, revokedAt, accessCount, lastAccessedAt }`.

### `GET /api/v1/traces/:traceId/shares`

`{ items: [TraceShare] }`, newest first, without tokens.

### `GET /api/v1/shares?state=&opened=&cursor=&limit=`

`{ items: [TraceShare], nextCursor }` across traces, newest first (`limit` 1 to 500, default
100), without tokens: the way to see what is open to people who hold no API token. Pass
`nextCursor` back as `cursor` for the next page; `null` is the last one. `state=active` keeps the
links that still work, `expired` the ones past `expiresAt` and `revoked` the ones that were
revoked. `opened=true` keeps the links somebody opened at least once and `opened=false` the ones
nobody did, such as open links that can be revoked without anyone missing them. Keys pinned to a
project are refused (`403`); they list the links of their own traces with the route above. CLI:
`shadow shares [--state active|expired|revoked] [--opened|--unopened] [--limit <n>]`. The web
app's Shares page lists them with the same filters, starting with the active ones, and revokes a
link after a confirmation.

### `DELETE /api/v1/traces/:traceId/shares/:shareId`

Revokes the link immediately and returns the `TraceShare`; `404` when it is unknown or already
revoked. Deleting the trace removes its links.

### `DELETE /api/v1/traces/:traceId/shares`

Revokes every link of the trace that still works and returns `{ items: [TraceShare] }`, the
links it revoked, newest first: the way to close a trace to everyone who holds a link. Links
that already ran out or were revoked are left as they are, so an empty `items` means nothing
was open. Audited once as `share.revoked` with `count` and `shareIds`. CLI: `shadow traces
unshare <traceId> --all`; the share dialog on the trace page has a Revoke all button that asks
for confirmation first.

### `GET /api/v1/shared/:token`

The only API route that never asks for `SHADOW_API_TOKEN`: the token in the path is the
credential. Returns the bundle with `cache-control: private, no-store` and counts the access.
Unknown, expired and revoked tokens all answer the same `404`. Creating and revoking links is
audited (`share.created`, `share.revoked`). CLI: `shadow traces share <traceId> [--expires 7d]
[--note …] [--web <url>]`, `shadow traces shares <traceId>`, `shadow traces unshare <traceId>
<shareId>`.

The web app renders a link at `/shared/<token>`: a read-only page (header, branch picker, event
tree and event payloads) built only from the bundle, so it works without the API token.
`shadow traces share` prints that URL too (`--web`, default `SHADOW_WEB_URL` or
`http://localhost:3000`).

## Audit log

Every state-changing request is recorded: trace updates, deletions, imports and prunes, forks,
matrices, replays, branch renames and deletions, comparisons (made and deleted), artifacts,
batches (run, queued, cancelled) and shared views. Ingestion and trace creation are not, to keep the log about
decisions rather than traffic. Entries outlive the traces they mention.

### `GET /api/v1/audit?traceId=&action=&actor=&targetType=&targetId=&from=&to=&cursor=&limit=`

`{ items: [AuditEntry], nextCursor }`, newest first (`limit` 1 to 500, default 100), where an
`AuditEntry` is `{ id, at, actor, action, targetType, targetId, traceId, details, requestId }`.
`details` holds what changed (for example a fork's overrides, a rename, a prune's cutoff and up
to 100 deleted trace ids) and passes through server-side redaction. `action` is one action
(`key.revoked`) or, with a trailing `.*`, every action of a group (`key.*`, `share.*`,
`alert.*`, `collection.*`). `targetType` keeps the
entries about one kind of resource (`trace`, `branch`, `comparison`, `artifact`, `job`, `view`,
`alert`, `collection`, `webhook` or `key`) and `targetId` those about one resource, which is how
to read the history of a collection, an alert rule or an API key. `from` and `to` (ISO
timestamps, both optional and inclusive) keep the entries recorded in that range; `400` when
`from` is after `to`.

The `actor` is whatever the client sends in the `x-shadow-actor` header: the CLI sends
`--actor`, `SHADOW_ACTOR` or the OS user name, the web app sends `NEXT_PUBLIC_SHADOW_ACTOR` or
`web`, and the SDK sends `sdk`. Values that are not a plain name (letters, digits, spaces and
`_.@:+/-`, up to 128 characters) are stored as `anonymous`; retention sweeps are recorded as
`system:retention`. The actor is self-reported until Shadow has per-user authentication, so
treat the log as an operational record, not as proof of identity. CLI: `shadow audit [--trace
<traceId>] [--action <action>] [--by <actor>] [--target-type <type>] [--target <id>] [--from
7d] [--to 1h]`, where `--from` and `--to` take an ISO timestamp or an age; the web app lists it
at `/audit`, where it can be narrowed by action, actor and a range of days (whole days in the
browser's time zone), and each row's History button narrows it to that entry's target. Its
Action menu lists the groups (`key.*`) above the single actions.

`format=csv` returns every matching entry as one `text/csv` document instead (newest first,
columns `at, actor, action, targetType, targetId, traceId, requestId, details` with `details`
as JSON), following the cursors server-side up to 10,000 entries; `x-shadow-truncated: true`
says the cap was hit. CLI: `shadow audit --csv [--out <file>]`; the Audit page has a Download
CSV link that keeps the current filters.

### `GET /api/v1/audit/summary?traceId=&action=&actor=&targetType=&targetId=&from=&to=`

Counts the entries the same filters would list, without returning them:

```json
{
  "total": 5,
  "firstAt": "2026-10-01T10:00:00.000Z",
  "lastAt": "2026-10-01T13:00:00.000Z",
  "actions": [
    { "action": "collection.created", "count": 2 },
    { "action": "alert.created", "count": 1 }
  ],
  "actors": [
    { "actor": "ana", "count": 3 },
    { "actor": "ben", "count": 2 }
  ]
}
```

`actions` holds every action that occurs and `actors` the 50 busiest actors, both most frequent
first with ties by name; `firstAt` and `lastAt` are when the oldest and newest matching entries
were recorded (`null` when nothing matches). `total` counts every match, including entries by
actors beyond the 50. Paging parameters and `format` are ignored; `400` when `from` is after
`to`. CLI: `shadow audit --summary` with the filters of `shadow audit` prints the total, the
time span and both tables (`--json` for the answer as it is); quote a group in the shell, as in
`shadow audit --summary --action 'key.*'`. The Audit page shows it under a Summary button for
the filters on screen; a name in it narrows the log to that action or actor.

## Shared saved views

Named trace-explorer filter sets stored by the API, so everyone using the same deployment sees
them (the web app also keeps per-browser views in `localStorage`).

### `GET /api/v1/views?name=`

`{ items: [SavedView] }` sorted by name (at most 200). With `name`, the one view of that name or
`404`. A `SavedView` is `{ id, name, query, description, createdAt, updatedAt }`, where `query`
is the explorer query string, which is also valid as `GET /api/v1/traces` parameters.

### `POST /api/v1/views`

Body `{ name, query, description? }`. `query` may only contain trace list filters (`project`,
`agent`, `status`, `outcome`, `tag`, `tool`, `toolError`, `q`, `from`, `to`, `minCost`,
`minDurationMs`, `collection`, `meta`, `sort`, `order`)
with values the list endpoint accepts; `cursor` and `limit` are dropped and the keys sorted, so
equal filters produce equal strings. Creates the view (`201`) or, when a view with that name
exists, replaces its query and description and keeps its id (`200`). Invalid queries are `400
validation_error`.

### `DELETE /api/v1/views/:viewId`

`204`, or `404` for an unknown id. CLI: `shadow views list|save <name> [query]|delete
<nameOrId>`, and `shadow traces list --view <name>` lists traces through a view (explicit options
override its filters).

## Conversation import

### `POST /api/v1/import/anthropic`

Imports a stored Anthropic Messages API conversation as a new trace (`source: "anthropic"`, tag
`anthropic`). Body `{ messages, system?, tools?, model?, responses?, project?, agent?, name?,
traceId?, tags?, metadata?, startedAt? }`: `messages` is the array as sent to the API (1 to 2000
entries of `{ role: "user" | "assistant" | "system", content }` with content blocks kept
verbatim), and `responses` optionally supplies `stop_reason`, `usage`, `model` and `id` per
assistant message. Returns `201 { traceId, name, events, summary: { turns, toolCalls,
serverToolCalls, unmatchedToolUses, orphanToolResults, stopReason } }`; `409` when `traceId`
exists, `400` for malformed bodies. The mapping to model spans, tool spans, notes, context and
state is described in [the Anthropic integration](../integrations/anthropic.md). CLI: `shadow
import anthropic <file> [--agent …] [--model …] [--tag …]`.

### `POST /api/v1/import/openai`

Imports a stored OpenAI Chat Completions conversation as a new trace (`source: "openai"`, tag
`openai`). Body `{ messages, tools?, model?, responses?, project?, agent?, name?, traceId?,
tags?, metadata?, startedAt? }`: `messages` is the array as sent to the API (1 to 2000 entries of
`{ role: "system" | "developer" | "user" | "assistant" | "tool", content?, tool_calls?,
tool_call_id? }` kept verbatim), and `responses` optionally supplies `finish_reason`, `usage`,
`model` and `id` per assistant message. Returns `201 { traceId, name, events, summary: { turns,
toolCalls, unmatchedToolCalls, orphanToolResults, finishReason } }`; `409` when `traceId`
exists, `400` for malformed bodies. The mapping is described in
[the OpenAI integration](../integrations/openai.md). CLI: `shadow import openai <file>
[--agent …] [--model …] [--tag …]`.

## OpenTelemetry ingestion

### `POST /api/v1/otlp/v1/traces`

Accepts an OTLP/HTTP `ExportTraceServiceRequest` as `application/x-protobuf` (the exporters'
default) or `application/json`; malformed protobuf answers `400 bad_request`. Every OpenTelemetry trace in the payload becomes, or extends, the
Shadow trace `trc_otel_<traceId>`; spans are mapped following the GenAI semantic conventions as
described in [docs/integrations/opentelemetry.md](../integrations/opentelemetry.md). Response:

```json
{
  "partialSuccess": {},
  "shadow": {
    "traces": [
      {
        "traceId": "trc_otel_…",
        "otelTraceId": "…",
        "created": true,
        "accepted": 14,
        "skipped": 0,
        "buffered": 0
      }
    ]
  }
}
```

`skipped` counts spans already stored (retried exports). With `SHADOW_OTLP_BUFFER_SECONDS` set,
the spans of a trace whose root span has not ended yet are held in memory instead of being
stored: `buffered` is then how many spans are waiting and nothing of the trace exists yet. The
batch that ends the root span stores the whole trace in one ordered pass; a trace whose root
never arrives is stored as it is once the window has passed (also when the buffer is full,
1,000 traces or 5,000 spans per trace, and at shutdown). Spans for a trace that is already
stored are never held. Requires the bearer token when `SHADOW_API_TOKEN` is set.

## Comparisons

### `GET /api/v1/comparisons?traceId=&branchId=&outcome=&stale=&limit=&format=`

`{ items: Comparison[], nextCursor }`, newest first, keyset-paginated (`limit` 1–1000, default
200; pass `nextCursor` back as `cursor`). `branchId` matches either side;
`traceId` matches the base trace or the target trace of a cross-trace comparison.
`outcome=changed` keeps the comparisons whose target ended with a different outcome than the
base and `outcome=same` the ones where it did not: which forks changed how the run ended.
`stale=true` keeps the comparisons that a later replay of one of their branches has overtaken
(see `stale` under `POST /comparisons`) and `stale=false` the ones that are still current.
CLI: `shadow comparisons list [traceId] [--branch <branchId>] [--outcome changed|same]
[--outdated|--current]`; without
a trace it lists comparisons across traces, with a `TRACE` column for the base's trace.

The Comparisons tab of a trace has the `outcome` and `stale` filters and a Download CSV link
for what it lists. `format=csv` returns every matching comparison as one `text/csv` document instead (newest
first, one row each: `id, createdAt, traceId, targetTraceId, baseBranchId, baseBranch,
targetBranchId, targetBranch, outcome, baseOutcome, targetOutcome, policy, divergenceSequence,
divergence, costDelta, tokensDelta, durationMsDelta, toolCallsDelta`, where `outcome` and
`policy` are `changed` or `same`, the deltas are target minus base and the last column is
`stale`, `true` or `false`), following the cursors
server-side up to 5,000 comparisons; `x-shadow-truncated: true` says more match. CLI: `shadow
comparisons list [traceId] --csv [--out <file>]`, with the same filters.

### `POST /api/v1/comparisons`

Body `{ baseBranchId, targetBranchId }`; the branches must differ. They may belong to different
traces: two separately recorded runs then share no prefix and every step is aligned by content
(`targetTraceId` is set on the result and the comparison is listed under both traces, but not
exported with either). Computes and stores the comparison; returns `201 Comparison`:

```json
{
  "id": "cmp_…",
  "traceId": "trc_…",
  "targetTraceId": null,
  "baseBranchId": "br_main",
  "targetBranchId": "br_fork1",
  "createdAt": "…",
  "result": ComparisonResult,
  "stale": false
}
```

`stale` is `true` on a comparison read later (`GET /comparisons`, `GET /comparisons/:id`) when
one of its branches was replayed after the comparison was made: a replay replaces the branch's
events, so the stored result is about events that are gone. Compare the branches again for a
current one. It is worked out when the comparison is read, and is neither stored nor exported.
The web app marks such a comparison `outdated` on the Comparisons tab, and its page says why
and has a Compare again link. `shadow comparisons list` writes `outdated` next to its outcome
and `shadow comparisons show` says so under the title, with the command that compares the two
branches again.

`409 conflict` while either branch is being replayed (`details.branchId` says which): its
events are stored only once the replay has run, so there is nothing yet to compare.

### `DELETE /api/v1/comparisons/:comparisonId`

Deletes one stored comparison and answers `204`; the branches it compared are not touched.
`404` for an id that is not, or no longer, a comparison. Audited as `comparison.deleted` with
the two branches and their names as they were compared. CLI: `shadow comparisons delete
<comparisonId...> --yes`, or `shadow comparisons delete --outdated [--trace <traceId>] --yes`
for every comparison that a later replay overtook (it lists them with `stale=true` and deletes
each; without `--yes` it only says how many there are). In the web app each row of a trace's
Comparisons tab has a Delete button.

See [Branch comparison](../concepts/branch-comparison.md) for the `ComparisonResult` structure.

### `GET /api/v1/comparisons/:comparisonId`

`Comparison`.

## Configuration

| Variable                            | Default                                       | Purpose                                                   |
| ----------------------------------- | --------------------------------------------- | --------------------------------------------------------- |
| `DATABASE_URL`                      | unset (PGlite)                                | `postgres://…`, `pglite://<dir>` or `memory://`           |
| `SHADOW_DATA_DIR`                   | `.shadow/data`                                | PGlite directory when `DATABASE_URL` is unset             |
| `SHADOW_API_HOST`                   | `127.0.0.1`                                   |                                                           |
| `SHADOW_API_PORT`                   | `4000`                                        |                                                           |
| `SHADOW_LOG_LEVEL`                  | `info`                                        | pino level                                                |
| `SHADOW_AUTO_MIGRATE`               | `true`                                        | apply migrations at startup                               |
| `SHADOW_AUTO_SEED`                  | `true`                                        | seed demo data when the database is empty                 |
| `SHADOW_MAX_BODY_BYTES`             | `10485760`                                    | request body limit                                        |
| `SHADOW_RATE_LIMIT_PER_MINUTE`      | `0` (off)                                     | `/api/*` requests per API key (or client IP) per minute   |
| `SHADOW_REDACT_PATTERNS`            | empty                                         | comma-separated extra key regexes for redaction           |
| `SHADOW_CORS_ORIGINS`               | `http://localhost:3000,http://127.0.0.1:3000` |                                                           |
| `SHADOW_OTLP_DEFAULT_PROJECT`       | `otel`                                        | project for OTLP traces without `service.namespace`       |
| `SHADOW_OTLP_BUFFER_SECONDS`        | `0` (off)                                     | hold spans of running OTLP traces this long (see above)   |
| `SHADOW_OTLP_EXPORT_URL`            | unset                                         | OTLP/HTTP endpoint that finished traces are forwarded to  |
| `SHADOW_EXPORT_DIR`                 | unset                                         | directory that finished traces are written to as bundles  |
| `SHADOW_EXPORT_S3_BUCKET`           | unset                                         | bucket that finished traces are uploaded to (see below)   |
| `SHADOW_EXPORT_S3_ENDPOINT`         | regional AWS endpoint                         | S3-compatible endpoint (MinIO, R2, Ceph…)                 |
| `SHADOW_EXPORT_S3_REGION`           | `us-east-1`                                   | signing region                                            |
| `SHADOW_EXPORT_S3_PREFIX`           | unset                                         | key prefix inside the bucket                              |
| `SHADOW_EXPORT_S3_ACCESS_KEY_ID`    | unset                                         | credentials for the bucket (plus `_SECRET_ACCESS_KEY`,    |
| `SHADOW_EXPORT_S3_SESSION_TOKEN`    | unset                                         | optional STS session token)                               |
| `SHADOW_WEBHOOK_FORMAT`             | `json`                                        | `json` notification, a `slack` or a `discord` message     |
| `SHADOW_WEB_URL`                    | unset                                         | public web app URL used for links in chat notifications   |
| `SHADOW_OTLP_EXPORT_HEADERS`        | unset                                         | `name=value` headers for the collector, comma separated   |
| `SHADOW_OTLP_EXPORT_ENCODING`       | `protobuf`                                    | `protobuf` \| `json`                                      |
| `SHADOW_WEBHOOK_URL`                | unset                                         | POST finished-trace notifications here                    |
| `SHADOW_WEBHOOK_SECRET`             | unset                                         | HMAC-SHA256 key for `x-shadow-signature-256`              |
| `SHADOW_WEBHOOK_EVENTS`             | `failures`                                    | `failures` \| `policy_violations` \| `all`                |
| `SHADOW_WEBHOOK_PROJECTS`           | unset (all)                                   | comma-separated project slugs whose traces notify         |
| `SHADOW_WEBHOOK_TAGS`               | unset (all)                                   | comma-separated tags, one of which a trace must carry     |
| `SHADOW_WEBHOOK_OUTCOMES`           | unset (any)                                   | comma-separated outcome kinds a trace must end with       |
| `SHADOW_WEBHOOK_MIN_COST`           | `0` (any)                                     | estimated cost in USD a trace must have reached to notify |
| `SHADOW_RETENTION_DAYS`             | unset                                         | delete traces older than N days (see below)               |
| `SHADOW_RETENTION_INTERVAL_MINUTES` | `60`                                          | how often the retention sweep runs                        |
| `SHADOW_RETENTION_FAILED_DAYS`      | unset                                         | failed traces keep for N days instead (see below)         |
| `SHADOW_RETENTION_PROJECT_DAYS`     | unset                                         | per-project windows, `slug=days` pairs (see below)        |
| `SHADOW_ALERT_INTERVAL_MINUTES`     | `5`                                           | how often alert rules are evaluated (`0` disables)        |
| `SHADOW_PRICING_FILE`               | unset                                         | JSON price list that adds to or overrides built-in prices |
| `SHADOW_INGEST_SAMPLE_RATE`         | `1`                                           | fraction of new traces the API stores (0 to 1)            |
| `SHADOW_RETENTION_KEEP_TAG`         | `keep`                                        | tag that exempts a trace from retention (empty disables)  |
| `SHADOW_RETENTION_KEEP_COLLECTED`   | `true`                                        | leave traces that are in a collection alone               |
| `SHADOW_AUDIT_RETENTION_DAYS`       | unset                                         | delete audit entries older than N days                    |
| `SHADOW_API_TOKEN`                  | unset                                         | bearer token required on `/api/*` when set                |
| `NEXT_PUBLIC_SHADOW_API_TOKEN`      | unset                                         | token the web app sends (must match)                      |
| `NEXT_PUBLIC_SHADOW_ACTOR`          | `web`                                         | actor the web app reports in the audit log                |
| `NEXT_PUBLIC_SHADOW_API_URL`        | `http://localhost:4000`                       | used by the web app                                       |

### OTLP forwarding

With `SHADOW_OTLP_EXPORT_URL` set, the API exports every trace whose root branch finishes (the
same trigger as the webhook) with the OTLP mapping of `GET /traces/:traceId/export?format=otlp`
and POSTs it to that endpoint, in protobuf by default. Traces that arrived through the OTLP
endpoint are not forwarded again. Delivery runs off the ingestion path with
three attempts and exponential backoff on `5xx`/`429`; other rejections are logged once.
`shadow_otlp_exports_total{result}` on `/metrics` counts `delivered`, `rejected`, `failed` and
`export_failed`. `/health` reports `features.otlp.export`.

### `POST /api/v1/webhook/test`

Sends a `webhook.test` notification (`{ type, sentAt, message }`, or its chat rendering) to the
configured webhook once, signed like any other, and reports `{ delivered, status, error, format,
durationMs }` without retrying; `409 webhook_not_configured` when `SHADOW_WEBHOOK_URL` is not
set. Audited as `webhook.tested`. CLI: `shadow webhook test` (exit 1 when not delivered); the
Settings page's Deployment section has a "Send test notification" button.

### File export

With `SHADOW_EXPORT_DIR` set, the API writes every trace whose root branch finishes as the
self-contained bundle of `GET /traces/:traceId/export` to
`<SHADOW_EXPORT_DIR>/<project slug>/<traceId>.json`, so an archive, a sync job to object
storage or `shadow traces import <dir>` on another instance (which imports every bundle under
the directory and skips traces that already exist) can pick it up. Traces that
arrived through the OTLP endpoint are written too. Each bundle is written to a temporary name
and renamed into place, so a reader never sees a partial file. Imported bundles are not
written out again. Writing runs off the ingestion path and
failures are logged. `shadow_file_exports_total{result}` on `/metrics` counts `written` and
`failed`; `/health` reports `features.fileExport`.

### Object storage export

With `SHADOW_EXPORT_S3_BUCKET`, `SHADOW_EXPORT_S3_ACCESS_KEY_ID` and
`SHADOW_EXPORT_S3_SECRET_ACCESS_KEY` set, the API uploads the same bundle as the file export to
`<bucket>/<SHADOW_EXPORT_S3_PREFIX>/<project slug>/<traceId>.json` with a `PUT Object`
request signed with AWS Signature Version 4 (header-based, path-style addressing), so no AWS
SDK is needed and any S3-compatible service works: AWS S3 (`SHADOW_EXPORT_S3_REGION`, default
`us-east-1`, picks the endpoint), or MinIO, Cloudflare R2, Ceph and others through
`SHADOW_EXPORT_S3_ENDPOINT`. Temporary credentials pass their `SHADOW_EXPORT_S3_SESSION_TOKEN`.
Uploads run off the ingestion path; a `5xx` or network failure is retried three times with
backoff, a `4xx` (wrong credentials, missing bucket) is logged and not retried.
`shadow_s3_exports_total{result}` counts `written`, `rejected`, `failed` and `export_failed`;
`/health` reports `features.s3Export` with the bucket, endpoint and prefix. The bucket's own
lifecycle rules give the archive its retention.

### Webhooks

With `SHADOW_WEBHOOK_URL` set, the API posts a JSON notification when a trace's root branch
finishes. `SHADOW_WEBHOOK_EVENTS` selects which: `failures` (default: failed traces, which
includes policy violations), `policy_violations` only, or `all`; `SHADOW_WEBHOOK_PROJECTS`
(comma-separated slugs) restricts finished-trace notifications to those projects, so a channel
hears about production and not about CI runs, and `SHADOW_WEBHOOK_TAGS` (comma-separated)
restricts them to traces carrying at least one of the tags, which pairs with the SDK's
`SHADOW_TAGS` to notify about one deployment only. `SHADOW_WEBHOOK_OUTCOMES` (comma-separated
outcome kinds, `none` for traces without an outcome) narrows them to traces that ended a given
way: with `SHADOW_WEBHOOK_EVENTS=all` and `SHADOW_WEBHOOK_OUTCOMES=escalated` a channel hears
about escalations only, failed or not. It narrows the event filter and never widens it.
`SHADOW_WEBHOOK_MIN_COST` (US dollars) adds
a cost floor: a finished trace notifies only when its estimated cost reached it, so with
`SHADOW_WEBHOOK_EVENTS=all` a channel hears about the expensive runs and nothing else, and
with `failures` about the failures worth a look. Alerts, failed replays and batch jobs are
not filtered this way: alert rules carry their own scope. The body is:

```json
{
  "type": "trace.finished",
  "sentAt": "2026-09-01T09:12:09.100Z",
  "reason": "policy_violation",
  "trace": {
    "id": "trc_…",
    "name": "refund-request: defective headphones",
    "projectSlug": "support-agent",
    "agentSlug": "refund-agent",
    "status": "failed",
    "outcome": { "kind": "policy_violation", "label": "Policy violation" },
    "startedAt": "…",
    "completedAt": "…",
    "tags": ["refund"],
    "metrics": {
      "durationMs": 65500,
      "modelCalls": 2,
      "toolCalls": 3,
      "toolErrors": 1,
      "totalTokens": 1234,
      "estimatedCost": 0.0123
    }
  }
}
```

`metrics` are the root branch's totals when it finished (the same numbers the trace page
shows): how many model and tool calls it made, how many tool calls failed, the tokens used and
the estimated cost in USD, so a receiver can route an expensive failure differently from a
cheap one without a second request.

Headers: `x-shadow-event` (the notification type: `trace.finished` here, `alert.firing` /
`alert.resolved` for [alerts](#alerts), `replay.failed` for failed replays, `job.finished` for
background batch jobs), `x-shadow-delivery: <traceId or ruleId>:<sentAt>` and, when
`SHADOW_WEBHOOK_SECRET` is set, `x-shadow-signature-256: sha256=<HMAC-SHA256 hex of the body>`
so receivers can verify authenticity. Deliveries never block ingestion; 5xx and 429 responses
are retried three times with backoff, other rejections are logged once. `/health` reports
whether the webhook is enabled and its format.

#### Chat notifications

`SHADOW_WEBHOOK_FORMAT=slack` sends a chat message instead: `{ text, blocks }` as a Slack
incoming webhook expects (Mattermost and Rocket.Chat incoming webhooks accept the same `text`),
with a header line such as `:rotating_light: refund-agent: Policy violation`, fields for the
trace, outcome, project and agent, duration, usage (model calls and tokens, tool calls and
failures, estimated cost) and tags, for alerts the metric against its
threshold or baseline, the window and the scope, and for failed replays the branch, mode and
error. With `SHADOW_WEB_URL` set (the public base URL
of the web app) the trace name links to its page and alert rules link to the Agents page. The
`x-shadow-*` headers and the signature are sent with every format. `SHADOW_WEBHOOK_FORMAT=discord`
sends the same message as a Discord incoming webhook expects it: the headline as `content` and
the fields, text and context as one embed, with Markdown links. The JSON format remains the
contract for programmatic receivers.

### Authentication and API keys

With `SHADOW_API_TOKEN` set, every `/api/*` request and `/metrics` needs `Authorization: Bearer
<credential>`, where the credential is the token itself or an API key. Keys are created with
`POST /api/v1/keys` (`{ name, scope?, project?, expiresInDays? }`, scope `ingest` by default) by a
request authenticated with the token or an `admin` key; the response `{ key, secret }` is the
only time the secret (`shk_…`) is shown, since only its hash is stored. `expiresInDays` (1 to 365) makes the key stop working on its own at `expiresAt`; an expired key is refused like a
revoked one (`401`) and stays in the listing. `GET /api/v1/keys` lists keys
(`{ id, name, scope, project, prefix, createdAt, lastUsedAt, revokedAt, expiresAt }`, never
secrets; `state=active|expired|revoked`, `scope=` and `project=` narrow the list, and
`unusedDays=N` (1 to 365) keeps the keys not used in the last N days, counting a key that was
never used from its creation, so `state=active&unusedDays=30` finds credentials to retire;
`expiringDays=N` (1 to 365) keeps the keys that still work and run out within the next N days,
the ones to rotate before clients start getting `401`),
`DELETE /api/v1/keys/:nameOrId` revokes one, effective from the next request, and
`POST /api/v1/keys/:nameOrId/rotate` issues a replacement: it answers
`201 { key, secret, retired }` with a new key under the same name, scope, project pin and expiry,
while the current key is revoked at once and renamed `<name>:rotated:<stamp>` so its history
stays readable. CLI: `shadow keys rotate <nameOrId>`; the Settings page has a Rotate button.

| Scope    | Allowed requests                                                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ingest` | `POST /traces`, `POST /traces/:id/events`, `POST /traces/:id/artifacts`, `PATCH /traces/:id`, `POST /traces/import`, `POST /otlp/v1/traces`, `POST /import/*` |
| `read`   | every `GET`, and `POST /traces/export`, which only reads (a pinned `read` key: only its project, see below)                                                   |
| `admin`  | everything, like the token                                                                                                                                    |

An `ingest` key may be pinned to a project (`project`): it then records only into that project.
`POST /traces` and `POST /traces/import` must name it, requests about an existing trace must
concern one of its traces, `POST /import/anthropic` defaults to it and refuses another, and the
OTLP endpoint uses it as the default project and refuses exports whose resource names a
different one, all with `403`.

A `read` key may be pinned the same way and then sees that project only. `GET /traces`,
`GET /traces/facets`, `GET /stats/agents`, `GET /stats/overview` and
`GET /stats/agents/:slug/timeseries` take the pin as their `project` filter and refuse another
one; `GET /projects` and `GET /agents` list the pinned project only; `GET /traces/:id/*`,
`GET /branches/:id/*` and `GET /comparisons/:id` must concern one of its traces, and
`GET /comparisons` must name one with `traceId`. Endpoints that are not scoped to a project
(`/audit`, `/keys`, `/views`, `/collections`, `/alerts/rules`, `/batch/jobs`) answer `403`;
`/pricing` and the public `/shared/:token` stay available. `admin` keys cannot be pinned.

A request outside a key's scope is `403 forbidden`; an unknown or revoked key is `401`. Audit
entries for requests made with a key use `key:<name>` as the actor regardless of
`x-shadow-actor`. Without `SHADOW_API_TOKEN` the API is open and keys are not consulted. CLI:
`shadow keys list [--state active|expired|revoked] [--scope <scope>] [--project <slug>] [--unused 30d] [--expiring 14d]|create <name> --scope ingest|read|admin [--project <slug>] [--expires <days>]|revoke <nameOrId>`
(`--project` pins an `ingest` or `read` key, `--expires` sets `expiresInDays`), or the
web app's Settings page, whose key list narrows by state, by idle time and to the working keys
that expire within 7, 30 or 90 days; pass a key as `--token` or `SHADOW_TOKEN`.

### Sampling

`SHADOW_INGEST_SAMPLE_RATE` below `1` makes the API keep only that fraction of new traces. The
decision is a deterministic function of the trace id, the same FNV-1a hash the SDK uses for
`sampleRate`, so retries of a run decide the same way, and a client and a server sampling at
the same rate keep the same traces rather than thinning twice; with different rates the lower
one wins. A sampled-out trace is never stored: `POST /traces` answers `202 { id, rootBranchId,
sampled: false }` with a handle the client can keep using, and the trace's later
`POST …/events`, `PATCH /traces/:id` and `POST …/artifacts` answer `202 { sampled: false }`
instead of `404`, so SDKs do not retry. `GET` requests for such a trace are `404`. A request can
force a trace through with the header `x-shadow-sample: keep`; a trace that exists (forced, or
created before sampling was turned on) is always served. Explicit imports (`/traces/import`,
`/import/anthropic`, the OTLP endpoint) are not sampled. `shadow_traces_sampled_out_total` on
`/metrics` counts discarded traces and `/health` reports `features.sampling`.

### Retention

With `SHADOW_RETENTION_DAYS` set, the API deletes traces whose `startedAt` is older than the
window at startup and then every `SHADOW_RETENTION_INTERVAL_MINUTES`. Traces tagged with
`SHADOW_RETENTION_KEEP_TAG` (default `keep`; add it from the trace header, the SDK or
`shadow traces update --tag keep`) are exempt, and so are traces in any collection unless
`SHADOW_RETENTION_KEEP_COLLECTED=false` (a collection is a deliberate grouping, such as an
incident or an experiment, that should outlive the retention window). Each sweep uses the same
code path as `POST /api/v1/traces/prune` in batches of 500 (at most 20 batches per sweep, so a
large backlog drains over several intervals without blocking ingestion) and logs a
`retention sweep` line with the cutoff and count. Sweeps never overlap. Retention applies to the
seeded demo traces too; with `SHADOW_AUTO_SEED` the demo is re-created only when the database is
empty.

`SHADOW_RETENTION_FAILED_DAYS` puts failed traces (which includes policy violations) on their
own clock: they are deleted after that many days instead of the window that applies to their
project, longer to keep what gets debugged later, or shorter to drop noisy failures first. Each
sweep then makes two passes per window, one over everything else and one over failed traces,
and the failed pass is audited with `status: "failed"`; `/health` reports the window as
`features.retention.failedDays`.

`SHADOW_RETENTION_PROJECT_DAYS` gives projects their own windows as `slug=days` pairs
(`support=90,ci=7`): a listed project is swept with its own number of days on the same schedule,
even when `SHADOW_RETENTION_DAYS` is unset, and the global pass leaves listed projects alone.
Each per-project pass is audited with its `project` and `retentionDays`, and `/health` lists
the windows under `features.retention.projects`.

The audit log has its own clock: `SHADOW_AUDIT_RETENTION_DAYS` deletes audit entries older than
that many days on the same sweep (and enables the sweep on its own when trace retention is
off). Unset, audit entries are kept forever.

Logs are structured JSON (pretty-printed on a TTY outside production) and redact
`authorization`, `cookie`, `password`, `apiKey`, `token`, `secret` and any key matching
`SHADOW_REDACT_PATTERNS`.
