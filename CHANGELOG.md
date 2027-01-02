# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, minor releases
may contain breaking changes to package and HTTP APIs; the stored trace schema only changes with a
migration (see `docs/concepts/schema-versioning.md`).

## [Unreleased]

### Added

- The delete dialog of the Branches tab says what goes with the branch: which branches were
  forked from it, and how many comparisons were made with it or with them. It used to say only
  that forks and comparisons are removed.
- `shadow comparisons delete --outdated [--trace <traceId>] --yes` deletes every comparison
  that a later replay of one of its branches has overtaken, for one trace or across traces.
  Without `--yes` it says how many there are and deletes nothing.
- `shadow branches delete` says how many comparisons went with each branch it deleted, and
  its refusal without `--yes` says that comparisons go too. Deleting a branch has taken the
  comparisons made with it since the API began to count them in its answer; the command only
  named the branches.
- The Comparisons tab of a trace can list only the outdated comparisons, the ones a later
  replay of a branch has overtaken, or only the current ones, next to its outcome filter. The
  CSV download follows both.
- `GET /api/v1/comparisons?stale=true` lists only the comparisons that a later replay has
  overtaken and `stale=false` only the current ones, as JSON pages or CSV. `shadow comparisons
  list --outdated` and `--current` ask for them, which with `--json` gives the ids to hand to
  `shadow comparisons delete`.
- `shadow comparisons list` writes `outdated` next to the outcome of a comparison whose branch
  was replayed after it was made and counts them under the table; `shadow comparisons show`
  says so under the title, with the `shadow compare` command that compares the two again.
- The Comparisons tab of a trace marks a comparison `outdated` when one of its branches was
  replayed after it was made. Its page says so above the result and has a Compare again link,
  which compares the two branches as they are now.
- Comparisons carry `stale` when the API lists or returns them: `true` when one of the two
  branches was replayed after the comparison was made, so that its result is about events the
  replay replaced. The CSV export has it as its last column. Until now such a comparison read
  exactly like a current one.
- Each comparison on the Comparisons tab of a trace has a Delete button, which asks first and
  keeps both branches. The Activity tab and the Audit page say which two branches the deleted
  comparison was of.
- `shadow comparisons delete <comparisonId...> --yes` deletes saved comparisons. It reports
  each one it could not delete and goes on with the rest.
- `DELETE /api/v1/comparisons/:comparisonId` deletes one stored comparison, audited as
  `comparison.deleted`. A comparison could only be removed by deleting one of its branches or
  the whole trace, so every comparison ever made of a branch stayed in its list.
- `shadow branches list <traceId>` lists a trace's branches with the branch each was forked
  from and how its last replay went, `shadow branches rename <branchId> <name>` renames one
  and `shadow branches delete <branchId...> --yes` deletes forks with the branches forked
  from them. Branches could be renamed and deleted in the web app and the API only, though a
  refused replay says to delete the forks in its way.
- `shadow replays <traceId>` lists the replays of a trace's branches with the branch name, how
  long each took, how many events it produced and why it failed; `--branch` and `--failed`
  narrow the list and `--json` prints it as the API gave it.
- Forks have a Replay button on the Branches tab of a trace, to run a replay again after it
  failed or never started. A refusal by the API is shown on the row, and the button is off
  while other branches are forked from the events the replay produced, which a new replay
  would delete; it then names those forks.
- The Branches tab of a trace says how each fork's last replay went: when it ran and how many
  events it produced, that it is still running, or that it failed and why (for example
  "interrupted by an API restart"). A fork that was never replayed says so.
- The Comparisons tab of a trace can show only the comparisons whose outcome changed or only
  those that ended alike, and has a Download CSV link for what it lists.
- The Audit page has a Summary button: how many entries the filters match, the time they span
  and the counts by action and by actor, where a name narrows the log to it.
- The Action menu of the Audit page offers every action of a kind at once (`key.*`, `view.*`,
  `alert.*` and so on) above the single actions.
- The web app has a Shares page: the share links of every trace with who they were for, when they
  expire and whether anybody opened them, filtered by state and use, with a Revoke button.
- The Models and Tools tables on the Overview page have a CSV link that downloads their rows
  for the period, project and collection on screen.
- The Overview and Agents pages narrow to one collection: totals, charts, models, tools, trends
  and the CSV download cover only its traces, and links to the explorer keep the filter.
- `GET /shares` takes `opened=true|false`, and `shadow shares` takes `--opened` and `--unopened`,
  to tell the share links somebody used from the ones nobody ever opened.
- `GET /shares` is paginated: it answers a `nextCursor` and takes it back as `cursor`, so links
  beyond the newest 500 can be reached. `shadow shares` now says that older links exist only
  when they do, instead of whenever the page was full.
- `shadow audit --summary` counts the matching audit entries by action and by actor instead of
  listing them, with the same filters as `shadow audit` (including groups such as
  `--action 'key.*'`).
- `GET /audit/summary` counts the audit entries a filter matches by action and by actor, with
  the total and the time they span, to see who did what without paging through the log.
- `GET /audit` takes a group of actions as `action=key.*` (a trailing `.*`): every action that
  starts with `key.`, such as created, rotated and revoked keys in one listing or CSV.
- The Agents page has a Download CSV link that saves the per-agent statistics for the range
  and project on screen.
- The key list on the Settings page narrows to the working keys that expire within 7, 30 or 90
  days, so the ones to rotate next are one choice away.
- Each row of the Audit page has a History button that narrows the log to that entry's target
  (one key, view, alert rule, trace and so on); the filter stays in the address and applies to
  the CSV download.
- The key list on the Settings page narrows to active, expired or revoked keys and to keys not
  used for 7, 30 or 90 days, and shows how many keys match.
- The Audit page filters by a range of days (From and To), kept in the address and applied to
  the CSV download as well.
- The share dialog shows how many links of the trace are open and has a Revoke all button
  (with a confirmation) that closes them in one step; the audit log says how many went.
- `/metrics` exposes `shadow_api_keys_active` and `shadow_api_keys_expiring_soon` (active keys
  that expire within 7 days), so an alert can fire before a key runs out.
- `shadow keys list --expiring <age>` (such as `14d` or `2w`) lists the working keys that
  expire within that time.
- `GET /keys` takes `expiringDays` (1 to 365) to list the keys that still work and expire
  within that many days, so they can be rotated before clients are refused.
- `shadow traces unshare <traceId> --all` revokes every share link of the trace that still
  works and prints the links it revoked.
- `DELETE /traces/:traceId/shares` revokes every share link of a trace that still works in
  one call and answers the links it revoked, with a single audit entry.
- `shadow keys list` takes `--state`, `--scope`, `--project` and `--unused <age>` (such as
  `30d` or `4w`), so `shadow keys list --state active --unused 30d` shows the working keys
  that nobody has used for a month.
- `GET /keys` takes `unusedDays` to list the keys that have not been used for that many days
  (a key that was never used counts from its creation): with `state=active`, the credentials
  that still work but that nobody uses.
- `GET /keys` takes `state=active|expired|revoked`, `scope` and `project` to list only the keys
  that still work, the ones of one scope, or the ones pinned to one project.
- `/metrics` exposes `shadow_share_links_active`, the number of share links that are neither
  revoked nor expired, so a dashboard or an alert can watch how much is open without a token.
- `shadow shares` lists the share links of every trace with their trace, state, expiry and
  how often they were opened; `--state active` shows what is open right now.
- `GET /shares` lists the share links of every trace, newest first and without tokens, and
  `state=active|expired|revoked` narrows it: which read-only links are open right now.
- `shadow alerts history` takes `--from` and `--to` (ISO timestamps or ages such as `7d`).
- `shadow comparisons list` takes `--csv` and `-o, --out <file>` to print or save every
  matching comparison as CSV, and says on stderr when the export was cut at the API's cap.
- `GET /comparisons` takes `format=csv` and answers the matching comparisons as a spreadsheet,
  one row each with both branches, whether the outcome and the policy decisions changed, the
  first divergence and the cost, token, duration and tool-call deltas.
- `shadow comparisons list` no longer needs a trace: without one it lists saved comparisons
  across traces, and `--branch <branchId>` and `--outcome changed|same` narrow either form.
- `GET /comparisons` takes `outcome=changed|same` to list only the saved comparisons whose
  target branch ended differently from the base, or only the ones where it did not.
- `shadow audit` takes `--target-type <type>`, `--target <id>`, `--from` and `--to` (ISO
  timestamps or ages such as `7d`), for the table and the CSV export alike.
- `GET /audit` takes `targetType` and `targetId` to list or export the entries about one kind
  of resource or one resource: the history of a collection, an alert rule or an API key.
- `GET /audit` takes `from` and `to` to list or export only the entries recorded in a time
  range: what happened during an incident, or since the last review.
- `shadow overview` and `shadow trend <agent>` take `--collection <name>` to cover only the
  traces in one collection; the overview's heading names it.
- `GET /stats/overview` takes `collection`: the totals, the previous period, the daily series
  and the busiest agents then cover only the traces in that collection.
