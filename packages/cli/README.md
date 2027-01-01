# @shadow/cli

Command-line client for the [Shadow](../../README.md) API.

Every command is listed below with its options. `shadow <command> --help` explains each of
them, and `--json` prints what the API answered, for scripts.

```bash
shadow --version
shadow --help
```

## Status and statistics

```bash
shadow status [--json]
shadow overview [--days <n>] [--to <cutoff>] [--project <slug>] [--collection <name>] [--json]
shadow agents [--project <slug>] [--collection <name>] [--from <cutoff>] [--to <cutoff>] [--json] [--csv] [--out <file>]
shadow models [--project <slug>] [--agent <slug>] [--collection <name>] [--status <status>] [--outcome <kind>] [--from <cutoff>] [--to <cutoff>] [--json] [--csv] [--out <file>]
shadow tools [--project <slug>] [--agent <slug>] [--collection <name>] [--status <status>] [--outcome <kind>] [--from <cutoff>] [--to <cutoff>] [--json] [--csv] [--out <file>]
shadow trend <agent> [--project <slug>] [--collection <name>] [--bucket <bucket>] [--metric <metric>] [--from <cutoff>] [--to <cutoff>] [--json] [--csv] [--out <file>]
shadow pricing [--provider <name>] [--json]
```

## Traces

```bash
shadow traces list [trace filters] [--sort <field>] [--order <direction>] [--limit <n>] [--csv] [--out <file>] [--view <name>] [--json]
shadow traces inspect <traceId> [--branch <branchId>] [--grep <text>] [--type <eventType>] [--severity <level>] [--json] [--csv] [--out <file>]
shadow traces tail <traceId> [--branch <branchId>] [--interval <ms>] [--new] [--json]
shadow traces update <traceId> [--name <name>] [--tag <tag...>] [--untag <tag...>] [--tags <tag...>] [--meta <key=value...>] [--unset-meta <key...>] [--json]
shadow traces export [traceId...] [trace filters] [--limit <n>] [--out <path>] [--markdown] [--max-events <n>]
shadow traces import <file|dir|share-url> [--regenerate-ids] [--collection <name>] [--json]
shadow traces share <traceId> [--expires <age>] [--note <text>] [--web <url>] [--json]
shadow traces shares <traceId> [--json]
shadow traces unshare <traceId> [shareId] [--all]
shadow traces delete <traceId...> --yes
shadow traces summary [trace filters] [--by <dimension>] [--compare] [--csv] [--out <file>] [--json]
shadow traces tag <tag...> [trace filters] [--remove] [--id <traceId...>] [--limit <n>] [--json]
shadow traces prune --before <cutoff> [--project <slug>] [--agent <slug>] [--status <status>] [--tag <tag>] [--exclude-tag <tag>] [--keep-collected] [--limit <n>] [--dry-run] [--archive <dir>] [--yes] [--json]
```

`[trace filters]` stands for the options that select traces, the same wherever they appear:
`--project <slug>`, `--agent <slug>`, `--status <status>`, `--outcome <kind>`, `--tag <tag>`,
`--tool <name>`, `--tool-error <name>`, `-q <text>`, `--from <cutoff>`, `--to <cutoff>`,
`--min-cost <amount>`, `--min-duration <ms>`, `--collection <name>`, `--meta <key=value>`.
`shadow traces tag` takes `--tagged <tag>` in place of `--tag <tag>`, which there names the tag
to add or remove. A cutoff is an ISO timestamp or a relative age such as `30d`, `12h` or `2w`.

## Events, notes and artifacts

```bash
shadow events show <traceId> <eventId> [--branch <branchId>] [--json]
shadow artifacts list <traceId> [--branch <branchId>] [--event <eventId>] [--limit <n>] [--json]
shadow artifacts remove <traceId> <artifactId>
shadow artifacts add <traceId> --kind <kind> [--name <name>] [--event <eventId>] [--branch <branchId>] [--content <text>] [--file <path>] [--content-type <type>] [--json]
shadow artifacts get <traceId> <artifactId> [--out <file>] [--json]
```

## Forks, replays and comparisons

