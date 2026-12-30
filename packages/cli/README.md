# @shadow/cli

Command-line client for the [Shadow](../../README.md) API.

```bash
shadow --version
shadow --help
shadow status [--json]
shadow overview [--days <n>] [--to <cutoff>] [--project <slug>] [--json]
shadow projects list [--json]
shadow projects create <slug> [--name <name>] [--description <text>] [--json]
shadow traces list [--project <slug>] [--agent <slug>] [--status <s>] [--tag <t>] [--tool <name>] [--tool-error <name>] [-q <text>] [--limit <n>] [--json]
shadow traces inspect <traceId> [--branch <branchId>] [--json]
shadow traces export <traceId> [--out <file>] [--markdown [--max-events <n>]]
shadow traces import <file|dir|share-url> [--regenerate-ids] [--collection <name>] [--json]
shadow import anthropic|openai <file> [--project <slug>] [--agent <slug>] [--model <id>] [--tag <tag>]
shadow spool send <file...> [--json]
shadow audit [--trace <id>] [--action <action>] [--by <actor>] [--csv] [--out <file>]
shadow inspect <traceId> [--branch <id>] [--type <eventType>] [--grep <text>] [--csv] [--out <file>]
shadow fork <traceId> --at <eventId> [--set key=value ...] [--unset key ...] [--state /path=value ...]
                      [--tool-result tool=json ...] [--tool-error tool=message ...] [--policy id=json ...]
                      [--name <name>] [--replay] [--json]
shadow branches list <traceId> [--json]
shadow branches rename <branchId> <name> [--json]
shadow branches delete <branchId...> --yes
shadow replay <branchId> [--json]
shadow replays <traceId> [--branch <branchId>] [--failed] [--json]
shadow compare <baseBranchId> <targetBranchId> [--json]
shadow comparisons list [traceId] [--branch <branchId>] [--outcome changed|same] [--outdated|--current] [--json]
shadow comparisons show <comparisonId> [--markdown] [--json]
shadow comparisons delete <comparisonId...> --yes
```

Global options: `--endpoint <url>` (default `SHADOW_ENDPOINT` or `http://localhost:4000`) and `--token <token>` (default `SHADOW_TOKEN`) for APIs started with `SHADOW_API_TOKEN`.

Exit codes: `0` success, `1` error, `2` usage error, `3` API unreachable, `4` resource not found.

Inside the monorepo: `pnpm --filter @shadow/cli exec tsx src/cli.ts <args>`; after `pnpm build`: `packages/cli/bin/shadow.js`.

License: Apache-2.0