- `GET /stats/agents/:agentSlug/timeseries` takes `collection` to count only the agent's
  traces in one collection, bucket by bucket, in the JSON and the CSV.
- `GET /stats/agents` takes `collection` and `shadow agents` takes `--collection <name>` to
  aggregate only the traces in one collection, as the tool and model usage views already
  could: which agents a set of collected regressions belongs to, and what they cost.
- `shadow trend <agent>` takes `--csv` and `-o, --out <file>` to print or save every bucket of
  the window with all its metrics as CSV.
- `GET /stats/agents/:agentSlug/timeseries` takes `format=csv` and answers one agent's hourly
  or daily buckets as a spreadsheet, empty buckets included, so a trend can be charted
  outside Shadow.
- `shadow agents` takes `--csv` and `-o, --out <file>` to print or save the per-agent rows as
  CSV, like `shadow tools` and `shadow models`.
- `GET /stats/agents` takes `format=csv` and answers the per-agent rows as a spreadsheet, as
  the tool and model usage endpoints do, so a week's failure and cost figures per agent can
  go into a report as they are.
- `shadow traces tag` and `shadow collections add` take `--limit <n>` to act on the newest
  `n` of the traces the filters match, and say on stderr when more traces matched than were
  tagged or added instead of stopping at 500 without a word.
- `POST /traces/tags` and `POST /collections/:collection/traces` take `limit` (1 to 500) to
  act on only the newest few of the traces a `query` matches, and answer `truncated: true`
  when more traces matched than were tagged or added, as the bulk export does. A cut tagging
  is marked in its audit entry.
- `shadow tools` and `shadow models` take `--csv` and `-o, --out <file>` to print or save the
  usage rows as CSV, with the same filters as the table.
- `GET /stats/tools` and `GET /stats/models` take `format=csv` and answer the usage rows as
  a spreadsheet, with the same filters and order as the JSON, so a week's tool errors or
  model spend can go into a report without reshaping JSON.
- `shadow traces list --csv`, `shadow traces inspect --csv` and `shadow audit --csv` say on
  stderr when the API stopped the CSV at its row limit (`x-shadow-truncated`), with the
  number of rows written, instead of leaving a cut file looking complete.
- The explorer's "Export bundles" button downloads every trace the current filters match
  (the newest 500) as one newline-delimited file of bundles, without ticking rows page by
  page, and says when the filters match more than it exported.
- `shadow traces export --limit <n>` exports the newest `n` of the traces the filters match
  (on its own, the newest `n` traces), and the command says on stderr when more traces
  matched than were exported instead of quietly writing the first 500. Named ids that do
  not exist are counted next to filters too.
- `POST /traces/export` takes `limit` (1 to 500) to export only the newest few of the traces
  a `query` matches, and answers `x-shadow-truncated: true` when more traces matched than
  were exported, so a client can tell a complete export from the first 500 of many.
- `shadow traces export` takes the filters of `traces list` (`--agent`, `--status`,
  `--outcome`, `--tag`, `--from`, …) in place of, or next to, trace ids, and writes the
  matching traces as bundles: `shadow traces export --outcome policy_violation --from 7d
  --out violations.ndjson`.
- `POST /traces/export` takes `query` next to `traceIds`: the trace list's filters, whose
  newest 500 matches are exported as bundles after the traces named, so the runs that ended
  a given way or failed in a window leave as one newline-delimited file. `x-shadow-matched`
  says how many traces the selection found.
- `shadow status` says what narrows the webhook (projects, tags, outcome kinds, cost floor)
  next to its events and format, instead of only that it is on.
- `shadow traces summary --by tag` prints the totals per tag, with a line saying that a trace
  counts under every tag it carries.
- The Settings page's webhook line names the outcome kinds `SHADOW_WEBHOOK_OUTCOMES`
  restricts notifications to, next to the project, tag and cost restrictions.
- The agents page's "What if" dialog can narrow the batch to the traces that ended with one
  outcome kind (or with none), so a changed limit is tried on exactly the runs that ended in
  a policy violation.
- The explorer's "Break down by" menu offers Tag: one row per tag among the matching traces,
  with a note that a trace counts under every tag it carries; a tag's name sets the Tag
  filter.
- `GET /traces/summary?groupBy=tag` breaks the totals down by tag: one group per tag in use,
  a trace counting under each tag it carries, so deployments or experiments marked with tags
  can be read side by side (also as CSV).
- `shadow tools` and `shadow models` take `--status` and `--outcome`, for the usage of failed
  runs only or of the runs that ended with a given outcome kind.
- `GET /stats/tools` and `GET /stats/models` take `status` and `outcome`, so usage can be
  read for failed runs only, or for the runs that ended in a policy violation: which tools
  they called and how often those failed, which models they used and what that cost.
- `shadow batch --outcome <kind>` runs the what-if over the traces that ended with that
  outcome kind (`none` for traces without one), in the foreground or as a background job.
- `POST /batch/counterfactuals` takes `outcome` next to `status` and `tag`, so a what-if can
  run over exactly the traces that ended a given way, such as every policy violation.
- `shadow traces tag` takes `--meta <key=value>`, and `shadow collections add` takes `--meta`
  and `--collection <name>`, so traces can be tagged or collected by a metadata entry or by
  the collection they are already in, as `traces list` filters them.
- `shadow traces summary --csv` prints the totals, or with `--by` the breakdown, as CSV, and
  `--out <file>` writes the document to a file.
- `SHADOW_WEBHOOK_OUTCOMES` restricts finished-trace notifications to traces that ended with
  one of the listed outcome kinds (`none` for traces without an outcome), so a channel can
  hear about escalations or policy violations only. `GET /health` reports the restriction
  under `features.webhook.outcomes`.
- The explorer's totals strip has a "Break down by" menu (agent, project, status, outcome or
  day): a table under the strip shows each group's traces, failures, failure rate, cost in
  total and per trace, tokens and p95 duration. A group's name narrows the list to it, and
  the breakdown downloads as CSV.
- `shadow traces summary --from <cutoff> --compare` sets the window against the equally long
  one before it, with the same filters: traces, failures, failure rate, policy violations,
  cost in total and per trace, tokens, tool errors and p95 duration side by side with the
  change in each. `--json` carries both windows and both sets of totals.
- `GET /traces/summary?format=csv` serves the totals as a CSV document for spreadsheets: one
  row per group when `groupBy` is set, otherwise one row for everything the filters match.
- The explorer has an Outcome filter listing the outcome kinds in use (and "No outcome"),
  kept in the URL and in saved views like the other filters, and the totals strip's policy
  violations are a button that applies it.
- `--outcome <kind>` on `shadow traces list`, `traces summary`, `traces tag` and
  `collections add` filters by declared outcome (`policy_violation`, …, or `none`), and
  `shadow traces summary --by outcome` breaks the totals down by it.
- Traces can be filtered by outcome: `GET /traces?outcome=<kind>` (and with it the CSV
  export, `GET /traces/summary`, saved views, and the selections behind bulk tagging and
  collections) matches traces whose declared outcome is of that kind, such as
  `policy_violation`, and `outcome=none` those without one. `groupBy=outcome` breaks a
  summary down by outcome kind, and `GET /traces/facets` lists the kinds in use as `outcomes`.
- `shadow traces summary --by agent|project|status|day` prints a table under the totals with
  each group's traces, failures, failure rate, cost in total and per trace, tokens and p95
  duration; `--json` carries the groups as the API answers them.
- `GET /traces/summary?groupBy=agent|project|status|day` also answers the totals of each
  group among the matching traces (`groups`, each with its `key`), largest first and days
  oldest first, so one request says which agent, project or day the failures and the cost
  come from.
- The explorer shows a totals strip under the filters: for every trace they match, not only
  the page in view, how many failed and at what rate, policy violations, estimated cost in
  total and per trace, tokens, model and tool calls, and p95 and average duration.
- `shadow traces summary` prints what the traces matching the same filters as `traces list`
  add up to (counts by status, failure rate, cost in total and per trace, tokens, calls,
  average and p95 duration, time span), with `--json` for scripts.
- `GET /traces/summary` answers what the traces matching the list's filters add up to: counts
  by status, policy violations, failure rate, estimated cost in total and per trace, tokens,
  model and tool calls, tool errors, average and p95 duration and the time span, from one
  aggregate query over the same conditions as the list.
- The explorer's selection bar gains "Tag all N matching": the tag goes on every trace the
  current filters match (the newest 500) in one call, whatever is ticked.
- Tags can be added to or removed from many traces in one call: `POST /traces/tags` takes
  trace ids, a `query` with the trace list's filters (the newest 500 matches), or both, and
  is audited as `traces.tagged`; `shadow traces tag triage --agent refund-agent --status
  failed` does it from the command line, with `--remove` to take tags off.
- `SHADOW_WEBHOOK_MIN_COST` gives finished-trace notifications a cost floor in US dollars: a
  trace notifies only when its estimated cost reached it, so a channel can follow the
  expensive runs (with `SHADOW_WEBHOOK_EVENTS=all`) or only the failures worth a look;
  `/health` and the Settings page show the floor.