```bash
shadow fork <traceId> --at <eventId> [--branch <branchId>] [--name <name>] [--set <key=value...>] [--unset <key...>] [--state <path=value...>] [--tool-result <tool=json...>] [--tool-error <tool=message...>] [--policy <policy=json...>] [--replay] [--json]
shadow matrix <traceId> --at <eventId> [--vary <key=v1,v2,...>] [--vary-tool <tool=json>] [--vary-policy <policy=json>] [--branch <branchId>] [--max-events <n>] [--max-cost <usd>] [--max-duration <ms>] [--json]
shadow batch --agent <slug> --at <[eventType:]name> [--project <slug>] [--set <key=value...>] [--tool-result <tool=json...>] [--policy <policy=json...>] [--name <branchName>] [--status <status>] [--outcome <kind>] [--tag <tag>] [--from <cutoff>] [--to <cutoff>] [--limit <n>] [--max-events <n>] [--max-cost <usd>] [--max-duration <ms>] [--background] [--wait] [--interval <ms>] [--json]
shadow jobs list [--status <status>] [--limit <n>] [--json]
shadow jobs show <jobId> [--json]
shadow jobs cancel <jobId>
shadow branches list <traceId> [--json]
shadow branches rename <branchId> <name> [--json]
shadow branches delete <branchId...> --yes
shadow replay <branchId> [--max-events <n>] [--max-cost <usd>] [--max-duration <ms>] [--json]
shadow replays <traceId> [--branch <branchId>] [--failed] [--json]
shadow compare <baseBranchId> <targetBranchId> [--json]
shadow comparisons list [traceId] [--branch <branchId>] [--outcome changed|same] [--outdated|--current] [--limit <n>] [--json] [--csv] [--out <file>]
shadow comparisons show <comparisonId> [--json] [--markdown]
shadow comparisons delete [comparisonId...] [--outdated] [--trace <traceId>] --yes
```

## Collections, saved views and share links

```bash
shadow collections list [--trace <traceId>] [--json]
shadow collections show <nameOrId> [--limit <n>] [--json]
shadow collections compare <nameOrId> <otherNameOrId> [--json]
shadow collections create <name> [traceId...] [--description <text>] [--json]
shadow collections add <collection> [traceId...] [trace filters] [--limit <n>] [--json]
shadow collections export <collection> [--out <path>]
shadow collections remove <collection> <traceId...>
shadow collections delete <collection>
shadow views list [--json]
shadow views save <name> [query] [--description <text>] [--json]
shadow views delete <nameOrId>
shadow shares [--state <state>] [--opened|--unopened] [--limit <n>] [--json]
```

## Importing and exporting

```bash
shadow import anthropic <file> [--project <slug>] [--agent <slug>] [--name <name>] [--model <id>] [--tag <tag>] [--json]
shadow import openai <file> [--project <slug>] [--agent <slug>] [--name <name>] [--model <id>] [--tag <tag>] [--json]
shadow spool send <file...> [--json]
shadow otlp import <file...> [--json]
shadow otlp export <traceId> [--out <file>] [--protobuf] [--collector <url>] [--header <name:value...>]
```

## Alerts and the webhook

```bash
shadow alerts list [--json]
shadow alerts add <name> --metric <metric> --threshold <n> [--baseline] [--baseline-windows <n>] [--agent <slug>] [--project <slug>] [--tag <tag>] [--tool <name>] [--window <age>] [--min-traces <n>] [--keep-firing <age>] [--dry-run] [--json]
shadow alerts remove <nameOrId>
shadow alerts pause <nameOrId> [--json]
shadow alerts resume <nameOrId> [--json]
shadow alerts history [--rule <nameOrId>] [--from <cutoff>] [--to <cutoff>] [--limit <n>] [--json]
shadow alerts check [--json]
shadow webhook test [--json]
```

## Projects, API keys and the audit log

```bash
shadow projects list [--json]
shadow projects create <slug> [--name <name>] [--description <text>] [--json]
shadow keys list [--state <state>] [--scope <scope>] [--project <slug>] [--unused <age>] [--expiring <age>] [--json]
shadow keys create <name> [--scope <scope>] [--project <slug>] [--expires <days>] [--json]
shadow keys rotate <nameOrId> [--json]
shadow keys revoke <nameOrId>
shadow audit [--trace <traceId>] [--action <action>] [--by <actor>] [--target-type <type>] [--target <id>] [--from <cutoff>] [--to <cutoff>] [--limit <n>] [--json] [--csv] [--out <file>] [--summary]
```

## Global options and exit codes

`--endpoint <url>` (default `SHADOW_ENDPOINT` or `http://localhost:4000`), `--token <token>`
(default `SHADOW_TOKEN`) for APIs started with `SHADOW_API_TOKEN` or for an API key, and
`--actor <name>` (default `SHADOW_ACTOR` or your OS user), the name the audit log records for
the changes you make.

Exit codes: `0` success, `1` error, `2` usage error, `3` API unreachable, `4` resource not found.

Inside the monorepo: `pnpm --filter @shadow/cli exec tsx src/cli.ts <args>`; after `pnpm build`: `packages/cli/bin/shadow.js`.

License: Apache-2.0