- SDK: `shadow.withTrace(options, fn)` starts a trace, runs `fn` with it and closes it
  whichever way `fn` goes (`end()` on return, with an outcome derived from the result when
  asked; `fail(error)` on a throw, which is rethrown), so a handler is recorded without its
  own `try`/`finally`.
- The explorer's collection control gains "Add all N matching": every trace the current
  filters match (the newest 500) goes into the named collection, not only the ticked rows, so
  an incident is collected from a filtered view in one step.
- Traces can be put in a collection by what they have in common: `POST
  /collections/:name/traces` takes a `query` with the trace list's filters next to (or instead
  of) `traceIds` and adds the newest 500 matches, and `shadow collections add <name> --agent
  refund-agent --status failed --from 7d` does the same from the command line, creating the
  collection when it does not exist.
- Alert rules can watch `avg_cost`, the estimated cost per finished trace in the window, so a
  rule catches an agent whose runs got more expensive even while traffic, and the total, fell;
  in baseline mode it is compared over the whole baseline period like the rates.
- SDK: a `budget` on the client or on `startTrace` caps a trace's estimated cost, tokens, model
  calls or tool calls; once a tally reaches a limit the next call throws `BudgetExceeded`
  before it runs, the trace records a `budget.exceeded` note and `trace.budgetExceeded` holds
  the hit, so a runaway loop stops at a known cost.
- The top bar shows how many alert rules are firing on every page, with the rule names on
  hover, and links to the Agents page where they are managed; it disappears when none fire.
- `SHADOW_RETENTION_FAILED_DAYS` keeps failed traces (including policy violations) for their
  own number of days instead of their project's retention window, so what gets debugged later
  outlives routine successes (or noisy failures go first); `/health` and the Settings page
  report the window.
- SDK: `trace.stats` tallies what a trace has recorded so far (events, model and tool calls,
  failed or blocked tool calls, tokens, estimated cost and duration) in the process, so an
  agent can log its own usage, stop at a budget or assert on it in a test without asking the API.
- The Alert rules dialog ends with a History section: the last twenty times a rule fired or
  resolved, newest first, with the measured value against its threshold or baseline, the trace
  count and the scope, read from the audit log like `shadow alerts history`.
- `trace.finished` webhook notifications carry the trace's `metrics` (duration, model and
  tool calls, failed tool calls, tokens and estimated cost) as it finished, and the Slack and
  Discord messages show them as a Usage field with the cost in the headline, so a receiver can
  tell an expensive failure from a cheap one without a second request.
- `SHADOW_WEBHOOK_FORMAT=discord` sends notifications as a Discord incoming webhook expects
  them: the headline as `content` and the trace, alert, replay or job details as one embed
  with Markdown links, next to the existing `json` and `slack` formats.
- SDK: with `webUrl` (or `SHADOW_WEB_URL`) set to the web app's public base URL, every trace
  exposes `trace.url`, the page that shows it, for log lines and tickets.
- `shadow alerts history [--rule <name>]` lists when rules fired and resolved, newest first,
  with the measured value, threshold, baseline, trace count and scope of each transition,
  from the audit log.
- The Collections page shows what a collection's traces called and spent: a Tools table
  (calls, errors, p95 latency) and a Models table (calls, tokens, estimated cost) under the
  trace list, from the usage views narrowed to the collection.
- A trace can be put in a collection from its own page: the chips under the title end with
  a "+ collection" control that takes an existing name or a new one.
- `shadow traces import --collection <name>` puts the imported bundles (a file, a directory,
  an `.ndjson` export or a share link) into a collection as they land, creating it when it
  does not exist, so a handed-over incident arrives already grouped.
- The Collections page compares a collection with any other: a Compare with select puts
  their totals side by side (traces, failures and the failure rate, cost, average cost per
  trace, tokens) with the change relative to the other, like `shadow collections compare`.
- Per-tool and per-model usage take `collection=<name>` (`shadow tools --collection`,
  `shadow models --collection`) to cover only the traces of that collection, so two
  experiments' tool and model usage can be compared.
- The trace page shows which collections the trace is in, as chips under the title that link
  to the explorer filtered to the collection.
- SDK: `collections` on the `Shadow` client (or `SHADOW_COLLECTIONS=exp-42`) puts every trace
  it starts in those collections, ahead of the trace's own, so an experiment or batch run is
  grouped without changing every `startTrace` call.
- `shadow collections show <name>` prints a collection's totals and the traces it holds, and
  `shadow collections compare <a> <b>` puts two collections' totals side by side with the
  change, so an experiment can be judged against its baseline from the terminal.
- Trace listings sort by `toolCalls` and `toolErrors` as well (`sort=` on the API, `shadow
  traces list --sort toolErrors`, the explorer's Tools column, saved views), so the runs that
  leaned on tools the most, or failed in them the most, come first.
- The Agents page lists an agent's tools under its trend: calls, errors, calls blocked by a
  guard policy and p95 latency over all of its runs, so a flaky integration is visible next to
  the agent it belongs to.
- `SHADOW_WEBHOOK_TAGS` restricts finished-trace webhook notifications to traces carrying at
  least one of the listed tags, so with the SDK's `SHADOW_TAGS` a channel hears about one
  deployment only; `/health` and the Settings page show the restriction.
- Collections carry totals over their traces (`stats`: completed, failed and running counts,
  estimated cost and tokens) in every collection response; `shadow collections list` shows
  the failed count and the cost, and the Collections page shows them under each name, so two
  experiments or incidents can be compared without opening them.
- SDK: `tags` (or `SHADOW_TAGS=prod,eu`) and `metadata` on the `Shadow` client go on every
  trace it starts, ahead of and under the trace's own, so a deployment's tag reaches alert
  rules and views without changing every `startTrace` call.
- `shadow projects list` and `shadow projects create <slug> [--name] [--description]` manage
  projects from the terminal, so a project can be named and described before its first trace.
- `shadow overview [--days] [--to] [--project]` prints what the Overview page shows: the
  period's totals next to the previous period's with the change, and the busiest agents.
- Failed-tool filter: `GET /api/v1/traces?toolError=<name>` returns the traces in which that
  tool raised an error on any branch; `shadow traces list --tool-error`, a Failed tool field in
  the explorer and saved views carry it, and the Overview's tool error counts link to it.
- Alert rules can be scoped to a tool (`tool` on the rule, `shadow alerts add --tool
  refund_order`, a Tool field in the web dialog): only traces that called the tool count, and
  the `tool_errors` metric then counts that tool's errors alone, so one rule can watch a
  single flaky integration. Notifications carry the tool in the rule's scope.
- Retention spares collected traces: `POST /api/v1/traces/prune` takes `keepCollected`
  (`shadow traces prune --keep-collected`) to leave traces that are in any collection alone,
  and the retention sweep does so by default (`SHADOW_RETENTION_KEEP_COLLECTED=false` restores
  the old behaviour), so an incident's or experiment's traces outlive the retention window.
  `/health` and the Settings page report it.
- `shadow alerts pause <rule>` and `shadow alerts resume <rule>` switch a rule off and on
  from the terminal (by name or id), the same toggle the web dialog has; a paused rule stops
  being evaluated and resumes from `ok`.
- Per-tool usage: `GET /api/v1/stats/tools` groups finished tool calls by tool with calls,
  traces, errors (and how many a guard policy blocked), error rate, mean and p95 latency and
  estimated cost, busiest first; `shadow tools` prints it and the Overview page lists the tools
  of its window, each linking to the explorer filtered by that tool.
- API keys that expire within seven days are called out: `shadow keys list` shows "expires in
  Nd" and lists them after the table with the rotate command, and the Settings page shows a
  warning badge on their rows.
- SDK: `startTrace({ collections })` and `trace.collect(name)` put a trace in named collections
  as it is recorded, creating them when missing; the HTTP transport, the memory transport and
  the spool (a `collection` record, replayed by `shadow spool send`) all support it.
- Per-model usage: `GET /api/v1/stats/models` groups model requests by provider and model
  with calls, traces, tokens and estimated cost (and how many calls were priced), most
  expensive first; `shadow models` prints it and the Overview page lists the models of its
  window, flagging unpriced ones.
- Webhook test: `POST /api/v1/webhook/test`, `shadow webhook test` and a button on the Settings
  page send a `webhook.test` notification to the configured webhook and report whether the
  receiver accepted it, so a new URL, secret or chat format is checked before the first alert.
- Bulk trace export: `POST /api/v1/traces/export` returns up to 500 traces as newline-delimited
  `shadow.trace` bundles (unknown ids reported in a header), `shadow traces export` takes
  several ids and writes one file per trace or a `.ndjson` stream, and the explorer's bulk bar
  has an Export button for the ticked traces.
- Alert rule preview: `POST /api/v1/alerts/preview` measures a rule body against the recorded
  traces without storing it (value, baseline, trace count, limit and whether it would fire), so
  thresholds can be tuned first; `shadow alerts add --dry-run` and a Preview button in the web
  dialog use it.
- SDK: `actor` (or `SHADOW_ACTOR`) names the client in the API's audit log and on the notes and
  artifacts it attaches, and `flushOnExit: true` (or `SHADOW_FLUSH_ON_EXIT`) flushes every
  active trace when the process is about to exit, so short-lived scripts need no explicit
  `shutdown()`.
- `SHADOW_WEBHOOK_PROJECTS` restricts finished-trace webhook notifications to the listed
  project slugs, so a channel hears about production and not about CI runs; alerts, failed
  replays and jobs are not filtered. `/health` and the Settings page show the restriction.
- `afterSequence` on the event listings returns only events with a greater sequence, so pollers
  read what is new without decoding cursors; `shadow traces tail` uses it.
- The trace page shows the trace's metadata as chips under the title; each links to the
  explorer filtered to the same entry, so every run for the same customer, ticket or batch is
  one click away.
- Alert history: every rule that starts firing or resolves is written to the audit log as
  `alert.fired` or `alert.resolved` by `system:alerts`, with the metric, threshold, scope,
  value, baseline and trace count, so the Audit page and `shadow audit --actor system:alerts`
  show what fired when next to who changed the rules.
- Traces CSV export: `GET /api/v1/traces?format=csv` returns every trace matching the listing
  filters as one document for spreadsheets (status, outcome, timings, call and token counts,
  cost, tags and metadata; up to 10,000 rows), `shadow traces list --csv [--out <file>]` saves
  it and the explorer has a Download CSV link that keeps the current filters.
- Alert rules can be scoped to a tag (`tag` on the rule, `shadow alerts add --tag prod`, a Tag
  field in the web dialog): only traces carrying the tag count, so one rule can watch
  production and another staging. Notifications carry the tag in the rule's scope.
- Collection export: `GET /api/v1/collections/:collection/export` returns every trace of a
  collection as newline-delimited `shadow.trace` bundles; `shadow collections export` saves
  them as one `.json` per trace or as a `.ndjson` file, `shadow traces import` loads `.ndjson`
  files, and the Collections page has an Export link.
- Artifacts record who attached them (`createdBy`: the `x-shadow-actor` header or the API
  key's name) and can be deleted: `DELETE /api/v1/traces/:id/artifacts/:artifactId`
  (audited as `artifact.deleted`), `shadow artifacts remove`, and a Delete button on notes in
  the event inspector, which now also shows the note's author.
- The Settings page shows the model price table the API applies at ingestion (catalog
  version, every provider and model with input, output and cached-input prices), searchable
  by provider and model.
- Metadata filter: `GET /api/v1/traces?meta=key=value` matches a top-level metadata entry
  exactly (`attempt=3` matches the number 3 as well as the string), and `meta=key` matches its
  presence; `shadow traces list --meta`, a Metadata field in the explorer and saved views carry
  it. A GIN index on trace metadata backs the lookup.
- Object storage export: with `SHADOW_EXPORT_S3_BUCKET`, `SHADOW_EXPORT_S3_ACCESS_KEY_ID` and
  `SHADOW_EXPORT_S3_SECRET_ACCESS_KEY` set (plus optional endpoint, region, prefix and session
  token), every finished trace is uploaded as its bundle to
  `<bucket>/<prefix>/<project>/<traceId>.json` on AWS S3 or any S3-compatible service,
  signed with Signature Version 4 and without an AWS SDK. Uploads retry on server errors,
  `shadow_s3_exports_total` counts results and `/health` reports `features.s3Export`.
- `shadow traces tail <traceId>` follows a running trace: it prints the events recorded so far
  (or only new ones with `--new`), polls for more with a cursor after the last sequence seen
  (`--interval`, default 2 s), and stops when the trace is no longer running; `--json` prints
  one JSON line per event.
- OpenAI list prices are built into the pricing catalog (`gpt-5`, `gpt-5-mini`, `gpt-5-nano`,
  `gpt-4.1` and its mini and nano variants, `gpt-4o`, `gpt-4o-mini`, `o3`, `o3-mini`, `o4-mini`,
  with cached-input rates), so traces recorded with `traceOpenAI` or imported from Chat
  Completions histories are priced at ingestion. Lookups also strip dated snapshot suffixes
  such as `gpt-4o-2024-08-06` and gateway prefixes such as `openai/gpt-4o`. The catalog version
  is now `builtin-2026-10-22`.
- Share links from the web app: a Share button on the trace page opens a dialog that creates a
  read-only link with a lifetime and a note, shows the viewer and bundle URLs once with copy
  buttons, lists the trace's links with their state and opens, and revokes them.
- OTLP buffering: `SHADOW_OTLP_BUFFER_SECONDS` holds the spans of an OpenTelemetry trace whose
  root span has not ended yet and stores the trace in one ordered pass when the batch that ends
  the root arrives, instead of a first batch plus late appends. Held traces are stored as they
  are when the window passes, the buffer is full or the API shuts down; the import response
  reports `buffered` spans, `/health` shows the window and
  `shadow_otlp_buffer_flushes_total` counts stored traces by reason.
- Alert rules take `keepFiringMinutes` (`shadow alerts add --keep-firing 30m`, a "Keep firing"
  field in the web dialog): once fired, the rule stays firing for at least that long even if the
  value drops back, so a metric hovering around its limit raises one alert and one resolution
  instead of a burst. Evaluations report `held` while only the hold keeps a rule firing.
- The trace page's header has an "Events CSV" link that downloads the selected branch's events
  through the events CSV export.
- `runOpenAIResponsesLoop` runs the Responses API function-calling loop on a client wrapped
  with `traceOpenAI`: output items are appended to the item list, every `function_call` runs
  through `trace.tool` with an optional policy guard, and answers go back as
  `function_call_output` items until the model stops, the response is not completed or
  `maxTurns` is reached.
- Events CSV export: `GET /api/v1/traces/:id/events?format=csv` returns a branch's events as
  one document for spreadsheets (payloads as JSON, up to 100,000 rows, filters as for the
  listing); `shadow inspect <traceId> --csv [--out <file>]` saves it.
- Batch jobs notify: a background batch job that completes, fails or is cancelled posts a
  `job.finished` webhook notification (JSON or chat format) with the agent, fork point,
  progress counts, error and timings, regardless of `SHADOW_WEBHOOK_EVENTS`.
- Audit log export: `GET /api/v1/audit?format=csv` returns every matching entry as CSV
  (newest first, up to 10,000, `details` as JSON), `shadow audit --csv [--out <file>]` saves
  it and the Audit page has a Download CSV link that keeps the current filters.
- Bulk actions in the explorer: any number of traces can be ticked; the selection bar adds a
  tag to all of them or deletes them after a confirmation (each trace its own request, with
  failures counted), next to the existing compare (exactly two) and add-to-collection actions.
- Per-project retention: `SHADOW_RETENTION_PROJECT_DAYS=support=90,ci=7` gives listed projects
  their own windows, swept on the same schedule even without a global `SHADOW_RETENTION_DAYS`
  and left alone by the global pass; each pass is audited with its project and `/health` lists
  the windows.
- Offline recording: the SDK's `SpoolTransport` writes traces, events, artifacts and updates as
  ordered newline-delimited JSON records (`SpoolTransport.toFile(path)` appends to a file,
  `parseSpool` reads one back), and `shadow spool send <file...>` replays the records against
  the API in order, skipping traces that already exist and reporting malformed lines and
  failures per line.
- `SHADOW_SPOOL=<path>` (or the `spool` option) makes `new Shadow()` record to that spool file
  when no transport is given, so a deployment switches to offline recording without a code
  change.
- OpenAI conversation import: `POST /api/v1/import/openai` and `shadow import openai <file>`
  store a Chat Completions `messages` history (with `tool_calls` and `tool` messages, optional
  `tools`, `model` and per-turn `responses`) as a trace with model and tool spans, the
  conversation as state and an outcome from the last finish reason; example in
  `examples/openai-chat`.
- `runOpenAIToolLoop` runs the Chat Completions function-calling loop on a client wrapped with
  `traceOpenAI`: every tool the model asks for runs through `trace.tool` (a tool span with an
  optional policy guard), answers go back as `tool` messages, and failures, unknown tools and
  blocked calls become JSON error results the model can react to.
- Collections page (`/collections`): lists collections with their trace counts, creates them
  with a description, shows a collection's traces with links and per-trace removal, renames
  and re-describes it, opens it in the explorer and deletes it after a confirmation.
- OpenAI recording in the SDK: `traceOpenAI(trace, client)` wraps an OpenAI client so
  `chat.completions.create` and `responses.create` become model spans (messages or input items,
  parameters, tool calls with parsed arguments, finish reason, token usage with cached prompt
  tokens), streamed calls included (recorded from the folded chunks or the terminal response
  event once consumed), with the system message, instructions and tool names as context and
  reasoning summaries as notes. No dependency on the `openai` package.
- The trace page links to its Markdown report and the comparison view's copy button now copies
  the same report the API and CLI render, replacing the web app's own summary.
- Markdown reports: `GET /api/v1/traces/:id/export?format=markdown` and
  `GET /api/v1/comparisons/:id?format=markdown` render a trace (summary, branches with their
  overrides, execution tree, replays, comparisons) or a comparison (overrides, outcome and metric
  deltas, first divergence, tool call and state differences) as text to paste into an issue or
  a thread; `shadow traces export --markdown` and `shadow comparisons show --markdown` print
  the same, from the shared `traceReportMarkdown` / `comparisonReportMarkdown` in `@shadow/core`.
- API key rotation: `POST /api/v1/keys/:nameOrId/rotate` (`shadow keys rotate`, a Rotate button
  on the Settings page) issues a new secret under the same name, scope, project pin and expiry
  and retires the current key immediately (revoked and renamed `<name>:rotated:<stamp>`);
  audited as `key.rotated`.
- The what-if dialog on the Agents page takes a per-replay budget (max events, max cost) that is
  applied to every replay in the batch.
- Replay budgets: `POST /api/v1/branches/:id/replay` takes `budget: { maxEvents?, maxCostUsd?,
  maxDurationMs? }` (`shadow replay --max-events --max-cost --max-duration`); the engine checks
  it after every emitted event and fails the replay with `budget_exceeded` once a limit is
  exceeded, keeping the events produced so far.
- Matrix and batch runs take the same `budget` (`shadow matrix` and `shadow batch` take the
  same `--max-*` flags); a variant over budget carries a failed replay, and a batch trace whose
  replay failed for any reason is now reported as a `failed` result with the reason instead of
  being compared as if it had run.
- Event ingestion refuses a batch containing an event whose `schemaVersion` has another major
  than the server (`400 unsupported_schema_version`, nothing stored), as the schema versioning
  policy promised; newer minors are accepted.
- Alert rules can be managed from the web app: an "Alert rules" dialog on the Agents page lists
  rules with their condition, scope, state and last value, adds rules (metric, agent, threshold
  or baseline multiplier, window, minimum traces), pauses or resumes them and deletes them.
- Rate limiting budgets requests per API key when one authenticates the request, and per client
  IP otherwise, so clients behind one proxy address no longer share a budget.
- `shadow traces import <dir>` imports every `shadow.trace` bundle under a directory (such as
  `SHADOW_EXPORT_DIR`), reports what was imported, already present, skipped or failed, and
  exits non-zero only when a bundle failed; `--json` prints the summary.
- Expiring API keys: `POST /api/v1/keys` takes `expiresInDays` (1 to 365; `shadow keys create
  --expires <days>`, an "Expires after" field on the Settings page). An expired key is refused
  like a revoked one and shows as expired in the listing (migration `0011_api_key_expiry`).
- Failed replays notify: a replay that ends with status `failed` posts a `replay.failed`
  webhook notification (JSON or chat format) with the replay, trace and branch, regardless of
  `SHADOW_WEBHOOK_EVENTS`.
- The Settings page shows the deployment's features as `/health` reports them (authentication,
  retention, sampling, OTLP ingestion and export, webhook, file export), and `shadow status`
  includes the webhook and file export in its features line.
- Chat notifications: `SHADOW_WEBHOOK_FORMAT=slack` makes the webhook post a Slack-compatible
  message (`text` plus Block Kit `blocks`) for finished traces and alerts instead of the JSON
  notification, with links to the trace and the Agents page when `SHADOW_WEB_URL` is set.
  `/health` reports the format.
- File export: `SHADOW_EXPORT_DIR` writes every finished trace as a self-contained bundle to
  `<dir>/<project>/<traceId>.json` (written to a temporary name and renamed into place), off
  the ingestion path, counted by `shadow_file_exports_total{result}` and reported under
  `features.fileExport` on `/health`.
- MCP server-initiated requests and notifications: `traceMcpClient` now wraps the handlers a
  host registers with `setRequestHandler` and `setNotificationHandler`, recording
  `sampling/createMessage` as a model span (`provider: "mcp"`, `metadata.mcp.initiatedBy =
  "server"`), `elicitation/create` as an approval resolved from the user's answer (kept at
  `state./elicitations/<id>`), `roots/list` as context `mcp.roots`, progress and log
  notifications as notes (log severity follows the MCP level) and `list_changed` notifications
  as `mcp.catalog_changed`. `Trace.note` takes an optional severity.
- Project-pinned read keys: `POST /api/v1/keys` (and `shadow keys create --scope read --project`)
  pins a `read` key to a project, which then sees that project only: trace, facet and statistics
  listings take the pin as their filter, traces, branches and comparisons of other projects and
  endpoints that are not scoped to a project (`/audit`, `/keys`, `/views`, `/collections`,
  `/alerts/rules`, `/batch/jobs`) answer `403`. `GET /traces/facets` accepts `project`. The
  Settings page offers the pin for read keys; admin keys cannot be pinned.
- Audit log page (`/audit`): every recorded change newest first with action and actor filters,
  a details panel, trace links and paging; requests made with an API key are marked.
- MCP recording in the SDK: `traceMcpClient(trace, client, { server })` wraps a Model Context
  Protocol client so `callTool` is a tool span (server error results as `tool.error`, optional
  policy guard), `readResource` a span named after the resource with capped contents, and
  `connect`, `listTools`, `listResources`, `listPrompts` and `getPrompt` notes, with the tool
  catalogue kept as context. No dependency on the MCP SDK.
- Settings page (`/settings`) for API keys: list, create with scope and project pin (the secret
  is shown once with a copy button) and revoke.
- Project-pinned ingest keys: `POST /api/v1/keys` (and `shadow keys create --project`) accepts a
  project slug for an `ingest` key, which then records only into that project across trace
  creation, events, updates, artifacts, bundle and conversation imports and the OTLP endpoint
  (migration `0010_api_key_projects`). The conversation importer's `project` now defaults in the
  service rather than the schema.
- `SHADOW_AUDIT_RETENTION_DAYS` ages audit entries out on the retention sweep, independently of
  trace retention.
- API keys: with `SHADOW_API_TOKEN` set, `POST /api/v1/keys` issues `shk_…` keys with `ingest`,
  `read` or `admin` scope that work as bearer tokens, so an SDK deployment can record traces
  without the admin token. Only hashes are stored, keys can be listed and revoked, scope
  violations are `403`, requests made with a key are audited as `key:<name>`, and `shadow keys
  create|list|revoke` manage them (new `api_keys` table, migration `0009_api_keys`).
- Overview page (`/overview`): totals for the last 7, 14 or 30 days with deltas against the
  period before (traces, failure rate, policy violations, tool errors, estimated cost, p95
  duration), traces and failures per day as charts, the busiest agents, recent failures and
  firing alerts, optionally per project. Backed by `GET /api/v1/stats/overview`. The column
  chart is now a shared component used by the Agents page's trends too.
- Server-side sampling: `SHADOW_INGEST_SAMPLE_RATE` keeps only a fraction of new traces,
  decided from the trace id with the same hash the SDK uses, so client and server sampling at
  the same rate agree. Sampled-out traces are acknowledged with `202 { sampled: false }` on
  creation and on their later events, updates and artifacts, never stored, and counted in
  `shadow_traces_sampled_out_total`; `x-shadow-sample: keep` forces a trace through; imports are
  never sampled. `/health` and `shadow status` report the rate.
- Baseline alert rules: `mode: "baseline"` (CLI `--baseline`) makes a rule's threshold a
  multiple of the metric's own recent baseline, measured over the `baselineWindows` windows
  before the current one (sums averaged per window, rates and percentiles over the whole
  period), so a rule can say "cost is three times its usual" without a hand-picked number. Rules
  with no history or a zero baseline stay ok. Migration `0008_alert_baselines`; the webhook
  payload and the Agents banner show the baseline.
- Anthropic recording in the SDK: `traceAnthropic(trace, client)` wraps an Anthropic client so
  `messages.create` and `messages.stream` (also under `client.beta`) are recorded as model spans
  with content blocks, stop reasons, token usage, thinking notes and system/tool context, and
  `runAnthropicToolLoop` runs the tool-use loop with every tool execution recorded as a tool
  span with an optional policy guard. No dependency on `@anthropic-ai/sdk`; the wrapper keeps the
  client's own types.
- Real model prices: the API now estimates costs at ingestion for model responses that arrive
  with token usage but no cost (SDK, OTLP, imported conversations), using a built-in catalog
  with Anthropic's list prices as of 2026-09-25 (cache reads priced separately). Lookups tolerate
  platform prefixes and dated snapshot ids; `SHADOW_PRICING_FILE` adds or overrides entries;
  `GET /api/v1/pricing` and `shadow pricing` show the table. Caller-supplied costs are never
  replaced and unknown models stay unpriced.
- Anthropic Messages import: `POST /api/v1/import/anthropic` and `shadow import anthropic
  <file>` turn a stored Messages API conversation (the `messages` array, plus optional `system`,
  `tools` and per-turn `responses` metadata) into a trace: one model span per assistant turn,
  tool spans paired through `tool_use` / `tool_result` ids, server tools, thinking notes, token
  usage with cache reads, the system prompt and tool list as context, and the conversation as
  state at `/messages`. `examples/anthropic-messages` has a sample conversation.
- Trace collections: named groups of traces (incidents, experiments, review queues) stored in
  new `collections` and `collection_traces` tables (migration `0007_collections`). Collections are
  managed at `/api/v1/collections`, `GET /api/v1/traces?collection=<name>` filters by one (also
  inside saved views), the explorer gains a Collection filter and an "Add to collection" control
  for ticked traces, and the CLI gains `shadow collections list|create|add|remove|delete` and
  `shadow traces list --collection`.
- Alert rules: thresholds on failure rate, policy violations, tool errors, estimated cost or p95
  duration over a look-back window, optionally scoped to an agent or project and guarded by a
  minimum trace count (new `alert_rules` table, migration `0006_alert_rules`). The API evaluates
  them every `SHADOW_ALERT_INTERVAL_MINUTES` and on `POST /api/v1/alerts/evaluate`, and sends
  `alert.firing` / `alert.resolved` to the webhook only when a rule changes state. Rules are
  managed at `/api/v1/alerts/rules` and with `shadow alerts list|add|remove|check` (`check` exits
  1 while anything is firing), and the Agents page shows firing rules in a banner.
- Agent trends: `GET /api/v1/stats/agents/:agentSlug/timeseries` buckets one agent's traces by
  UTC day or hour with every bucket present (volume, completions, failures, policy violations,
  mean and p95 duration, estimated cost, tokens). The Agents page gains a "Trend" button that
  charts any of those metrics as a column chart with per-bar tooltips, a labelled maximum and a
  table view, in light and dark themes (new `--chart-1` colour token). `shadow trend <agent>`
  prints a sparkline and the busy buckets.
- Read-only share links: `POST /api/v1/traces/:traceId/shares` creates an expiring link (1 hour
  to 30 days) whose `GET /api/v1/shared/:token` serves the trace bundle without the API token;
  links are listed and revoked per trace, only token hashes are stored (new `trace_shares`
  table, migration `0005_trace_shares`), and unknown, expired and revoked links answer the same
  `404`. `shadow traces share|shares|unshare` manage them and `shadow traces import` accepts a
  share URL. The web app shows a shared trace read-only at `/shared/<token>` (header, branch
  picker with inherited events, event tree and payloads), and `shadow traces share` prints that
  viewer link.
- Audit log: every state-changing request (trace updates, deletions, imports and prunes, forks,
  matrices, replays, branch changes, comparisons, artifacts, batches and shared views) is
  recorded in a new `audit_log` table (migration `0004_audit_log`) with the actor from the
  `x-shadow-actor` header, the request id and redacted details; retention sweeps appear as
  `system:retention`. `GET /api/v1/audit` pages it newest first with trace, action and actor
  filters, and `shadow audit` prints it. The CLI reports `--actor` / `SHADOW_ACTOR` / the OS
  user, the web app `NEXT_PUBLIC_SHADOW_ACTOR` or `web`, and the SDK `sdk`.
- Activity tab on the trace page: the audit entries for the trace (forks, replays, renames,
  comparisons, notes, tag changes), newest first, with the actor and a relative time.
- Background batch counterfactuals: `"background": true` on `POST /api/v1/batch/counterfactuals`
  queues the batch as a job (up to 500 traces instead of 50) and answers `202`; jobs are stored in
  a new `batch_jobs` table (migration `0003_batch_jobs`), run one at a time in the API process
  with per-trace progress, can be cancelled (`POST /api/v1/batch/jobs/:jobId/cancel`), are listed
  at `GET /api/v1/batch/jobs` and are marked failed if an API restart interrupted them.
  `shadow batch --background|--wait` and `shadow jobs list|show|cancel` use them, and the
  Agents page's "What if…" dialog has a "Run in the background" option with a progress bar and a
  cancel button.
- OTLP forwarding: with `SHADOW_OTLP_EXPORT_URL` set (plus optional
  `SHADOW_OTLP_EXPORT_HEADERS` and `SHADOW_OTLP_EXPORT_ENCODING`), every trace whose root
  branch finishes is exported as OTLP and pushed to that collector off the ingestion path, with
  retries, a `shadow_otlp_exports_total` counter and a `features.otlp.export` health flag that
  `shadow status` prints.
- OTLP export: `GET /api/v1/traces/:traceId/export?format=otlp` returns a trace as an
  OpenTelemetry `ExportTraceServiceRequest` (JSON, or protobuf via `encoding=protobuf` /
  `Accept: application/x-protobuf`), one OTel trace per branch with GenAI attributes, reserved
  `shadow.*` span events and fork links; `shadow otlp export <traceId>` saves it or pushes it
  to any OTLP/HTTP collector with `--collector <url>`. Exported traces round-trip through the
  importer, which now keeps step names from `shadow.event.name`.
- OpenTelemetry ingestion: `POST /api/v1/otlp/v1/traces` accepts OTLP/HTTP JSON exports and
  maps GenAI semantic-convention spans (chat, execute_tool, invoke_agent), HTTP/DB client spans
  and generic spans to Shadow events, with token usage, status, ordering, parent links, reserved
  `shadow.context.set`, `shadow.state.set` / `shadow.state.patch` / `shadow.state.snapshot` and
  `shadow.policy.evaluated` span events, de-duplication of re-sent spans
  and late-span appends. `SHADOW_OTLP_DEFAULT_PROJECT` names the fallback project.
- Event filtering: `name`, `severity` and `q` (substring of name or type) query parameters on
  the event list endpoints, a filter box above the execution tree, and `--grep`, `--type` and
  `--severity` options on `shadow traces inspect`.
- `PATCH /api/v1/traces/:traceId` and `shadow traces update`: rename a trace, add, remove or
  replace its tags and merge metadata after it has been recorded; the new values are searchable
  immediately.
- The web app detects agents without a registered program (for example OpenTelemetry imports):
  the trace header shows a "not replayable" badge and the fork dialog creates the branch with
  its overrides for inspection instead of failing at replay.
- Tag editor in the trace header: add tags with Enter or a comma-separated list and remove
  them with one click; the explorer's tag filter picks them up immediately.
- SDK: `trace.tag()`, `trace.untag()` and `trace.setMetadata()` label a running trace; the
  changes are coalesced and sent after the buffered events. Transports may implement
  `updateTrace`.
- `SHADOW_RETENTION_DAYS`: automatic retention. The API sweeps traces older than the window at
  startup and every `SHADOW_RETENTION_INTERVAL_MINUTES` (default 60) in bounded batches.
- `POST /api/v1/traces/prune` and `shadow traces prune --before <cutoff>`: delete traces that
  started before a cutoff (optionally by project, agent, status or tag) in bounded batches,
  with a dry-run preview. The CLI refuses to delete without `--yes`, and `--archive <dir>`
  exports every trace as a bundle before removing it.
- `shadow events show <traceId> <eventId>` prints one event with its input, output, metadata,
  token usage and cost, plus the state and context diff it caused on a branch lineage.
- `shadow traces delete <traceId...> --yes` deletes traces from the CLI, reporting per-trace
  failures.
- `shadow artifacts list <traceId>` and `shadow artifacts get <traceId> <artifactId>` CLI
  commands to browse attached documents and save their content to a file.
- `SHADOW_REPLAY_MODULES`: load replayable `AgentDefinition`s from operator-provided modules at
  API startup, so agents recorded through the SDK can be forked and replayed without editing
  the API source.
- Optional bearer-token authentication: set `SHADOW_API_TOKEN` and every `/api/*` request must
  carry `Authorization: Bearer <token>`. The SDK (`token` option / `SHADOW_TOKEN`), the CLI
  (`--token` / `SHADOW_TOKEN`) and the web app (`NEXT_PUBLIC_SHADOW_API_TOKEN`) forward it.
- Artifacts: `POST/GET /api/v1/traces/:traceId/artifacts` and `trace.artifact()` in the SDK
  attach documents (email bodies, retrieved pages, reports) to a trace, branch or event; they
  are redacted, exported and imported with the trace. The event inspector lists artifacts
  linked to the selected event, and the demo seeds each sent email as one.
- OTLP protobuf: `POST /api/v1/otlp/v1/traces` now accepts `application/x-protobuf`, the default
  encoding of OpenTelemetry exporters and the Collector, decoded with a vendored
  opentelemetry-proto v1.5.0 descriptor (`scripts/otlp-descriptor.mjs` regenerates it).
- Outgoing webhooks: `SHADOW_WEBHOOK_URL` receives a signed JSON notification when a trace
  finishes with a failure or policy violation (or every trace with
  `SHADOW_WEBHOOK_EVENTS=all`), with retries and without blocking ingestion.
- "What if…" on the Agents page: run a batch counterfactual for a replayable agent from the
  web app (tool to fork before, context key, new value) and open each changed run's comparison.
- Batch counterfactuals: `POST /api/v1/batch/counterfactuals` and `shadow batch --agent <slug>
  --at <eventName> --set key=value` apply one override set to up to 50 recorded traces of an
  agent, fork each at its first matching event, replay, compare and summarise how many
  outcomes change; traces without the event are skipped and per-trace errors are reported.
- Matrix dialog in the web app: from a forkable event, pick a context key and several values,
  replay them all and open any variant's comparison. The dialog can also vary a tool's next
  result or a policy's configuration (pre-filled from the selected event), and `shadow matrix`
  grows `--vary-tool tool=json` and `--vary-policy policy=json` axes.
- Scenario matrices: `POST /api/v1/traces/:traceId/forks/matrix` forks one event with up to
  20 override sets, replays and compares each, and returns the outcomes side by side;
  `shadow matrix <traceId> --at <eventId> --vary key=v1,v2` builds the grid from the CLI.
- Saved views in the trace explorer: name the current filters and sort, re-apply them from a
  dropdown, and delete them; kept per browser, or shared with the team by ticking "Share with
  team", which stores them through `GET/POST /api/v1/views` and `DELETE /api/v1/views/:viewId`
  (new `saved_views` table, migration `0002_shared_saved_views`). `shadow views
  list|save|delete` manage them and `shadow traces list --view <name>` lists through one.
- Keyboard shortcuts overlay (`?` or the header button) listing the trace view's shortcuts, and
  `n` to jump to the note box.
- Notes on events: the event inspector has an "Add a note" box (Ctrl+Enter saves) and renders
  notes as text; `shadow artifacts add <traceId> --kind note --event <id> --content ...` stores
  notes or any document from the CLI (`--file` reads content from disk).
- Retention exemptions: traces tagged `keep` (configurable with `SHADOW_RETENTION_KEEP_TAG`)
  survive retention sweeps, `POST /traces/prune` accepts `excludeTag`, and `shadow traces prune`
  excludes `keep` unless `--exclude-tag ""` is passed.
- `shadow otlp import <file...>`: send OTLP/HTTP JSON exports (single documents or
  newline-delimited collector file exports) to the OpenTelemetry endpoint from the CLI.
- Agents page in the web app (`/agents`): per-agent traces, failures, policy violations, tool
  errors, latency, cost and tokens with range and project filters, linking to the filtered
  explorer.
- `GET /api/v1/stats/agents` and `shadow agents`: per-agent trace volume, completed/failed/
  running counts, policy violations, tool errors, mean and p95 duration, estimated cost and
  tokens over a time range.
- SDK sampling: `sampleRate` / `SHADOW_SAMPLE_RATE`, a custom `sampler`, and
  `startTrace({ sample })` decide which traces are recorded; sampled-out traces discard their
  events and report `trace.recorded === false`.
- `SHADOW_RATE_LIMIT_PER_MINUTE`: optional per-client rate limit on `/api/*` with
  `x-ratelimit-*` headers and a `429 rate_limited` error envelope; health, metrics and docs stay
  exempt.
- SDK: `SHADOW_PROJECT`, `SHADOW_AGENT` and `SHADOW_ENABLED` environment defaults, so
  `new Shadow()` can be configured entirely from the environment and recording switched off
  per deployment.
- `shadow traces list` gains `--from`, `--to` (ISO timestamps or relative ages such as `7d`),
  `--min-cost`, `--min-duration`, `--sort` and `--order`, matching the API's filters.
- `GET /metrics`: Prometheus exposition of HTTP request counts and latencies, traces created,
  events ingested by source, forks, replays by status, comparisons, OTLP requests, pruned traces
  and storage gauges. Protected by the bearer token when one is configured.
- Comparison history: a "Comparisons" tab on the trace detail lists saved comparisons with
  their outcome change and first divergence, and `shadow comparisons list <traceId>` /
  `shadow comparisons show <comparisonId>` do the same from the CLI.
- Cross-trace comparisons: `POST /api/v1/comparisons` (and `shadow compare`) accept branches
  of two different traces, aligning two separately recorded runs step by step. Such comparisons
  carry `targetTraceId`, are listed under both traces and are excluded from exports. In the web
  app, tick two traces in the explorer and choose "Compare traces"; the comparison view links
  each side to its own trace.
- `GET /health` reports the replayable agent slugs and which features are enabled (auth,
  retention, OTLP ingestion); `shadow status` prints them.
- `shadow status` CLI command: API health, database backend and trace/project/agent counts.
- "Copy link" button in the event inspector for permalinks to a selected event and branch.
- Repository metadata (`repository`, `homepage`, `bugs`, `keywords`) in every package manifest and a
  `CODEOWNERS` file.

### Changed

- Redaction keeps token counts: a numeric value under a key ending in `tokens` (`max_tokens`,
  `input_tokens`, `totalTokens`) is no longer replaced with `[REDACTED]`, in the SDK and on the
  server. Strings, arrays and objects under such keys, and everything under `token`, are still
  redacted.
- CI builds both Docker images, smoke-tests the API and web containers, and brings the full
  `docker compose` stack (PostgreSQL, API, web) up on every push.
- `GET /api/v1/comparisons` is now keyset-paginated (`nextCursor` was always `null` before).
- The execution tree renders only the rows near the viewport when a trace has more than 500
  visible events, keeping large traces responsive.

- Branch and trace metrics are maintained incrementally on ingestion, fork creation and replay
  (`mergeMetrics`) instead of re-aggregating the full event timeline on every batch. Metrics now
  carry `firstTimestamp`/`lastTimestamp`; a full recomputation remains available for imports.
- `apps/web/next-env.d.ts` is generated by `next typegen` during typecheck and no longer tracked.

### Fixed

- `shadow matrix` prints why a variant's replay failed and no longer counts that variant among
  the ones that changed the outcome. Its row claimed `yes` under CHANGED, with a divergence
  and a cost difference, for a fork that had stopped part of the way, and the reason was only
  in the `--json` output.
- The scenario matrix dialog says why a variant's replay failed. Such a variant was listed
  with a `failed` badge next to `changed`, as if the override had changed the outcome, and
  the reason (over budget, a history mismatch, a replay that could not be run or timed out)
  was nowhere in the dialog.
- A scenario matrix or batch counterfactual no longer fails as a whole when one of its replays
  cannot be run (the agent's adapters cannot be created, its events cannot be stored) or is
  abandoned after the time limit. The request answered with that error, `500` in the first
  case, although the earlier variants or traces had been forked, replayed and compared, and
  the later ones were never tried; a background batch job failed the same way. The replay is
  now that variant's `failed` replay, or that trace's `failed` result with the reason, and the
  rest still run.
- A replay whose agent program never finishes no longer holds its request and its branch for
  good. The branch read `replaying` until the API was restarted, and could be neither replayed
  again nor compared. A replay now gets `SHADOW_REPLAY_TIMEOUT_SECONDS` of wall time (default
  300, `0` for no limit); after that it is abandoned, it and the branch are marked `failed`,
  and the request answers `504 replay_timeout`.
- Reloading a comparison that was opened by its two branches no longer saves another copy of
  it. The Compare links of the trace header, the Branches tab and the explorer open the
  comparison page by branch, and the page made and saved a new comparison on every load of
  that address, so each reload added one to the trace's Comparisons tab. The page now moves to
  the address of the comparison it saved.
- The CLI README lists every command with its options, in sections. It listed 22 of the 72 and
  one that does not exist (`shadow inspect`, for `shadow traces inspect`), and left out the
  `--actor` option. A test now fails when a command is missing from it or is no longer a
  command.
- The rename and delete dialogs of the Branches tab no longer open with the error of an
  earlier attempt. A refused rename, for example to a name another branch has, used to show
  again in whichever of the two dialogs was opened next, on any branch.
- A scenario matrix with a variant name that a branch of the trace already has answers `409
  conflict` before it runs anything, naming every taken name. It used to fork, replay and
  compare the variants before the clash and then answer with the error, leaving those forks
  behind; running a matrix again with one new value did exactly that.
- Comparing a branch while it is being replayed answers `409 conflict`. The comparison used to
  be computed from the branch as the replay had emptied it, and was stored and listed as if the
  fork had done nothing after its fork point.
- Renaming a branch to the name of another branch of its trace answers `409 conflict`, as
  creating a fork with that name always did. Two branches could end up with one name, which
  the branch graph, comparisons and `shadow branches list` then showed twice with nothing to
  tell them apart. Spaces around a branch name are dropped, so `fork-1 ` is not a second name.
- Deleting a branch deletes the comparisons made with it or with the branches forked from it,
  and the answer says how many (`comparisons`). They used to stay listed under the trace, and
  under the other trace of a cross-trace comparison, as results about branches that no longer
  existed.
- A replay whose branch or trace is deleted while it runs answers `409 conflict` saying so.
  It used to answer `500`, count as a failed replay and post a `replay.failed` notification
  for a branch that no longer existed.
- The tabs of the trace page (Execution, Branches, Comparisons, Activity) wrap to a second
  line when the left panel is too narrow for them. The Activity tab used to be cut off, out of
  reach of the mouse: entirely in a window up to about 1450 pixels wide, and in part up to
  about 1750.
- Replaying a branch again answers `409 conflict` while other branches are forked from its
  replayed events, and names them. The replay used to go ahead and delete the events those
  forks start from, so each was left with a `forkEventId` that no longer existed and with
  events replayed against output that was gone.
- The fork dialog hands over the branch it created when the replay or the comparison that
  follows cannot be done, and the trace page says what went wrong. The dialog used to stay
  open on the error with the new branch out of sight, and running it again forked a second
  time. The reason a replay failed is no longer lost when the dialog closes.
- A replay that could not be run at all posts the `replay.failed` webhook notification, as a
  replay that ran and failed does. It used to be marked `failed` without telling anybody.
- Asking for a replay of a branch that is already being replayed answers `409 conflict` and
  leaves the running replay alone. The two used to overwrite each other's events: one request
  answered `500`, and the branch could read `failed` although the other replay had completed.
- A replay that was running when the API stopped is marked `failed` ("interrupted by an API
  restart") at the next start, and so is its branch. They used to read `running` and
  `replaying` for good, as interrupted batch jobs once did.
- A replay that cannot be run or stored (for example because the agent's adapters cannot be
  created) is marked `failed` with the reason, and so is its branch. They used to stay
  `running` and `replaying` for good.
- A replay whose tool or model returns text with a NUL character or half of a surrogate pair
  completes, with each such character stored as U+FFFD. It used to answer `500` and leave the
  replay marked as running.
- Events whose text has a NUL character or half of a surrogate pair are recorded. A tool that
  returned binary data, or a model answer cut inside an emoji, made the database refuse the
  whole batch with a `500`, and the same happened to trace names, tags, metadata and notes.
  Each such character is now stored as U+FFFD.
- A request body that nests arrays and objects deeper than 256 levels answers
  `400 validation_error`. Beyond roughly a thousand levels the server ran out of stack and
  answered `500`.
- A NUL character (`%00`) in a query or path value answers `400 validation_error` naming the
  value, on every route. It used to reach the database, which refuses it, and came back as a
  `500`.
- Changing two filters of a page one right after the other keeps both. The trace explorer and
  the Overview, Agents, Audit and Shares pages built each change on the address as it still
  read, so the second change could undo the first.
- A malformed `cursor` on `GET /comparisons`, `/audit`, `/traces` and a trace's events answers
  `400 invalid cursor` instead of a `500` from the database, and an `afterSequence` beyond the
  largest sequence answers an empty page.
- `shadow alerts history --rule` asks the API for that rule's entries instead of filtering the
  newest entries of all rules, so a quiet rule's transitions are no longer pushed out of
  `--limit` by a noisy one, and a renamed rule keeps its earlier history.
- CI runs the unit tests of every package. Its unit-test step ran `pnpm test:coverage`, which
  only the schemas, core and API packages define, so the CLI, SDK, testkit and web unit tests
  never ran on a push or pull request.
- Browser clients on an allowed origin can read the `x-shadow-*` response headers,
  `content-disposition` and `x-request-id`. CORS hid them, so a page could not tell that an
  export or a CSV was cut at its limit, which traces were missing, or what to name the file.
- A `read` API key can export several traces at once. `POST /traces/export` only reads, and
  already kept a pinned key inside its project, but read keys were refused every `POST`, so
  `shadow traces export <id> <id>` failed with `403` for exactly the keys meant for reading.
- A saved view can carry the "Failed tool" filter (`toolError`). The filter was listed among
  the ones a view may hold, but `POST /views` refused any query containing it, so a view could
  not be shared while that filter was set. The accepted filters are now derived from that one
  list.
- A `trace.completed` or `trace.failed` event whose declared `outcome` lacks `kind` or `label`
  (for example `{ "status": "ok" }`) is normalised instead of stored as is, so the trace, its
  branches and its export bundle always carry a valid outcome and can be imported again.
- Anthropic import: `inputTokens` now counts the whole prompt (uncached input plus cache reads
  and cache writes), matching Shadow's convention that `cachedInputTokens` is a part of
  `inputTokens`; previously cache reads could exceed the reported input.
- The API no longer uses Fastify's deprecated `disableRequestLogging` option (`FSTDEP023` warning at
  startup); request logging is configured through `LogController`.

## [0.1.0] - 2026-09-03

Initial public release.

### Added

- **Event model** (`@shadow/schemas`): append-only, versioned events (`schemaVersion` `1.0`)
  with 25 known `category.action` event types, typed payload schemas, span fields (`spanId`,
  `parentSpanId`, `parentEventId`), token usage, estimated cost, severity, tags, correlation ids
  and a reserved `metadata.shadow` namespace recording the event origin (`recorded`, `replay`,
  `override`, `import`, `seed`). Unknown top-level fields are preserved.
- **Entities**: project, agent, trace (root branch `main`), branch lineage with inherited event
  prefixes, span, event, state snapshot, fork with typed overrides, replay, comparison, branch
  metrics (cost record) and an artifact table reserved for future use.
- **State model** (`@shadow/core`): JSON state document with RFC 6902 `add`/`replace`/`remove`
  patches, key/value context, automatic snapshots every 25 mutations (configurable), state
  reconstruction at any event boundary from the nearest snapshot, and structural diffs.
- **Forks and overrides**: fork any operation boundary of a branch (responses normalise to their
  request) with `context`, `state`, `tool_result`, `tool_error` and `policy` overrides.
- **Replay engine**: historical replay, deterministic counterfactual replay with a history
  cursor that serves the recorded prefix and aborts on the first mismatch, fork-point state
  verification against reconstruction, override application as events, virtual clock and seeded
  ids for byte-identical results, and the live re-execution architecture (callbacks).
- **Comparison engine**: shared-prefix detection, LCS alignment on `eventType name` signatures
  with a windowed greedy fallback above 4M DP cells, first divergence with reason, added/removed/
  modified events with field diffs, tool-call diffs by occurrence, final context and state diffs,
  metric deltas, outcome and policy decision changes.
- **API** (`apps/api`): Fastify 5 with Zod validation and OpenAPI documentation at `/docs` and
  `/openapi.json`; routes for projects, agents, traces, events (cursor pagination, branch and
  type filters), execution tree, per-event state, branches, forks, replays, comparisons, export
  and import of `shadow.trace` bundles; consistent error envelope; request ids; structured pino
  logs with redaction; configurable body limit.
- **Storage**: PostgreSQL schema managed by Drizzle with migrations in `apps/api/drizzle`,
  running identically on embedded PGlite (default, data in `.shadow/data`) and PostgreSQL
  (`DATABASE_URL`); `state_snapshots` table for fast reconstruction; indexes on branch/sequence,
  trace/sequence, timestamp, event type, name, parent event and trace tags.
- **SDK** (`@shadow/sdk`): `Shadow` client and `Trace` implementing the `AgentHost` contract
  (`tool`, `model`, `policy`, `requestApproval`, `resolveApproval`, `context`, `state`,
  `snapshot`, `note`, `run`, `end`, `fail`), batching and retrying `HttpTransport`,
  `MemoryTransport`, client-side redaction; transport failures never throw into agent code.
- **CLI** (`@shadow/cli`, binary `shadow`): `traces list`, `traces inspect`, `traces export`,
  `traces import`, `fork`, `replay`, `compare`; `--endpoint` flag and `SHADOW_ENDPOINT`.
- **Testkit** (`@shadow/testkit`): deterministic `ScriptedModelAdapter`, `MockToolAdapter`,
  `RuleBasedPolicyAdapter`, approval adapters, five replayable demo agents, the synthetic load
  agent and the seeded demo data set.
- **Web app** (`apps/web`): trace explorer, trace detail with execution tree, event details with
  JSON viewer, state/context inspector with before/after/diff, branch selector, timeline with
  zoom and jump-to-error/policy-violation, fork editor, branch DAG and comparison view.
- **Cost tracking**: `PricingProvider` interface, bundled fictional `shadow-sim` pricing, cost
  estimates on model and tool events, aggregated branch metrics and comparison deltas.
- **Redaction**: key-pattern redaction in the SDK and the API, value-pattern redaction on the
  server, `SHADOW_REDACT_PATTERNS` for additional keys.
- **Tooling**: pnpm 10 workspace with Turborepo, shared TypeScript/ESLint/Prettier config,
  Vitest unit and integration suites, end-to-end tests, benchmarks, `docker compose` for
  PostgreSQL, demo script.
- **Documentation**: concepts, architecture, API reference, integration proposals, ADRs,
  contribution guide, security policy, code of conduct, roadmap, issue and pull request
  templates.

### Changed

- Nothing; first release.

### Deprecated

- Nothing.

### Removed

- Nothing.

### Fixed

- Nothing; first release.

### Security

- No authentication in this release: Shadow is intended for local, single-user use or trusted
  networks. See `SECURITY.md` for the threat model and hardening guidance.
- Request bodies are bounded (`SHADOW_MAX_BODY_BYTES`, default 10 MiB), ingestion batches are
  limited to 5000 events and import bundles to 500 000 events.
- Replay never executes code contained in traces or bundles; only programs registered in the API
  process can be re-run.

[Unreleased]: ../../compare/v0.1.0...HEAD
[0.1.0]: ../../releases/tag/v0.1.0
