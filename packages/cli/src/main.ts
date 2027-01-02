import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import {
  buildEventTree,
  comparisonReportMarkdown,
  flattenTree,
  traceReportMarkdown,
} from "@shadow/core";
import type {
  AlertRule,
  ApiKey,
  Artifact,
  AuditEntry,
  AuditSummary,
  BatchJob,
  TraceShare,
  Branch,
  Collection,
  DiffEntry,
  Comparison,
  Fork,
  Override,
  Replay,
  SavedView,
  ShadowEvent,
  TraceExport,
  TraceSummary,
  TraceTotalsBreakdown,
} from "@shadow/schemas";
import { Command, CommanderError, InvalidArgumentError } from "commander";
import { ApiClient, CliError, EXIT } from "./client.js";
import {
  duration,
  money,
  parseAssignment,
  parseCutoff,
  percent,
  table,
  truncate,
} from "./format.js";

export const CLI_VERSION = "0.1.0";

export interface RunOptions {
  fetch?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: Record<string, string | undefined>;
}

interface Page<T> {
  items: T[];
  nextCursor: string | null;
  total?: number;
}

/** Run the CLI with the given arguments; returns the process exit code. */
export async function run(argv: string[], options: RunOptions = {}): Promise<number> {
  const out = options.stdout ?? ((text) => process.stdout.write(`${text}\n`));
  const err = options.stderr ?? ((text) => process.stderr.write(`${text}\n`));
  const env = options.env ?? process.env;
  const program = new Command();
  program
    .name("shadow")
    .description("Shadow: time-travel debugging for AI agents.")
    .version(CLI_VERSION, "-v, --version", "print the CLI version")
    .option(
      "--endpoint <url>",
      "Shadow API base URL",
      env.SHADOW_ENDPOINT ?? "http://localhost:4000",
    )
    .option(
      "--token <token>",
      "bearer token for APIs started with SHADOW_API_TOKEN",
      env.SHADOW_TOKEN,
    )
    .option(
      "--actor <name>",
      "name recorded in the audit log for changes you make (default: SHADOW_ACTOR or your OS user)",
      env.SHADOW_ACTOR ?? defaultActor(),
    )
    .exitOverride()
    .configureOutput({ writeOut: (s) => out(s.trimEnd()), writeErr: (s) => err(s.trimEnd()) })
    .showHelpAfterError("(use --help for usage)");

  const client = () => {
    const opts = program.opts<{ endpoint: string; token?: string; actor?: string }>();
    return new ApiClient({
      endpoint: opts.endpoint,
      fetch: options.fetch,
      token: opts.token,
      actor: opts.actor,
    });
  };
  const json = (value: unknown) => out(JSON.stringify(value, null, 2));
  /**
   * Says when the API stopped a CSV at its row limit, so the file is not taken for all of it.
   * On stderr: the rows on stdout stay a clean spreadsheet.
   */
  /** Usage rows as the API's CSV: on stdout, or in a file with a line saying how many rows. */
  const usageCsv = async (
    path: string,
    filters: Record<string, string | undefined>,
    file: string | undefined,
  ) => {
    const { bytes } = await client().download(path, { ...filters, format: "csv" }, "text/csv");
    const text = new TextDecoder().decode(bytes);
    if (!file) return out(text.replace(/\r\n$/, ""));
    await writeFile(file, text, "utf8");
    const rows = text.split("\r\n").filter((l) => l.length > 0).length - 1;
    out(`wrote ${rows} row${rows === 1 ? "" : "s"} to ${file}`);
  };
  /**
   * Checks a --limit on traces that are tagged or collected: it caps what the filters match,
   * so it needs filters, and the API takes 500 at most.
   */
  const selectionLimit = (limit: number | undefined, hasFilters: boolean) => {
    if (limit === undefined) return;
    if (limit > SELECTION_LIMIT) {
      throw new CliError(`--limit: at most ${SELECTION_LIMIT} traces per call`, EXIT.usage);
    }
    if (!hasFilters) {
      throw new CliError(
        "--limit caps the traces filters match: add a filter such as --agent or --status",
        EXIT.usage,
      );
    }
  };
  /** Says when a selection was cut at its limit, so a partial change is not taken for all. */
  const warnIfSelectionCut = (
    result: { truncated?: boolean; matched?: number },
    limit: number | undefined,
  ) => {
    if (!result.truncated) return;
    const cap = limit ?? SELECTION_LIMIT;
    err(
      `more traces match than the ${result.matched ?? cap} selected (the newest); narrow the filters to reach the rest${cap < SELECTION_LIMIT ? ` or raise --limit (up to ${SELECTION_LIMIT})` : ""}`,
    );
  };
  const warnIfCut = (headers: Headers, text: string, noun: string) => {
    if (headers.get("x-shadow-truncated") !== "true") return;
    const rows = text.split("\r\n").filter((l) => l.length > 0).length - 1;
    err(
      `the CSV holds the first ${rows} ${noun} only: more match than the API puts in one file; narrow the filters to get the rest`,
    );
  };

  const printComparison = (comparison: Comparison) => {
    const r = comparison.result;
    out(`${r.base.name} (original)  vs  ${r.target.name} (counterfactual)`);
    if (comparison.stale === true) {
      // Said before the numbers, which are about events that are no longer on the branch.
      out(
        `outdated: a branch was replayed after this comparison was made; compare again with \`shadow compare ${comparison.baseBranchId} ${comparison.targetBranchId}\``,
      );
    }
    out("");
    out(
      table(
        ["METRIC", "ORIGINAL", "COUNTERFACTUAL", "DELTA"],
        [
          [
            "outcome",
            r.outcome.base?.label ?? "-",
            r.outcome.target?.label ?? "-",
            r.outcome.changed ? "changed" : "same",
          ],
          [
            "est. cost",
            money(r.metrics.totalEstimatedCost.base),
            money(r.metrics.totalEstimatedCost.target),
            percent(r.metrics.totalEstimatedCost.percent),
          ],
          [
            "latency",
            duration(r.metrics.durationMs.base),
            duration(r.metrics.durationMs.target),
            percent(r.metrics.durationMs.percent),
          ],
          [
            "tokens",
            String(r.metrics.totalTokens.base),
            String(r.metrics.totalTokens.target),
            percent(r.metrics.totalTokens.percent),
          ],
          [
            "tool calls",
            String(r.metrics.toolCalls.base),
            String(r.metrics.toolCalls.target),
            String(r.metrics.toolCalls.delta),
          ],
          [
            "model calls",
            String(r.metrics.modelCalls.base),
            String(r.metrics.modelCalls.target),
            String(r.metrics.modelCalls.delta),
          ],
          [
            "policy",
            policyCounts(r.policy.base),
            policyCounts(r.policy.target),
            r.policy.changed ? "changed" : "same",
          ],
        ],
      ),
    );
    out("");
    if (r.firstDivergence) {
      out(
        `first divergence at sequence ${r.firstDivergence.sequence}: ${r.firstDivergence.summary}`,
      );
      for (const f of r.firstDivergence.fields.slice(0, 8)) {
        out(`  ${f.path}: ${JSON.stringify(f.before)} -> ${JSON.stringify(f.after)}`);
      }
    } else {
      out("no divergence: both branches executed identically");
    }
    out(
      `added ${r.addedEvents.length}, removed ${r.removedEvents.length}, modified ${r.modifiedEvents.length} events; comparison id ${comparison.id}`,
    );
  };

  program
    .command("status")
    .description("check the Shadow API and summarise what it holds")
    .option("--json", "print JSON")
    .action(async (opts: { json?: boolean }) => {
      const api = client();
      const health = await api.get<{
        status: string;
        version: string;
        uptimeSeconds: number;
        database: { kind: string; location: string; healthy: boolean };
        agents?: { replayable: string[] };
        features?: {
          auth: boolean;
          retention: {
            enabled: boolean;
            days?: number;
            failedDays?: number;
            intervalMinutes?: number;
          };
          sampling?: { enabled: boolean; rate: number };
          otlp: {
            path: string;
            defaultProject: string;
            export?: { enabled: boolean; encoding?: string };
          };
          webhook?: {
            enabled: boolean;
            events?: string;
            format?: string;
            projects?: string[];
            tags?: string[];
            outcomes?: string[];
            minCost?: number;
          };
          fileExport?: { enabled: boolean; dir?: string };
        };
      }>("/health");
      const traces = await api.get<Page<TraceSummary>>("/api/v1/traces", { limit: 1 });
      const facets = await api.get<{
        projects: { slug: string }[];
        agents: { slug: string }[];
        tools: string[];
      }>("/api/v1/traces/facets");
      const summary = {
        endpoint: program.opts<{ endpoint: string }>().endpoint,
        status: health.status,
        version: health.version,
        uptimeSeconds: health.uptimeSeconds,
        database: health.database,
        traces: traces.total ?? traces.items.length,
        projects: facets.projects.length,
        agents: facets.agents.length,
        tools: facets.tools.length,
        replayable: health.agents?.replayable ?? [],
        features: health.features,
      };
      if (opts.json) {
        json(summary);
      } else {
        out(
          `shadow api ${summary.version} at ${summary.endpoint}: ${summary.status} (up ${duration(summary.uptimeSeconds * 1000)})`,
        );
        out(
          `  database  ${summary.database.kind} ${summary.database.location} (${summary.database.healthy ? "healthy" : "unhealthy"})`,
        );
        out(
          `  traces    ${summary.traces} across ${summary.projects} project(s) and ${summary.agents} agent(s); ${summary.tools} distinct tool(s)`,
        );
        out(
          `  replay    ${summary.replayable.length > 0 ? summary.replayable.join(", ") : "no replayable agents registered"}`,
        );
        if (summary.features) {
          const retention = summary.features.retention.enabled
            ? `retention ${summary.features.retention.days}d${summary.features.retention.failedDays !== undefined ? ` (failed ${summary.features.retention.failedDays}d)` : ""} every ${summary.features.retention.intervalMinutes}m`
            : "retention off";
          // What is sent and in what shape, then whatever narrows it, as the API applies it.
          const hook = summary.features.webhook;
          const narrowed = [
            hook?.projects ? `only projects ${hook.projects.join(", ")}` : "",
            hook?.tags ? `tags ${hook.tags.join(", ")}` : "",
            hook?.outcomes ? `outcomes ${hook.outcomes.join(", ")}` : "",
            hook?.minCost !== undefined ? `cost from $${hook.minCost}` : "",
          ].filter((part) => part !== "");
          const webhook = hook?.enabled
            ? `webhook on (${[`${hook.events ?? "failures"}, ${hook.format ?? "json"}`, ...narrowed].join("; ")})`
            : "webhook off";
          const fileExport = summary.features.fileExport?.enabled
            ? `; file export to ${summary.features.fileExport.dir ?? "?"}`
            : "";
          out(
            `  features  auth ${summary.features.auth ? "required" : "off"}; ${retention}; ${summary.features.sampling?.enabled ? `sampling ${Math.round(summary.features.sampling.rate * 100)}% of traces` : "sampling off"}; otlp at ${summary.features.otlp.path}${summary.features.otlp.export?.enabled ? `; otlp export on (${summary.features.otlp.export.encoding ?? "protobuf"})` : ""}; ${webhook}${fileExport}`,
          );
        }
      }
      if (summary.status !== "ok")
        throw new CliError("the API reports a degraded status", EXIT.error);
    });

  const traces = program.command("traces").description("list, inspect, export and import traces");

  traces
    .command("list")
    .description("list recorded traces")
    .option("--project <slug>", "filter by project slug")
    .option("--agent <slug>", "filter by agent slug")
    .option("--status <status>", "running | completed | failed")
    .option(
      "--outcome <kind>",
      "outcome kind such as policy_violation; none for traces without an outcome",
    )
    .option("--tag <tag>", "filter by tag")
    .option("--tool <name>", "traces that called a tool")
    .option("--tool-error <name>", "traces in which a tool raised an error")
    .option("-q, --query <text>", "free-text search")
    .option("--from <cutoff>", "started at or after (ISO timestamp or age such as 7d)", cutoff)
    .option("--to <cutoff>", "started at or before (ISO timestamp or age such as 1h)", cutoff)
    .option("--min-cost <amount>", "estimated cost at least this much", nonNegative)
    .option("--min-duration <ms>", "duration at least this many milliseconds", nonNegative)
    .option(
      "--sort <field>",
      "startedAt | durationMs | totalEstimatedCost | totalTokens | toolCalls | toolErrors | name",
      (value: string) => {
        const fields = [
          "startedAt",
          "durationMs",
          "totalEstimatedCost",
          "totalTokens",
          "toolCalls",
          "toolErrors",
          "name",
        ];
        if (!fields.includes(value))
          throw new InvalidArgumentError(`expected one of ${fields.join(", ")}`);
        return value;
      },
    )
    .option("--order <direction>", "asc | desc", (value: string) => {
      if (value !== "asc" && value !== "desc")
        throw new InvalidArgumentError("expected asc or desc");
      return value;
    })
    .option("--limit <n>", "maximum rows", positiveInt, 25)
    .option("--csv", "export every matching trace as CSV (for spreadsheets; ignores --limit)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout")
    .option("--view <name>", "start from a shared saved view; explicit options override it")
    .option("--collection <name>", "only traces in this collection")
    .option(
      "--meta <key=value>",
      "metadata entry to match exactly (JSON values such as 3 or true are understood); a bare key matches its presence",
    )
    .option("--json", "print JSON instead of a table")
    .action(
      async (opts: {
        view?: string;
        collection?: string;
        meta?: string;
        project?: string;
        agent?: string;
        status?: string;
        outcome?: string;
        tag?: string;
        tool?: string;
        toolError?: string;
        query?: string;
        from?: string;
        to?: string;
        minCost?: number;
        minDuration?: number;
        sort?: string;
        order?: string;
        limit: number;
        csv?: boolean;
        out?: string;
        json?: boolean;
      }) => {
        const api = client();
        const base: Record<string, string> = {};
        if (opts.view) {
          const found = await api.get<{ items: SavedView[] }>("/api/v1/views", {
            name: opts.view,
          });
          for (const [key, value] of new URLSearchParams(found.items[0]?.query ?? "")) {
            base[key] = value;
          }
        }
        const explicit: Record<string, string | number | undefined> = {
          project: opts.project,
          agent: opts.agent,
          status: opts.status,
          outcome: opts.outcome,
          tag: opts.tag,
          tool: opts.tool,
          toolError: opts.toolError,
          q: opts.query,
          from: opts.from,
          to: opts.to,
          minCost: opts.minCost,
          minDurationMs: opts.minDuration,
          collection: opts.collection,
          meta: opts.meta,
          sort: opts.sort,
          order: opts.order,
        };
        const query: Record<string, string | number | undefined> = { ...base };
        for (const [key, value] of Object.entries(explicit)) {
          if (value !== undefined) query[key] = value;
        }
        if (opts.csv || opts.out) {
          const { bytes, headers } = await api.download(
            "/api/v1/traces",
            { ...query, format: "csv" },
            "text/csv",
          );
          const text = new TextDecoder().decode(bytes);
          warnIfCut(headers, text, "traces");
          if (opts.out) {
            await writeFile(opts.out, text, "utf8");
            const rows = text.split("\r\n").filter((l) => l.length > 0).length - 1;
            out(`wrote ${rows} trace${rows === 1 ? "" : "s"} to ${opts.out}`);
          } else {
            out(text.replace(/\r\n$/, ""));
          }
          return;
        }
        const page = await api.get<Page<TraceSummary>>("/api/v1/traces", {
          ...query,
          limit: opts.limit,
        });
        if (opts.json) return json(page);
        if (page.items.length === 0) return out("no traces found");
        out(
          table(
            [
              "TRACE",
              "PROJECT",
              "AGENT",
              "NAME",
              "STATUS",
              "STARTED",
              "DURATION",
              "TOOLS",
              "TOKENS",
              "EST. COST",
              "BRANCHES",
            ],
            page.items.map((t) => [
              t.id,
              t.projectSlug,
              t.agentSlug,
              truncate(t.name, 40),
              t.status,
              t.startedAt,
              duration(t.durationMs),
              String(t.metrics.toolCalls),
              String(t.metrics.totalTokens),
              money(t.metrics.totalEstimatedCost, t.metrics.currency),
              String(t.branchCount),
            ]),
          ),
        );
        out(
          `${page.items.length} of ${page.total ?? page.items.length} traces${page.nextCursor ? " (more available; raise --limit)" : ""}`,
        );
      },
    );

  traces
    .command("inspect")
    .description("show a trace, its branches and its event timeline")
    .argument("<traceId>", "trace id")
    .option("--branch <branchId>", "branch to inspect (default: main)")
    .option("--grep <text>", "only events whose name or type contains this text")
    .option("--type <eventType>", "only events of this type, e.g. tool.request")
    .option("--severity <level>", "debug | info | warn | error")
    .option("--json", "print JSON instead of text")
    .option("--csv", "export the branch's events as CSV (for spreadsheets)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout")
    .action(
      async (
        traceId: string,
        opts: {
          branch?: string;
          grep?: string;
          type?: string;
          severity?: string;
          json?: boolean;
          csv?: boolean;
          out?: string;
        },
      ) => {
        const api = client();
        const detail = await api.get<{ trace: TraceSummary; branches: Branch[] }>(
          `/api/v1/traces/${encodeURIComponent(traceId)}`,
        );
        const branchId = opts.branch ?? detail.trace.rootBranchId;
        if (opts.csv || opts.out) {
          const { bytes, headers } = await api.download(
            `/api/v1/traces/${encodeURIComponent(traceId)}/events`,
            {
              branchId,
              q: opts.grep,
              eventType: opts.type,
              severity: opts.severity,
              format: "csv",
            },
            "text/csv",
          );
          const text = new TextDecoder().decode(bytes);
          warnIfCut(headers, text, "events");
          if (opts.out) {
            await writeFile(opts.out, text, "utf8");
            const rows = text.split("\r\n").filter((l) => l.length > 0).length - 1;
            out(`wrote ${rows} event${rows === 1 ? "" : "s"} of ${branchId} to ${opts.out}`);
          } else {
            out(text.replace(/\r\n$/, ""));
          }
          return;
        }
        const events = await allEvents(api, traceId, branchId, {
          q: opts.grep,
          eventType: opts.type,
          severity: opts.severity,
        });
        if (opts.json) return json({ ...detail, branchId, events });
        const t = detail.trace;
        out(`${t.name}`);
        out(`  trace     ${t.id}`);
        out(`  project   ${t.projectSlug}    agent ${t.agentSlug}`);
        out(`  status    ${t.status}${t.outcome ? ` (${t.outcome.label})` : ""}`);
        out(`  started   ${t.startedAt}    duration ${duration(t.durationMs)}`);
        out(
          `  usage     ${t.metrics.modelCalls} model calls, ${t.metrics.toolCalls} tool calls, ${t.metrics.totalTokens} tokens, est. cost ${money(t.metrics.totalEstimatedCost, t.metrics.currency)}`,
        );
        out(`  tags      ${t.tags.join(", ") || "-"}`);
        out("");
        out("branches");
        out(
          table(
            ["BRANCH", "NAME", "PARENT", "FORK SEQ", "STATUS", "OUTCOME", "EST. COST", "DURATION"],
            detail.branches.map((b) => [
              b.id,
              b.name,
              b.parentBranchId ?? "-",
              b.forkSequence === null ? "-" : String(b.forkSequence),
              b.status,
              b.outcome?.label ?? "-",
              money(b.metrics.totalEstimatedCost, b.metrics.currency),
              duration(b.metrics.durationMs),
            ]),
          ),
        );
        out("");
        const filtered = Boolean(opts.grep || opts.type || opts.severity);
        out(`events (branch ${branchId}${filtered ? `, ${events.length} matching` : ""})`);
        // A filtered list is not a complete hierarchy, so print it flat.
        const nodes = filtered
          ? events.map((event) => ({ event, depth: 0 }))
          : flattenTree(buildEventTree(events));
        for (const node of nodes) {
          const e = node.event;
          const indent = "  ".repeat(node.depth);
          const extra = describeEvent(e);
          out(
            `${String(e.sequence).padStart(4)}  ${indent}${e.eventType.padEnd(26)} ${e.name}${extra ? `  ${extra}` : ""}`,
          );
        }
      },
    );

  traces
    .command("tail")
    .description("follow a trace while it runs, printing events as they are recorded")
    .argument("<traceId>", "trace id")
    .option("--branch <branchId>", "branch to follow (default: main)")
    .option("--interval <ms>", "how often to poll, in milliseconds", positiveInt, 2000)
    .option("--new", "skip the events recorded so far and print only new ones")
    .option("--json", "print each event as one JSON line")
    .action(
      async (
        traceId: string,
        opts: { branch?: string; interval: number; new?: boolean; json?: boolean },
      ) => {
        const api = client();
        const traceUrl = `/api/v1/traces/${encodeURIComponent(traceId)}`;
        let detail = await api.get<{ trace: TraceSummary; branches: Branch[] }>(traceUrl);
        const branchId = opts.branch ?? detail.trace.rootBranchId;
        let last = -1;
        let quiet = Boolean(opts.new);
        if (!opts.json) {
          out(
            `following ${detail.trace.id} (${detail.trace.name}) on branch ${branchId}; status ${detail.trace.status}`,
          );
        }
        for (;;) {
          // Pages start after the last sequence seen, so each poll reads only what is new.
          let cursor: string | undefined;
          do {
            const page: Page<ShadowEvent> = await api.get<Page<ShadowEvent>>(`${traceUrl}/events`, {
              branchId,
              cursor,
              afterSequence: last >= 0 ? last : undefined,
              limit: 1000,
            });
            for (const e of page.items) {
              if (e.sequence <= last) continue;
              last = e.sequence;
              if (quiet) continue;
              if (opts.json) out(JSON.stringify(e));
              else {
                const extra = describeEvent(e);
                out(
                  `${String(e.sequence).padStart(4)}  ${e.eventType.padEnd(26)} ${e.name}${extra ? `  ${extra}` : ""}`,
                );
              }
            }
            cursor = page.nextCursor ?? undefined;
          } while (cursor);
          quiet = false;
          detail = await api.get<{ trace: TraceSummary; branches: Branch[] }>(traceUrl);
          if (detail.trace.status !== "running") break;
          await new Promise((resolve) => setTimeout(resolve, opts.interval));
        }
        if (!opts.json) {
          const t = detail.trace;
          out(
            `trace ${t.status}${t.outcome ? ` (${t.outcome.label})` : ""} after ${duration(t.durationMs)}; ${last + 1} event${last === 0 ? "" : "s"} on ${branchId}`,
          );
        }
      },
    );

  traces
    .command("update")
    .description("rename a trace or edit its tags and metadata")
    .argument("<traceId>", "trace id")
    .option("--name <name>", "new trace name")
    .option("--tag <tag...>", "add tags")
    .option("--untag <tag...>", "remove tags")
    .option("--tags <tag...>", "replace the whole tag list")
    .option("--meta <key=value...>", "set metadata keys (JSON values allowed)")
    .option("--unset-meta <key...>", "remove metadata keys")
    .option("--json", "print JSON")
    .action(
      async (
        traceId: string,
        opts: {
          name?: string;
          tag?: string[];
          untag?: string[];
          tags?: string[];
          meta?: string[];
          unsetMeta?: string[];
          json?: boolean;
        },
      ) => {
        const metadata: Record<string, unknown> = {};
        for (const item of opts.meta ?? []) {
          const { key, value } = parseAssignment(item);
          if (value === null)
            throw new CliError(`--meta ${key}: use --unset-meta to remove a key`, EXIT.usage);
          metadata[key] = value;
        }
        for (const key of opts.unsetMeta ?? []) metadata[key] = null;
        const body: Record<string, unknown> = {};
        if (opts.name !== undefined) body.name = opts.name;
        if (opts.tags) body.tags = opts.tags;
        if (opts.tag) body.addTags = opts.tag;
        if (opts.untag) body.removeTags = opts.untag;
        if (Object.keys(metadata).length > 0) body.metadata = metadata;
        if (Object.keys(body).length === 0) {
          throw new CliError(
            "nothing to update: pass --name, --tag, --untag, --tags, --meta or --unset-meta",
            EXIT.usage,
          );
        }
        const updated = await client().patch<TraceSummary>(
          `/api/v1/traces/${encodeURIComponent(traceId)}`,
          body,
        );
        if (opts.json) return json(updated);
        out(`updated ${updated.id}`);
        out(`  name      ${updated.name}`);
        out(`  tags      ${updated.tags.join(", ") || "-"}`);
        const keys = Object.keys(updated.metadata);
        out(`  metadata  ${keys.length > 0 ? keys.join(", ") : "-"}`);
      },
    );

  traces
    .command("export")
    .description(
      "export a trace (all branches) as a portable JSON bundle or a Markdown report; several traces, named or picked by the same filters as `traces list` (the newest 500 matches), as one bundle per line or one file each",
    )
    .argument("[traceId...]", "trace id, or several")
    .option("--project <slug>", "traces in this project")
    .option("--agent <slug>", "traces of this agent")
    .option("--status <status>", "running | completed | failed")
    .option(
      "--outcome <kind>",
      "outcome kind such as policy_violation; none for traces without an outcome",
    )
    .option("--tag <tag>", "traces carrying this tag")
    .option("--tool <name>", "traces that called a tool")
    .option("--tool-error <name>", "traces in which a tool raised an error")
    .option("-q, --query <text>", "free-text search")
    .option("--from <cutoff>", "started at or after (ISO timestamp or age such as 7d)", cutoff)
    .option("--to <cutoff>", "started at or before (ISO timestamp or age such as 1h)", cutoff)
    .option("--min-cost <amount>", "estimated cost at least this much", nonNegative)
    .option("--min-duration <ms>", "duration at least this many milliseconds", nonNegative)
    .option("--collection <name>", "traces in this collection")
    .option(
      "--meta <key=value>",
      "metadata entry to match exactly; a bare key matches its presence",
    )
    .option(
      "--limit <n>",
      "export at most this many of the traces the filters match, newest first (1-500); on its own, the newest n traces",
      positiveInt,
    )
    .option(
      "-o, --out <path>",
      "write to a file instead of stdout; with several traces, a directory for one <traceId>.json each, or a .ndjson file",
    )
    .option("--markdown", "a human-readable report instead of the JSON bundle (one trace)")
    .option("--max-events <n>", "events listed per branch in the report", positiveInt, 60)
    .action(
      async (
        traceIds: string[],
        opts: {
          out?: string;
          markdown?: boolean;
          maxEvents: number;
          project?: string;
          agent?: string;
          status?: string;
          outcome?: string;
          tag?: string;
          tool?: string;
          toolError?: string;
          query?: string;
          from?: string;
          to?: string;
          minCost?: number;
          minDuration?: number;
          collection?: string;
          meta?: string;
          limit?: number;
        },
      ) => {
        const selection: Record<string, string | number> = {};
        if (opts.project) selection.project = opts.project;
        if (opts.agent) selection.agent = opts.agent;
        if (opts.status) selection.status = opts.status;
        if (opts.outcome) selection.outcome = opts.outcome;
        if (opts.tag) selection.tag = opts.tag;
        if (opts.tool) selection.tool = opts.tool;
        if (opts.toolError) selection.toolError = opts.toolError;
        if (opts.query) selection.q = opts.query;
        if (opts.from) selection.from = opts.from;
        if (opts.to) selection.to = opts.to;
        if (opts.minCost !== undefined) selection.minCost = opts.minCost;
        if (opts.minDuration !== undefined) selection.minDurationMs = opts.minDuration;
        if (opts.collection) selection.collection = opts.collection;
        if (opts.meta) selection.meta = opts.meta;
        if (opts.limit !== undefined && opts.limit > SELECTION_LIMIT) {
          throw new CliError(`--limit: at most ${SELECTION_LIMIT} traces per export`, EXIT.usage);
        }
        // A limit on its own is a selection too: the newest traces, whatever they are.
        const hasSelection = Object.keys(selection).length > 0 || opts.limit !== undefined;
        if (traceIds.length === 0 && !hasSelection) {
          throw new CliError(
            "say which traces: trace ids, filters such as --agent or --outcome, or both",
            EXIT.usage,
          );
        }
        if (traceIds.length > 1 || hasSelection) {
          if (opts.markdown) {
            throw new CliError("--markdown reports one trace at a time", EXIT.usage);
          }
          const { bytes, headers } = await client().download(
            "/api/v1/traces/export",
            {},
            "application/x-ndjson",
            {
              traceIds,
              ...(hasSelection ? { query: selection } : {}),
              ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
            },
          );
          const text = new TextDecoder().decode(bytes);
          const lines = text.split("\n").filter((l) => l.length > 0);
          if (hasSelection && lines.length === 0) return out("no traces match");
          // On stderr, so a piped export stays one bundle per line.
          if (headers.get("x-shadow-truncated") === "true") {
            const cap = opts.limit ?? SELECTION_LIMIT;
            err(
              `more traces match than the ${cap} exported (the newest); narrow the filters${cap < SELECTION_LIMIT ? ` or raise --limit (up to ${SELECTION_LIMIT})` : ""}`,
            );
          }
          // The API names the ids it could not find. Without that header only an export by id
          // alone can be counted: with filters the API decides how many traces there are.
          const unknown = headers.get("x-shadow-missing");
          const missing =
            unknown !== null
              ? unknown.split(",").filter((id) => id !== "").length
              : hasSelection
                ? 0
                : traceIds.length - lines.length;
          const note = missing > 0 ? ` (${missing} not found)` : "";
          if (!opts.out) return out(text.replace(/\n$/, ""));
          if (opts.out.endsWith(".ndjson")) {
            await writeFile(opts.out, text, "utf8");
            return out(`wrote ${lines.length} bundle(s) to ${opts.out}${note}`);
          }
          await mkdir(opts.out, { recursive: true });
          for (const line of lines) {
            const bundle = JSON.parse(line) as { trace: { id: string } };
            await writeFile(path.join(opts.out, `${bundle.trace.id}.json`), line, "utf8");
          }
          return out(`wrote ${lines.length} bundle(s) to ${opts.out}${note}`);
        }
        const traceId = traceIds[0] ?? "";
        const bundle = await client().get<TraceExport>(
          `/api/v1/traces/${encodeURIComponent(traceId)}/export`,
        );
        const text = opts.markdown
          ? traceReportMarkdown(bundle, { maxEvents: opts.maxEvents })
          : JSON.stringify(bundle, null, 2);
        if (opts.out) {
          await writeFile(opts.out, text, "utf8");
          out(
            opts.markdown
              ? `wrote a report of ${bundle.events.length} events (${bundle.branches.length} branches) to ${opts.out}`
              : `wrote ${bundle.events.length} events (${bundle.branches.length} branches) to ${opts.out}`,
          );
        } else {
          out(text);
        }
      },
    );

  /** Every `.json` file under a directory, deepest last, in a stable order. */
  const bundleFiles = async (dir: string): Promise<string[]> => {
    const entries = await readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...(await bundleFiles(full)));
      else if (entry.isFile() && entry.name.endsWith(".json")) files.push(full);
    }
    return files;
  };

  traces
    .command("import")
    .description(
      "import exported trace bundles: a .json file, a .ndjson collection export, a share link, or a directory of bundles",
    )
    .argument(
      "<file>",
      "path to a .json bundle, a .ndjson file of bundles (shadow collections export), a directory of bundles (such as SHADOW_EXPORT_DIR), or a share URL (…/api/v1/shared/shs_…)",
    )
    .option("--regenerate-ids", "assign fresh ids (import a copy)")
    .option(
      "--collection <name>",
      "put the imported traces in this collection (created when it does not exist)",
    )
    .option("--json", "print JSON (directory imports)")
    .action(
      async (
        file: string,
        opts: { regenerateIds?: boolean; collection?: string; json?: boolean },
      ) => {
        const idStrategy = opts.regenerateIds ? "regenerate" : "keep";
        /** Put the imported (or already present) traces in the collection, creating it if needed. */
        const collect = async (traceIds: string[]) => {
          if (!opts.collection || traceIds.length === 0) return;
          const api = client();
          try {
            const result = await api.post<CollectionChange>(
              `/api/v1/collections/${encodeURIComponent(opts.collection)}/traces`,
              { traceIds },
            );
            out(
              `added ${result.added.length} trace(s) to ${result.collection.name}; it now holds ${result.collection.traceCount}`,
            );
          } catch (error) {
            if (!(error instanceof CliError && error.status === 404)) throw error;
            const result = await api.post<CollectionChange>("/api/v1/collections", {
              name: opts.collection,
              traceIds,
            });
            out(
              `created collection ${result.collection.name} with ${result.added.length} trace(s)`,
            );
          }
        };
        const isUrl = /^https?:\/\//i.test(file);
        const isDirectory =
          !isUrl && ((await stat(file).catch(() => null))?.isDirectory() ?? false);
        if (isDirectory || (!isUrl && file.endsWith(".ndjson"))) {
          // Many bundles (a directory, or one bundle per line): import each, skip what already
          // exists, report the rest.
          const entries: { label: string; raw: unknown; failure?: string }[] = [];
          if (isDirectory) {
            const files = await bundleFiles(file);
            if (files.length === 0) throw new CliError(`no .json files under ${file}`, EXIT.usage);
            for (const bundleFile of files) {
              try {
                entries.push({
                  label: path.relative(file, bundleFile),
                  raw: JSON.parse(await readFile(bundleFile, "utf8")),
                });
              } catch (error) {
                entries.push({
                  label: path.relative(file, bundleFile),
                  raw: undefined,
                  failure: `could not read: ${error instanceof Error ? error.message : String(error)}`,
                });
              }
            }
          } else {
            const lines = (await readFile(file, "utf8")).split("\n").filter((l) => l.length > 0);
            if (lines.length === 0) throw new CliError(`no bundles in ${file}`, EXIT.usage);
            lines.forEach((line, index) => {
              try {
                entries.push({ label: `line ${index + 1}`, raw: JSON.parse(line) });
              } catch (error) {
                entries.push({
                  label: `line ${index + 1}`,
                  raw: undefined,
                  failure: `could not parse: ${error instanceof Error ? error.message : String(error)}`,
                });
              }
            });
          }
          const results: {
            file: string;
            status: "imported" | "exists" | "skipped" | "failed";
            traceId?: string;
            reason?: string;
          }[] = [];
          for (const entry of entries) {
            if (entry.failure) {
              results.push({ file: entry.label, status: "failed", reason: entry.failure });
              continue;
            }
            const raw = entry.raw;
            if (!(
              typeof raw === "object" &&
              raw !== null &&
              (raw as { format?: unknown }).format === "shadow.trace"
            )) {
              results.push({
                file: entry.label,
                status: "skipped",
                reason: "not a shadow.trace bundle",
              });
              continue;
            }
            try {
              const trace = await client().post<{ id: string }>("/api/v1/traces/import", {
                bundle: raw,
                idStrategy,
              });
              results.push({ file: entry.label, status: "imported", traceId: trace.id });
            } catch (error) {
              if (error instanceof CliError && error.status === 409) {
                results.push({
                  file: entry.label,
                  status: "exists",
                  traceId: (raw as { trace?: { id?: string } }).trace?.id,
                });
              } else if (error instanceof CliError && error.exitCode === EXIT.connection) {
                throw error;
              } else {
                results.push({
                  file: entry.label,
                  status: "failed",
                  reason: error instanceof Error ? error.message : String(error),
                });
              }
            }
          }
          const count = (status: string) => results.filter((r) => r.status === status).length;
          const summary = {
            directory: file,
            files: entries.length,
            imported: count("imported"),
            exists: count("exists"),
            skipped: count("skipped"),
            failed: count("failed"),
            results,
          };
          if (opts.json) json(summary);
          else {
            for (const r of results) {
              out(
                `${r.status.padEnd(8)} ${r.file}${r.traceId ? ` (${r.traceId})` : ""}${r.reason ? `: ${r.reason}` : ""}`,
              );
            }
            out(
              `imported ${summary.imported} of ${summary.files} bundle(s); ${summary.exists} already present, ${summary.skipped} skipped, ${summary.failed} failed`,
            );
          }
          await collect(
            results.flatMap((r) =>
              (r.status === "imported" || r.status === "exists") && r.traceId ? [r.traceId] : [],
            ),
          );
          if (summary.failed > 0)
            throw new CliError(`${summary.failed} bundle(s) failed to import`, EXIT.error);
          return;
        }
        let raw: unknown;
        try {
          if (/^https?:\/\//i.test(file)) {
            // Share links are capability URLs: fetched without this API's token.
            const response = await (options.fetch ?? globalThis.fetch)(file, {
              headers: { accept: "application/json" },
            });
            if (!response.ok) {
              throw new CliError(
                `the share link answered ${response.status}${response.status === 404 ? " (expired, revoked or unknown)" : ""}`,
                response.status === 404 ? EXIT.notFound : EXIT.error,
              );
            }
            raw = await response.json();
          } else {
            raw = JSON.parse(await readFile(file, "utf8"));
          }
        } catch (error) {
          if (error instanceof CliError) throw error;
          throw new CliError(
            `could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
            EXIT.usage,
          );
        }
        const trace = await client().post<{ id: string; branchCount: number }>(
          "/api/v1/traces/import",
          { bundle: raw, idStrategy },
        );
        out(`imported trace ${trace.id} (${trace.branchCount} branches)`);
        await collect([trace.id]);
      },
    );

  traces
    .command("share")
    .description("create a read-only link that serves the trace bundle without the API token")
    .argument("<traceId>", "trace id")
    .option("--expires <age>", "lifetime such as 12h, 7d or 30d (max 30d)", "7d")
    .option("--note <text>", "who or what the link is for")
    .option(
      "--web <url>",
      "web app base URL for the viewer link",
      env.SHADOW_WEB_URL ?? "http://localhost:3000",
    )
    .option("--json", "print JSON")
    .action(
      async (
        traceId: string,
        opts: { expires: string; note?: string; web: string; json?: boolean },
      ) => {
        const hours = durationHours(opts.expires);
        const endpoint = program.opts<{ endpoint: string }>().endpoint.replace(/\/+$/, "");
        const created = await client().post<{ share: TraceShare; token: string; path: string }>(
          `/api/v1/traces/${encodeURIComponent(traceId)}/shares`,
          { expiresInHours: hours, ...(opts.note ? { note: opts.note } : {}) },
        );
        const url = `${endpoint}${created.path}`;
        const viewer = `${opts.web.replace(/\/+$/, "")}/shared/${created.token}`;
        if (opts.json) return json({ ...created, url, viewer });
        out(url);
        out(`view it in the browser: ${viewer}`);
        out(
          `share ${created.share.id} expires ${created.share.expiresAt}; anyone with the link can read the whole trace. Revoke with: shadow traces unshare ${traceId} ${created.share.id}`,
        );
      },
    );

  traces
    .command("shares")
    .description("list a trace's share links (tokens are never shown again)")
    .argument("<traceId>", "trace id")
    .option("--json", "print JSON instead of a table")
    .action(async (traceId: string, opts: { json?: boolean }) => {
      const page = await client().get<{ items: TraceShare[] }>(
        `/api/v1/traces/${encodeURIComponent(traceId)}/shares`,
      );
      if (opts.json) return json(page);
      if (page.items.length === 0) return out("no share links");
      out(
        table(
          ["SHARE", "STATE", "EXPIRES", "OPENED", "NOTE"],
          page.items.map((s) => [
            s.id,
            shareState(s),
            s.expiresAt,
            `${s.accessCount}x${s.lastAccessedAt ? ` (last ${s.lastAccessedAt})` : ""}`,
            s.note ?? "",
          ]),
        ),
      );
    });

  traces
    .command("unshare")
    .description("revoke a share link, or with --all every link of the trace that still works")
    .argument("<traceId>", "trace id")
    .argument("[shareId]", "share id from `shadow traces shares`")
    .option("--all", "revoke every link of the trace that still works")
    .action(async (traceId: string, shareId: string | undefined, opts: { all?: boolean }) => {
      if ((shareId === undefined) !== (opts.all === true)) {
        throw new CliError(
          "give a share id, or --all to revoke every link of the trace",
          EXIT.usage,
        );
      }
      const links = `/api/v1/traces/${encodeURIComponent(traceId)}/shares`;
      if (shareId === undefined) {
        const { items } = await client().delete<{ items: TraceShare[] }>(links);
        if (items.length === 0) return out(`no working share links on ${traceId}`);
        out(
          `revoked ${items.length} share link${items.length === 1 ? "" : "s"} of ${traceId}: ${items.map((s) => s.id).join(", ")}`,
        );
        return;
      }
      await client().delete(`${links}/${encodeURIComponent(shareId)}`);
      out(`revoked ${shareId}`);
    });

  traces
    .command("delete")
    .description("delete one or more traces with all their branches")
    .argument("<traceId...>", "trace ids")
    .option("--yes", "confirm the deletion")
    .action(async (traceIds: string[], opts: { yes?: boolean }) => {
      if (!opts.yes) {
        throw new CliError(
          `refusing to delete ${traceIds.length} trace(s) without --yes`,
          EXIT.usage,
        );
      }
      const api = client();
      const failures: string[] = [];
      for (const traceId of traceIds) {
        try {
          await api.delete(`/api/v1/traces/${encodeURIComponent(traceId)}`);
          out(`deleted ${traceId}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          err(`${traceId}: ${message}`);
          failures.push(traceId);
        }
      }
      if (failures.length > 0) {
        throw new CliError(
          `${failures.length} of ${traceIds.length} trace(s) could not be deleted`,
          failures.length === traceIds.length && traceIds.length === 1 ? EXIT.notFound : EXIT.error,
        );
      }
    });

  traces
    .command("summary")
    .description(
      "what the traces matching the same filters as `traces list` add up to: counts, failures, cost, tokens, calls and latency",
    )
    .option("--project <slug>", "traces in this project")
    .option("--agent <slug>", "traces of this agent")
    .option("--status <status>", "running | completed | failed")
    .option(
      "--outcome <kind>",
      "outcome kind such as policy_violation; none for traces without an outcome",
    )
    .option("--tag <tag>", "traces carrying this tag")
    .option("--tool <name>", "traces that called a tool")
    .option("--tool-error <name>", "traces in which a tool raised an error")
    .option("-q, --query <text>", "free-text search")
    .option("--from <cutoff>", "started at or after (ISO timestamp or age such as 7d)", cutoff)
    .option("--to <cutoff>", "started at or before (ISO timestamp or age such as 1h)", cutoff)
    .option("--min-cost <amount>", "estimated cost at least this much", nonNegative)
    .option("--min-duration <ms>", "duration at least this many milliseconds", nonNegative)
    .option("--collection <name>", "traces in this collection")
    .option(
      "--meta <key=value>",
      "metadata entry to match exactly; a bare key matches its presence",
    )
    .option(
      "--by <dimension>",
      "also break the totals down by agent, project, status, outcome, tag or day (UTC)",
      groupDimension,
    )
    .option(
      "--compare",
      "set the window from --from to --to (default now) against the equally long one before it",
    )
    .option("--csv", "print the totals, or the --by breakdown, as CSV (for spreadsheets)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout")
    .option("--json", "print JSON")
    .action(
      async (opts: {
        project?: string;
        agent?: string;
        status?: string;
        outcome?: string;
        tag?: string;
        tool?: string;
        toolError?: string;
        query?: string;
        from?: string;
        to?: string;
        minCost?: number;
        minDuration?: number;
        collection?: string;
        meta?: string;
        by?: string;
        compare?: boolean;
        csv?: boolean;
        out?: string;
        json?: boolean;
      }) => {
        const filters = {
          project: opts.project,
          agent: opts.agent,
          status: opts.status,
          outcome: opts.outcome,
          tag: opts.tag,
          tool: opts.tool,
          toolError: opts.toolError,
          q: opts.query,
          from: opts.from,
          to: opts.to,
          minCost: opts.minCost,
          minDurationMs: opts.minDuration,
          collection: opts.collection,
          meta: opts.meta,
        };
        const n = (value: number) => value.toLocaleString("en-US");
        if (opts.csv || opts.out) {
          if (opts.compare) {
            throw new CliError("--csv and --compare cannot be combined", EXIT.usage);
          }
          // The API writes the document: one row per group with --by, otherwise one for all.
          const { bytes } = await client().download(
            "/api/v1/traces/summary",
            { ...filters, groupBy: opts.by, format: "csv" },
            "text/csv",
          );
          const text = new TextDecoder().decode(bytes);
          if (opts.out) {
            await writeFile(opts.out, text, "utf8");
            const rows = text.split("\r\n").filter((l) => l.length > 0).length - 1;
            out(`wrote ${rows} row${rows === 1 ? "" : "s"} to ${opts.out}`);
          } else {
            out(text.replace(/\r\n$/, ""));
          }
          return;
        }
        if (opts.compare) {
          if (opts.by) throw new CliError("--compare and --by cannot be combined", EXIT.usage);
          if (!opts.from) {
            throw new CliError(
              "--compare needs --from: the start of the window to set against the one before it",
              EXIT.usage,
            );
          }
          const to = opts.to ?? new Date().toISOString();
          const span = Date.parse(to) - Date.parse(opts.from);
          if (!(span > 0)) throw new CliError("--from must be earlier than --to", EXIT.usage);
          // The window before: as long as this one, ending a millisecond before it starts.
          const previousFrom = new Date(Date.parse(opts.from) - span).toISOString();
          const previousTo = new Date(Date.parse(opts.from) - 1).toISOString();
          const api = client();
          const current = await api.get<TraceTotalsBreakdown>("/api/v1/traces/summary", {
            ...filters,
            to,
          });
          const previous = await api.get<TraceTotalsBreakdown>("/api/v1/traces/summary", {
            ...filters,
            from: previousFrom,
            to: previousTo,
          });
          if (opts.json) {
            return json({ from: opts.from, to, previousFrom, previousTo, current, previous });
          }
          const change = (now: number | null, before: number | null): string => {
            if (now === null || before === null) return "";
            if (before === 0) return now === 0 ? "0.0%" : "new";
            return percent((now - before) / before);
          };
          const rate = (value: number | null) =>
            value === null ? "-" : `${(value * 100).toFixed(1)}%`;
          const points = (now: number | null, before: number | null): string => {
            if (now === null || before === null) return "";
            const delta = (now - before) * 100;
            return `${delta > 0 ? "+" : ""}${delta.toFixed(1)} pts`;
          };
          const cost = (value: number | null) => (value === null ? "-" : money(value));
          const time = (value: number | null) => (value === null ? "-" : duration(value));
          out(`${opts.from} to ${to}, against ${previousFrom} to ${previousTo}`);
          out("");
          out(
            table(
              ["METRIC", "CURRENT", "PREVIOUS", "CHANGE"],
              [
                [
                  "traces",
                  n(current.traces),
                  n(previous.traces),
                  change(current.traces, previous.traces),
                ],
                [
                  "failed",
                  n(current.failed),
                  n(previous.failed),
                  change(current.failed, previous.failed),
                ],
                [
                  "failure rate",
                  rate(current.failureRate),
                  rate(previous.failureRate),
                  points(current.failureRate, previous.failureRate),
                ],
                [
                  "policy violations",
                  n(current.policyViolations),
                  n(previous.policyViolations),
                  change(current.policyViolations, previous.policyViolations),
                ],
                [
                  "est. cost",
                  money(current.totalEstimatedCost),
                  money(previous.totalEstimatedCost),
                  change(current.totalEstimatedCost, previous.totalEstimatedCost),
                ],
                [
                  "cost / trace",
                  cost(current.avgEstimatedCost),
                  cost(previous.avgEstimatedCost),
                  change(current.avgEstimatedCost, previous.avgEstimatedCost),
                ],
                [
                  "tokens",
                  n(current.totalTokens),
                  n(previous.totalTokens),
                  change(current.totalTokens, previous.totalTokens),
                ],
                [
                  "tool errors",
                  n(current.toolErrors),
                  n(previous.toolErrors),
                  change(current.toolErrors, previous.toolErrors),
                ],
                [
                  "p95 duration",
                  time(current.p95DurationMs),
                  time(previous.p95DurationMs),
                  change(current.p95DurationMs, previous.p95DurationMs),
                ],
              ],
            ),
          );
          return;
        }
        const totals = await client().get<TraceTotalsBreakdown>("/api/v1/traces/summary", {
          ...filters,
          groupBy: opts.by,
        });
        if (opts.json) return json(totals);
        if (totals.traces === 0) return out("no traces match");
        const rate =
          totals.failureRate === null
            ? "none finished yet"
            : `${(totals.failureRate * 100).toFixed(1)}% of finished traces failed`;
        out(
          [
            `traces    ${n(totals.traces)} (${n(totals.completed)} completed, ${n(totals.failed)} failed, ${n(totals.running)} running)`,
            `failures  ${rate}; ${n(totals.policyViolations)} policy violation(s)`,
            `cost      ${money(totals.totalEstimatedCost)} total, ${totals.avgEstimatedCost === null ? "-" : money(totals.avgEstimatedCost)} per trace`,
            `tokens    ${n(totals.totalTokens)}`,
            `calls     ${n(totals.modelCalls)} model, ${n(totals.toolCalls)} tool (${n(totals.toolErrors)} failed)`,
            `duration  avg ${totals.avgDurationMs === null ? "-" : duration(totals.avgDurationMs)}, p95 ${totals.p95DurationMs === null ? "-" : duration(totals.p95DurationMs)}`,
            `started   ${totals.firstStartedAt ?? "-"} to ${totals.lastStartedAt ?? "-"}`,
          ].join("\n"),
        );
        if (!opts.by || !totals.groups) return;
        if (opts.by === "tag") {
          out("");
          out("by tag: a trace counts under every tag it carries, so the rows can overlap");
        }
        // One row per group: the server sends the largest first, days oldest first.
        out("");
        out(
          table(
            [
              opts.by.toUpperCase(),
              "TRACES",
              "FAILED",
              "FAIL RATE",
              "COST",
              "PER TRACE",
              "TOKENS",
              "P95",
            ],
            totals.groups.map((group) => [
              group.key,
              n(group.traces),
              n(group.failed),
              group.failureRate === null ? "-" : `${(group.failureRate * 100).toFixed(1)}%`,
              money(group.totalEstimatedCost),
              group.avgEstimatedCost === null ? "-" : money(group.avgEstimatedCost),
              n(group.totalTokens),
              group.p95DurationMs === null ? "-" : duration(group.p95DurationMs),
            ]),
          ),
        );
      },
    );

  traces
    .command("tag")
    .description(
      "add tags to (or with --remove, take them off) traces picked by id or by the same filters as `traces list` (the newest 500 matches)",
    )
    .argument("<tag...>", "tags to add or remove")
    .option("--remove", "remove the tags instead of adding them")
    .option("--id <traceId...>", "trace ids")
    .option("--project <slug>", "traces in this project")
    .option("--agent <slug>", "traces of this agent")
    .option("--status <status>", "running | completed | failed")
    .option(
      "--outcome <kind>",
      "outcome kind such as policy_violation; none for traces without an outcome",
    )
    .option("--tagged <tag>", "traces already carrying this tag")
    .option("--tool <name>", "traces that called a tool")
    .option("--tool-error <name>", "traces in which a tool raised an error")
    .option("-q, --query <text>", "free-text search")
    .option("--from <cutoff>", "started at or after (ISO timestamp or age such as 7d)", cutoff)
    .option("--to <cutoff>", "started at or before (ISO timestamp or age such as 1h)", cutoff)
    .option("--min-cost <amount>", "estimated cost at least this much", nonNegative)
    .option("--min-duration <ms>", "duration at least this many milliseconds", nonNegative)
    .option("--collection <name>", "traces in this collection")
    .option(
      "--meta <key=value>",
      "metadata entry to match exactly; a bare key matches its presence",
    )
    .option(
      "--limit <n>",
      "tag at most this many of the traces the filters match, newest first (1-500)",
      positiveInt,
    )
    .option("--json", "print JSON")
    .action(
      async (
        tags: string[],
        opts: {
          remove?: boolean;
          id?: string[];
          project?: string;
          agent?: string;
          status?: string;
          outcome?: string;
          tagged?: string;
          tool?: string;
          toolError?: string;
          query?: string;
          from?: string;
          to?: string;
          minCost?: number;
          minDuration?: number;
          collection?: string;
          meta?: string;
          limit?: number;
          json?: boolean;
        },
      ) => {
        const selection: Record<string, string | number> = {};
        if (opts.project) selection.project = opts.project;
        if (opts.agent) selection.agent = opts.agent;
        if (opts.status) selection.status = opts.status;
        if (opts.outcome) selection.outcome = opts.outcome;
        if (opts.tagged) selection.tag = opts.tagged;
        if (opts.tool) selection.tool = opts.tool;
        if (opts.toolError) selection.toolError = opts.toolError;
        if (opts.query) selection.q = opts.query;
        if (opts.from) selection.from = opts.from;
        if (opts.to) selection.to = opts.to;
        if (opts.minCost !== undefined) selection.minCost = opts.minCost;
        if (opts.minDuration !== undefined) selection.minDurationMs = opts.minDuration;
        if (opts.collection) selection.collection = opts.collection;
        if (opts.meta) selection.meta = opts.meta;
        const hasSelection = Object.keys(selection).length > 0;
        const traceIds = opts.id ?? [];
        selectionLimit(opts.limit, hasSelection);
        if (traceIds.length === 0 && !hasSelection) {
          throw new CliError(
            "say which traces: --id, filters such as --agent or --status, or both",
            EXIT.usage,
          );
        }
        const result = await client().post<{
          matched: number;
          truncated?: boolean;
          updated: string[];
          missing: string[];
        }>("/api/v1/traces/tags", {
          traceIds,
          ...(hasSelection ? { query: selection } : {}),
          ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts.remove ? { remove: tags } : { add: tags }),
        });
        warnIfSelectionCut(result, opts.limit);
        if (opts.json) return json(result);
        const matched = hasSelection ? ` (${result.matched} matched the filters)` : "";
        out(
          opts.remove
            ? `removed ${tags.join(", ")} from ${result.updated.length} trace(s)${matched}`
            : `tagged ${result.updated.length} trace(s) with ${tags.join(", ")}${matched}`,
        );
        if (result.missing.length > 0) out(`not found: ${result.missing.join(", ")}`);
      },
    );

  traces
    .command("prune")
    .description("delete traces that started before a cutoff (retention)")
    .requiredOption(
      "--before <cutoff>",
      "ISO timestamp or relative age such as 30d, 12h, 2w",
      cutoff,
    )
    .option("--project <slug>", "only this project")
    .option("--agent <slug>", "only this agent")
    .option("--status <status>", "running | completed | failed")
    .option("--tag <tag>", "only traces carrying this tag")
    .option(
      "--exclude-tag <tag>",
      'never delete traces carrying this tag (pass "" to include them)',
      "keep",
    )
    .option("--keep-collected", "never delete traces that are in a collection")
    .option("--limit <n>", "maximum traces to delete per run", positiveInt, 1000)
    .option("--dry-run", "list what would be deleted without deleting")
    .option(
      "--archive <dir>",
      "export each trace to <dir>/<traceId>.shadow.json before deleting it",
    )
    .option("--yes", "confirm the deletion (required unless --dry-run)")
    .option("--json", "print JSON")
    .action(
      async (opts: {
        before: string;
        project?: string;
        agent?: string;
        status?: string;
        tag?: string;
        excludeTag: string;
        keepCollected?: boolean;
        limit: number;
        dryRun?: boolean;
        archive?: string;
        yes?: boolean;
        json?: boolean;
      }) => {
        if (!opts.dryRun && !opts.yes) {
          throw new CliError(
            "refusing to delete without --yes; run with --dry-run first to preview",
            EXIT.usage,
          );
        }
        const api = client();
        const body = {
          before: opts.before,
          project: opts.project,
          agent: opts.agent,
          status: opts.status,
          tag: opts.tag,
          ...(opts.excludeTag ? { excludeTag: opts.excludeTag } : {}),
          ...(opts.keepCollected ? { keepCollected: true } : {}),
          limit: opts.limit,
        };
        type PruneResult = {
          dryRun: boolean;
          matched: number;
          traceIds: string[];
          truncated: boolean;
        };
        let result: PruneResult;
        const archived: string[] = [];
        if (opts.archive && !opts.dryRun) {
          // Archive first, then delete one by one: a trace is only removed once its
          // bundle is safely on disk.
          const preview = await api.post<PruneResult>("/api/v1/traces/prune", {
            ...body,
            dryRun: true,
          });
          await mkdir(opts.archive, { recursive: true });
          const deleted: string[] = [];
          for (const traceId of preview.traceIds) {
            const bundle = await api.get<TraceExport>(
              `/api/v1/traces/${encodeURIComponent(traceId)}/export`,
            );
            const file = path.join(opts.archive, `${traceId}.shadow.json`);
            await writeFile(file, JSON.stringify(bundle, null, 2), "utf8");
            archived.push(file);
            await api.delete(`/api/v1/traces/${encodeURIComponent(traceId)}`);
            deleted.push(traceId);
          }
          result = {
            dryRun: false,
            matched: deleted.length,
            traceIds: deleted,
            truncated: preview.truncated,
          };
        } else {
          result = await api.post<PruneResult>("/api/v1/traces/prune", {
            ...body,
            dryRun: Boolean(opts.dryRun),
          });
        }
        if (opts.json) return json({ ...result, archived });
        const verb = result.dryRun ? "would delete" : "deleted";
        out(`${verb} ${result.matched} trace(s) started before ${opts.before}`);
        for (const id of result.traceIds) out(`  ${id}`);
        if (archived.length > 0) out(`archived ${archived.length} bundle(s) to ${opts.archive}`);
        if (result.truncated) {
          out(
            `more traces match; run again${result.dryRun ? "" : " to continue"} or raise --limit`,
          );
        }
      },
    );

  /** `--max-events/--max-cost/--max-duration` as a replay budget, or nothing when unset. */
  const budgetOption = (opts: {
    maxEvents?: number;
    maxCost?: number;
    maxDuration?: number;
  }): { budget?: { maxEvents?: number; maxCostUsd?: number; maxDurationMs?: number } } => {
    const budget = {
      ...(opts.maxEvents !== undefined ? { maxEvents: opts.maxEvents } : {}),
      ...(opts.maxCost !== undefined ? { maxCostUsd: opts.maxCost } : {}),
      ...(opts.maxDuration !== undefined ? { maxDurationMs: opts.maxDuration } : {}),
    };
    return Object.keys(budget).length > 0 ? { budget } : {};
  };

  /** Keys that expire within this many days are called out, so they get rotated in time. */
  const KEY_EXPIRY_WARNING_DAYS = 7;
  const daysUntil = (iso: string): number => Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000);
  const expiringSoon = (k: ApiKey): boolean =>
    !k.revokedAt &&
    k.expiresAt !== null &&
    Date.parse(k.expiresAt) > Date.now() &&
    daysUntil(k.expiresAt) <= KEY_EXPIRY_WARNING_DAYS;
  const keyState = (k: ApiKey): string => {
    if (k.revokedAt) return `revoked ${k.revokedAt}`;
    if (k.expiresAt && Date.parse(k.expiresAt) <= Date.now()) return `expired ${k.expiresAt}`;
    if (k.expiresAt && expiringSoon(k)) {
      const days = daysUntil(k.expiresAt);
      return `expires in ${days}d (${k.expiresAt})`;
    }
    return k.expiresAt ? `active until ${k.expiresAt}` : "active";
  };

  interface ProjectRow {
    id: string;
    slug: string;
    name: string;
    description: string | null;
    createdAt: string;
    updatedAt: string;
  }
  const projects = program
    .command("projects")
    .description("list and create projects (traces create them on first use too)");

  projects
    .command("list")
    .description("list projects")
    .option("--json", "print JSON instead of a table")
    .action(async (opts: { json?: boolean }) => {
      const page = await client().get<{ items: ProjectRow[] }>("/api/v1/projects");
      if (opts.json) return json(page);
      if (page.items.length === 0) return out("no projects");
      out(
        table(
          ["PROJECT", "SLUG", "NAME", "DESCRIPTION", "CREATED"],
          page.items.map((p) => [
            p.id,
            p.slug,
            p.name,
            p.description ? truncate(p.description, 60) : "-",
            p.createdAt,
          ]),
        ),
      );
    });

  projects
    .command("create")
    .description("create a project before any trace is recorded under it")
    .argument("<slug>", "lowercase letters, digits and dashes")
    .option("--name <name>", "display name (default: the slug)")
    .option("--description <text>", "what the project is for")
    .option("--json", "print the project as JSON")
    .action(async (slug: string, opts: { name?: string; description?: string; json?: boolean }) => {
      const project = await client().post<ProjectRow>("/api/v1/projects", {
        slug,
        name: opts.name ?? slug,
        ...(opts.description ? { description: opts.description } : {}),
      });
      if (opts.json) return json(project);
      out(`created project ${project.slug} (${project.id}): ${project.name}`);
    });

  const keys = program
    .command("keys")
    .description(
      "API keys with ingest, read or admin scope (needs SHADOW_API_TOKEN or an admin key)",
    );

  keys
    .command("list")
    .description("list API keys (secrets are never shown again)")
    .option("--state <state>", "only keys that are active, expired or revoked", lifecycleState)
    .option("--scope <scope>", "only keys with this scope: ingest, read or admin", keyScope)
    .option("--project <slug>", "only keys pinned to this project")
    .option("--unused <age>", "only keys not used for this long, e.g. 30d or 4w", dayCount)
    .option(
      "--expiring <age>",
      "only working keys that expire within this long, e.g. 14d or 2w",
      dayCount,
    )
    .option("--json", "print JSON instead of a table")
    .action(
      async (opts: {
        state?: string;
        scope?: string;
        project?: string;
        unused?: number;
        expiring?: number;
        json?: boolean;
      }) => {
        const filters = {
          state: opts.state,
          scope: opts.scope,
          project: opts.project,
          unusedDays: opts.unused,
          expiringDays: opts.expiring,
        };
        const page = await client().get<{ items: ApiKey[] }>("/api/v1/keys", filters);
        if (opts.json) return json(page);
        if (page.items.length === 0) {
          const filtered = Object.values(filters).some((value) => value !== undefined);
          return out(filtered ? "no API keys match" : "no API keys");
        }
        out(
          table(
            ["KEY", "NAME", "SCOPE", "PROJECT", "PREFIX", "STATE", "LAST USED", "CREATED"],
            page.items.map((k) => [
              k.id,
              k.name,
              k.scope,
              k.project ?? "any",
              `${k.prefix}…`,
              keyState(k),
              k.lastUsedAt ?? "never",
              k.createdAt,
            ]),
          ),
        );
        const soon = page.items.filter(expiringSoon);
        if (soon.length > 0) {
          out(
            `${soon.length} key(s) expire within ${KEY_EXPIRY_WARNING_DAYS} days: ${soon.map((k) => k.name).join(", ")}. Rotate them with: shadow keys rotate <name>`,
          );
        }
      },
    );

  keys
    .command("create")
    .description("create an API key; the secret is printed once")
    .argument("<name>", "key name, e.g. ci-ingest")
    .option(
      "--scope <scope>",
      "ingest | read | admin",
      (value: string) => {
        if (!["ingest", "read", "admin"].includes(value)) {
          throw new InvalidArgumentError("expected ingest, read or admin");
        }
        return value;
      },
      "ingest",
    )
    .option("--project <slug>", "pin an ingest or read key to one project")
    .option("--expires <days>", "expire the key after this many days (max 365)", positiveInt)
    .option("--json", "print JSON")
    .action(
      async (
        name: string,
        opts: { scope: string; project?: string; expires?: number; json?: boolean },
      ) => {
        const result = await client().post<{ key: ApiKey; secret: string }>("/api/v1/keys", {
          name,
          scope: opts.scope,
          ...(opts.project ? { project: opts.project } : {}),
          ...(opts.expires ? { expiresInDays: opts.expires } : {}),
        });
        if (opts.json) return json(result);
        out(result.secret);
        out(
          `created ${result.key.id} (${result.key.name}, scope ${result.key.scope}${result.key.project ? `, project ${result.key.project}` : ""}${result.key.expiresAt ? `, expires ${result.key.expiresAt}` : ""}). Store the secret now: it cannot be shown again. Use it as --token or SHADOW_TOKEN.`,
        );
      },
    );

  keys
    .command("rotate")
    .description("issue a replacement secret for a key and retire the current one")
    .argument("<nameOrId>", "key name or id")
    .option("--json", "print JSON")
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      const result = await client().post<{ key: ApiKey; secret: string; retired: ApiKey }>(
        `/api/v1/keys/${encodeURIComponent(nameOrId)}/rotate`,
        {},
      );
      if (opts.json) return json(result);
      out(result.secret);
      out(
        `rotated ${result.key.name}: new key ${result.key.id}, previous key ${result.retired.id} retired as ${result.retired.name} and no longer accepted. Store the secret now: it cannot be shown again.`,
      );
    });

  keys
    .command("revoke")
    .description("revoke an API key by name or id")
    .argument("<nameOrId>", "key name or id")
    .action(async (nameOrId: string) => {
      const key = await client().delete<ApiKey>(`/api/v1/keys/${encodeURIComponent(nameOrId)}`);
      out(`revoked ${key.name} (${key.id})`);
    });

  program
    .command("pricing")
    .description("show the model price table the API uses to estimate costs")
    .option("--provider <name>", "only this provider")
    .option("--json", "print JSON")
    .action(async (opts: { provider?: string; json?: boolean }) => {
      const pricing = await client().get<{
        version: string;
        items: {
          provider: string;
          model: string;
          inputPerMillion: number;
          outputPerMillion: number;
          cachedInputPerMillion?: number;
          currency: string;
          version: string;
        }[];
      }>("/api/v1/pricing");
      const items = opts.provider
        ? pricing.items.filter((p) => p.provider === opts.provider)
        : pricing.items;
      if (opts.json) return json({ ...pricing, items });
      if (items.length === 0) return out("no prices");
      out(
        table(
          ["PROVIDER", "MODEL", "INPUT / M", "OUTPUT / M", "CACHED / M", "CURRENCY", "VERSION"],
          items.map((p) => [
            p.provider,
            p.model,
            String(p.inputPerMillion),
            String(p.outputPerMillion),
            p.cachedInputPerMillion === undefined ? "-" : String(p.cachedInputPerMillion),
            p.currency,
            p.version,
          ]),
        ),
      );
      out(
        `${items.length} model(s); prices are estimates, not invoices (table ${pricing.version})`,
      );
    });

  const collections = program
    .command("collections")
    .description("named groups of traces: incidents, experiments, review queues");

  collections
    .command("list")
    .description("list collections")
    .option("--trace <traceId>", "only collections containing this trace")
    .option("--json", "print JSON instead of a table")
    .action(async (opts: { trace?: string; json?: boolean }) => {
      const page = await client().get<{ items: Collection[] }>("/api/v1/collections", {
        traceId: opts.trace,
      });
      if (opts.json) return json(page);
      if (page.items.length === 0) return out("no collections");
      out(
        table(
          ["COLLECTION", "NAME", "TRACES", "FAILED", "EST. COST", "UPDATED", "DESCRIPTION"],
          page.items.map((c) => [
            c.id,
            c.name,
            String(c.traceCount),
            String(c.stats.failed),
            money(c.stats.totalEstimatedCost),
            c.updatedAt,
            truncate(c.description ?? "", 50),
          ]),
        ),
      );
    });

  collections
    .command("show")
    .description("a collection's totals and the traces it holds")
    .argument("<nameOrId>", "collection name or id")
    .option("--limit <n>", "maximum traces to list", positiveInt, 25)
    .option("--json", "print JSON")
    .action(async (nameOrId: string, opts: { limit: number; json?: boolean }) => {
      const api = client();
      const collection = await api.get<Collection>(
        `/api/v1/collections/${encodeURIComponent(nameOrId)}`,
      );
      const page = await api.get<Page<TraceSummary>>("/api/v1/traces", {
        collection: collection.name,
        limit: opts.limit,
      });
      if (opts.json) return json({ collection, traces: page });
      const s = collection.stats;
      out(
        `${collection.name} (${collection.id}): ${collection.traceCount} trace(s); ${s.completed} completed, ${s.failed} failed, ${s.running} running; ${money(s.totalEstimatedCost)}; ${s.totalTokens} tokens`,
      );
      if (collection.description) out(`  ${collection.description}`);
      if (page.items.length === 0) return out("no traces");
      out(
        table(
          ["TRACE", "AGENT", "NAME", "STATUS", "STARTED", "DURATION", "EST. COST"],
          page.items.map((t) => [
            t.id,
            t.agentSlug,
            truncate(t.name, 40),
            t.status,
            t.startedAt,
            duration(t.durationMs),
            money(t.metrics.totalEstimatedCost, t.metrics.currency),
          ]),
        ),
      );
      if (page.nextCursor) out("more traces in this collection; raise --limit");
    });

  collections
    .command("compare")
    .description("two collections' totals side by side, such as two experiments")
    .argument("<nameOrId>", "collection name or id")
    .argument("<otherNameOrId>", "the collection to compare against")
    .option("--json", "print JSON")
    .action(async (left: string, right: string, opts: { json?: boolean }) => {
      const api = client();
      const [a, b] = await Promise.all([
        api.get<Collection>(`/api/v1/collections/${encodeURIComponent(left)}`),
        api.get<Collection>(`/api/v1/collections/${encodeURIComponent(right)}`),
      ]);
      if (opts.json) return json({ left: a, right: b });
      const finished = (c: Collection) => c.stats.completed + c.stats.failed;
      const failureRate = (c: Collection) =>
        finished(c) === 0 ? null : c.stats.failed / finished(c);
      const avgCost = (c: Collection) =>
        c.traceCount === 0 ? 0 : c.stats.totalEstimatedCost / c.traceCount;
      const rate = (value: number | null) =>
        value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
      out(`${a.name} vs ${b.name} (change is ${a.name} relative to ${b.name})`);
      out(
        table(
          ["METRIC", a.name, b.name, "CHANGE"],
          [
            [
              "traces",
              String(a.traceCount),
              String(b.traceCount),
              relativeChange(a.traceCount, b.traceCount),
            ],
            [
              "completed",
              String(a.stats.completed),
              String(b.stats.completed),
              relativeChange(a.stats.completed, b.stats.completed),
            ],
            [
              "failed",
              String(a.stats.failed),
              String(b.stats.failed),
              relativeChange(a.stats.failed, b.stats.failed),
            ],
            ["failure rate", rate(failureRate(a)), rate(failureRate(b)), "-"],
            ["running", String(a.stats.running), String(b.stats.running), "-"],
            [
              "est. cost",
              money(a.stats.totalEstimatedCost),
              money(b.stats.totalEstimatedCost),
              relativeChange(a.stats.totalEstimatedCost, b.stats.totalEstimatedCost),
            ],
            [
              "avg cost / trace",
              money(avgCost(a)),
              money(avgCost(b)),
              relativeChange(avgCost(a), avgCost(b)),
            ],
            [
              "tokens",
              String(a.stats.totalTokens),
              String(b.stats.totalTokens),
              relativeChange(a.stats.totalTokens, b.stats.totalTokens),
            ],
          ],
        ),
      );
    });

  collections
    .command("create")
    .description("create a collection, optionally with traces")
    .argument("<name>", "collection name")
    .argument("[traceId...]", "traces to add")
    .option("--description <text>", "what the collection is for")
    .option("--json", "print JSON")
    .action(
      async (name: string, traceIds: string[], opts: { description?: string; json?: boolean }) => {
        const result = await client().post<CollectionChange>("/api/v1/collections", {
          name,
          traceIds,
          ...(opts.description ? { description: opts.description } : {}),
        });
        if (opts.json) return json(result);
        out(
          `created ${result.collection.name} (${result.collection.id}) with ${result.collection.traceCount} trace(s)`,
        );
        if (result.missing.length > 0) out(`not found: ${result.missing.join(", ")}`);
      },
    );

  collections
    .command("add")
    .description(
      "add traces to a collection by id or by the same filters as `traces list` (the newest 500 matches); the collection is created when it does not exist",
    )
    .argument("<collection>", "collection name or id")
    .argument("[traceId...]", "trace ids")
    .option("--project <slug>", "traces in this project")
    .option("--agent <slug>", "traces of this agent")
    .option("--status <status>", "running | completed | failed")
    .option(
      "--outcome <kind>",
      "outcome kind such as policy_violation; none for traces without an outcome",
    )
    .option("--tag <tag>", "traces carrying this tag")
    .option("--tool <name>", "traces that called a tool")
    .option("--tool-error <name>", "traces in which a tool raised an error")
    .option("-q, --query <text>", "free-text search")
    .option("--from <cutoff>", "started at or after (ISO timestamp or age such as 7d)", cutoff)
    .option("--to <cutoff>", "started at or before (ISO timestamp or age such as 1h)", cutoff)
    .option("--min-cost <amount>", "estimated cost at least this much", nonNegative)
    .option("--min-duration <ms>", "duration at least this many milliseconds", nonNegative)
    .option("--collection <name>", "traces already in this collection")
    .option(
      "--meta <key=value>",
      "metadata entry to match exactly; a bare key matches its presence",
    )
    .option(
      "--limit <n>",
      "add at most this many of the traces the filters match, newest first (1-500)",
      positiveInt,
    )
    .option("--json", "print JSON")
    .action(
      async (
        collection: string,
        traceIds: string[],
        opts: {
          project?: string;
          agent?: string;
          status?: string;
          outcome?: string;
          tag?: string;
          tool?: string;
          toolError?: string;
          query?: string;
          from?: string;
          to?: string;
          minCost?: number;
          minDuration?: number;
          collection?: string;
          meta?: string;
          limit?: number;
          json?: boolean;
        },
      ) => {
        const selection: Record<string, string | number> = {};
        if (opts.project) selection.project = opts.project;
        if (opts.agent) selection.agent = opts.agent;
        if (opts.status) selection.status = opts.status;
        if (opts.outcome) selection.outcome = opts.outcome;
        if (opts.tag) selection.tag = opts.tag;
        if (opts.tool) selection.tool = opts.tool;
        if (opts.toolError) selection.toolError = opts.toolError;
        if (opts.query) selection.q = opts.query;
        if (opts.from) selection.from = opts.from;
        if (opts.to) selection.to = opts.to;
        if (opts.minCost !== undefined) selection.minCost = opts.minCost;
        if (opts.minDuration !== undefined) selection.minDurationMs = opts.minDuration;
        if (opts.collection) selection.collection = opts.collection;
        if (opts.meta) selection.meta = opts.meta;
        const hasSelection = Object.keys(selection).length > 0;
        if (traceIds.length === 0 && !hasSelection) {
          throw new CliError(
            "give trace ids, filters such as --agent or --status, or both",
            EXIT.usage,
          );
        }
        selectionLimit(opts.limit, hasSelection);
        const body = {
          traceIds,
          ...(hasSelection ? { query: selection } : {}),
          ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        };
        const api = client();
        const path = `/api/v1/collections/${encodeURIComponent(collection)}/traces`;
        type Added = CollectionChange & { matched?: number; truncated?: boolean };
        let result: Added;
        try {
          result = await api.post<Added>(path, body);
        } catch (error) {
          if (!(error instanceof CliError && error.status === 404)) throw error;
          await api.post<CollectionChange>("/api/v1/collections", { name: collection });
          result = await api.post<Added>(path, body);
        }
        warnIfSelectionCut(result, opts.limit);
        if (opts.json) return json(result);
        out(
          `added ${result.added.length} trace(s)${hasSelection ? ` (${result.matched ?? 0} matched the filters)` : ""} to ${result.collection.name}; it now holds ${result.collection.traceCount}`,
        );
        if (result.missing.length > 0) out(`not found: ${result.missing.join(", ")}`);
      },
    );

  collections
    .command("export")
    .description(
      "export every trace of a collection as bundles: one .json per trace into a directory, or newline-delimited JSON",
    )
    .argument("<collection>", "collection name or id")
    .option("-o, --out <path>", "directory for one <traceId>.json per trace, or a .ndjson file")
    .action(async (collection: string, opts: { out?: string }) => {
      const { bytes } = await client().download(
        `/api/v1/collections/${encodeURIComponent(collection)}/export`,
        {},
        "application/x-ndjson",
      );
      const text = new TextDecoder().decode(bytes);
      const lines = text.split("\n").filter((l) => l.length > 0);
      if (!opts.out) return out(text.replace(/\n$/, ""));
      if (opts.out.endsWith(".ndjson")) {
        await writeFile(opts.out, text, "utf8");
        return out(`wrote ${lines.length} bundle(s) of ${collection} to ${opts.out}`);
      }
      await mkdir(opts.out, { recursive: true });
      for (const line of lines) {
        const bundle = JSON.parse(line) as { trace: { id: string } };
        await writeFile(path.join(opts.out, `${bundle.trace.id}.json`), line, "utf8");
      }
      out(
        `wrote ${lines.length} bundle(s) of ${collection} to ${opts.out}; load them elsewhere with: shadow traces import ${opts.out}`,
      );
    });

  collections
    .command("remove")
    .description("remove traces from a collection (the traces themselves are kept)")
    .argument("<collection>", "collection name or id")
    .argument("<traceId...>", "trace ids")
    .action(async (collection: string, traceIds: string[]) => {
      const api = client();
      for (const traceId of traceIds) {
        await api.delete(
          `/api/v1/collections/${encodeURIComponent(collection)}/traces/${encodeURIComponent(traceId)}`,
        );
      }
      out(`removed ${traceIds.length} trace(s) from ${collection}`);
    });

  collections
    .command("delete")
    .description("delete a collection (its traces are kept)")
    .argument("<collection>", "collection name or id")
    .action(async (collection: string) => {
      await client().delete(`/api/v1/collections/${encodeURIComponent(collection)}`);
      out(`deleted collection ${collection}`);
    });

  const webhook = program
    .command("webhook")
    .description("the API's outgoing webhook (configured with SHADOW_WEBHOOK_URL)");

  webhook
    .command("test")
    .description("send a test notification to the configured webhook and report the delivery")
    .option("--json", "print JSON")
    .action(async (opts: { json?: boolean }) => {
      const probe = await client().post<{
        delivered: boolean;
        status: number | null;
        error: string | null;
        format: string;
        durationMs: number;
      }>("/api/v1/webhook/test", {});
      if (opts.json) return json(probe);
      if (probe.delivered) {
        out(
          `delivered as ${probe.format}: the receiver answered ${probe.status} in ${probe.durationMs}ms`,
        );
        return;
      }
      throw new CliError(
        `not delivered (${probe.format}): ${probe.error ?? "unknown error"}`,
        EXIT.error,
      );
    });

  const alerts = program
    .command("alerts")
    .description(
      "threshold alerts on failure rate, policy violations, tool errors, cost and latency",
    );

  alerts
    .command("list")
    .description("list alert rules with their current state")
    .option("--json", "print JSON instead of a table")
    .action(async (opts: { json?: boolean }) => {
      const page = await client().get<{ items: AlertRule[] }>("/api/v1/alerts/rules");
      if (opts.json) return json(page);
      if (page.items.length === 0) return out("no alert rules");
      out(alertTable(page.items));
    });

  alerts
    .command("add")
    .description("create an alert rule; it fires while the metric is at or above the threshold")
    .argument("<name>", "rule name")
    .requiredOption(
      "--metric <metric>",
      "failure_rate | policy_violations | tool_errors | total_cost | avg_cost | p95_duration_ms",
    )
    .requiredOption(
      "--threshold <n>",
      "fire at or above this value; with --baseline, at or above this multiple of the baseline",
      nonNegative,
    )
    .option(
      "--baseline",
      "compare against the metric's own recent baseline instead of a fixed value",
    )
    .option(
      "--baseline-windows <n>",
      "how many preceding windows form the baseline",
      positiveInt,
      7,
    )
    .option("--agent <slug>", "only this agent's traces")
    .option("--project <slug>", "only this project's traces")
    .option("--tag <tag>", "only traces carrying this tag (such as prod)")
    .option(
      "--tool <name>",
      "only traces that called this tool; tool_errors then counts its errors only",
    )
    .option("--window <age>", "look-back window such as 30m, 6h or 7d", "1h")
    .option("--min-traces <n>", "traces needed in the window before it can fire", positiveInt, 1)
    .option(
      "--keep-firing <age>",
      "once fired, stay firing for at least this long (such as 30m or 2h) so a flapping metric raises one alert",
    )
    .option("--dry-run", "measure the rule against recorded traces now instead of creating it")
    .option("--json", "print JSON")
    .action(
      async (
        name: string,
        opts: {
          metric: string;
          threshold: number;
          baseline?: boolean;
          baselineWindows: number;
          agent?: string;
          project?: string;
          tag?: string;
          tool?: string;
          window: string;
          minTraces: number;
          keepFiring?: string;
          dryRun?: boolean;
          json?: boolean;
        },
      ) => {
        const body = {
          name,
          metric: opts.metric,
          threshold: opts.threshold,
          ...(opts.baseline ? { mode: "baseline", baselineWindows: opts.baselineWindows } : {}),
          agent: opts.agent,
          project: opts.project,
          tag: opts.tag,
          tool: opts.tool,
          windowMinutes: windowMinutes(opts.window),
          minTraces: opts.minTraces,
          ...(opts.keepFiring !== undefined
            ? { keepFiringMinutes: ageMinutes(opts.keepFiring, "--keep-firing", 0, 10_080) }
            : {}),
        };
        if (opts.dryRun) {
          const preview = await client().post<{
            value: number | null;
            baseline: number | null;
            traces: number;
            limit: number | null;
            wouldFire: boolean;
          }>("/api/v1/alerts/preview", body);
          if (opts.json) return json(preview);
          const value = preview.value === null ? "no data" : String(preview.value);
          const limit = preview.limit === null ? "no baseline yet" : String(preview.limit);
          out(
            `${name}: ${opts.metric} is ${value} over ${body.windowMinutes}m (${preview.traces} traces); limit ${limit}${preview.baseline !== null ? `, baseline ${preview.baseline}` : ""}; would ${preview.wouldFire ? "fire" : "stay ok"}`,
          );
          return;
        }
        const rule = await client().post<AlertRule>("/api/v1/alerts/rules", body);
        if (opts.json) return json(rule);
        const hold = rule.keepFiringMinutes > 0 ? `, held for ${rule.keepFiringMinutes}m` : "";
        out(
          rule.mode === "baseline"
            ? `created ${rule.id}: ${rule.name} fires when ${rule.metric} over ${rule.windowMinutes}m >= ${rule.threshold}x its baseline (previous ${rule.baselineWindows} windows)${hold}`
            : `created ${rule.id}: ${rule.name} fires when ${rule.metric} >= ${rule.threshold} over ${rule.windowMinutes}m${hold}`,
        );
      },
    );

  /** The id behind a rule name (ids pass through), or a not-found error. */
  const alertRuleId = async (api: ApiClient, nameOrId: string): Promise<string> => {
    if (nameOrId.startsWith("alr_")) return nameOrId;
    const page = await api.get<{ items: AlertRule[] }>("/api/v1/alerts/rules");
    const match = page.items.find((r) => r.name === nameOrId);
    if (!match) throw new CliError(`no alert rule named '${nameOrId}'`, EXIT.notFound);
    return match.id;
  };

  alerts
    .command("remove")
    .description("delete an alert rule by name or id")
    .argument("<nameOrId>", "rule name or id")
    .action(async (nameOrId: string) => {
      const api = client();
      const id = await alertRuleId(api, nameOrId);
      await api.delete(`/api/v1/alerts/rules/${encodeURIComponent(id)}`);
      out(`deleted alert rule ${nameOrId}`);
    });

  alerts
    .command("pause")
    .description("stop evaluating a rule (a firing rule resolves) until it is resumed")
    .argument("<nameOrId>", "rule name or id")
    .option("--json", "print the updated rule as JSON")
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      const api = client();
      const id = await alertRuleId(api, nameOrId);
      const rule = await api.patch<AlertRule>(`/api/v1/alerts/rules/${encodeURIComponent(id)}`, {
        enabled: false,
      });
      if (opts.json) return json(rule);
      out(`paused alert rule ${rule.name}; resume it with: shadow alerts resume '${rule.name}'`);
    });

  alerts
    .command("resume")
    .description("evaluate a paused rule again; it starts from ok")
    .argument("<nameOrId>", "rule name or id")
    .option("--json", "print the updated rule as JSON")
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      const api = client();
      const id = await alertRuleId(api, nameOrId);
      const rule = await api.patch<AlertRule>(`/api/v1/alerts/rules/${encodeURIComponent(id)}`, {
        enabled: true,
      });
      if (opts.json) return json(rule);
      out(`resumed alert rule ${rule.name}; it is evaluated every interval again`);
    });

  alerts
    .command("history")
    .description("when rules fired and resolved, newest first (from the audit log)")
    .option("--rule <nameOrId>", "only this rule")
    .option("--from <cutoff>", "at or after (ISO timestamp or age such as 7d)", cutoff)
    .option("--to <cutoff>", "at or before (ISO timestamp or age such as 1h)", cutoff)
    .option("--limit <n>", "maximum entries to fetch", positiveInt, 50)
    .option("--json", "print JSON")
    .action(
      async (opts: {
        rule?: string;
        from?: string;
        to?: string;
        limit: number;
        json?: boolean;
      }) => {
        const api = client();
        // One rule's entries are asked for by its id, so --limit counts that rule's transitions
        // and not everyone's. A name is looked up among the rules that exist; the name of a
        // deleted rule is matched against the name its entries carry.
        let ruleId: string | undefined;
        if (opts.rule?.startsWith("alr_")) {
          ruleId = opts.rule;
        } else if (opts.rule) {
          const rules = await api.get<{ items: AlertRule[] }>("/api/v1/alerts/rules");
          ruleId = rules.items.find((r) => r.name === opts.rule)?.id;
        }
        const page = await api.get<{ items: AuditEntry[]; nextCursor: string | null }>(
          "/api/v1/audit",
          {
            actor: "system:alerts",
            targetType: ruleId ? "alert" : undefined,
            targetId: ruleId,
            from: opts.from,
            to: opts.to,
            limit: opts.limit,
          },
        );
        const items = page.items.filter(
          (e) =>
            (e.action === "alert.fired" || e.action === "alert.resolved") &&
            (!opts.rule || (ruleId ? e.targetId === ruleId : e.details.name === opts.rule)),
        );
        if (opts.json) return json({ items, nextCursor: page.nextCursor });
        if (items.length === 0) return out("no alert transitions recorded");
        const text = (metric: unknown, value: unknown): string => {
          if (typeof value !== "number") return "-";
          const m = String(metric);
          if (m.endsWith("_rate")) return `${(value * 100).toFixed(1)}%`;
          if (m.endsWith("_ms")) return duration(value);
          if (m.includes("cost")) return money(value);
          return String(value);
        };
        out(
          table(
            ["AT", "RULE", "EVENT", "METRIC", "VALUE", "THRESHOLD", "BASELINE", "TRACES", "SCOPE"],
            items.map((e) => {
              const d = e.details;
              const scope = [
                d.project !== undefined ? String(d.project) : undefined,
                d.agent !== undefined ? String(d.agent) : undefined,
                d.tag !== undefined ? `#${String(d.tag)}` : undefined,
                d.tool !== undefined ? `tool:${String(d.tool)}` : undefined,
              ].filter((s): s is string => s !== undefined);
              return [
                e.at,
                String(d.name ?? e.targetId),
                e.action === "alert.fired" ? "fired" : "resolved",
                String(d.metric ?? "-"),
                text(d.metric, d.value),
                text(d.metric, d.threshold),
                text(d.metric, d.baseline),
                typeof d.traces === "number" ? String(d.traces) : "-",
                scope.join(" ") || "all agents",
              ];
            }),
          ),
        );
        if (page.nextCursor) out("(older transitions exist; raise --limit to see them)");
      },
    );

  alerts
    .command("check")
    .description("evaluate every rule now; exits 1 when any rule is firing (useful in CI)")
    .option("--json", "print JSON")
    .action(async (opts: { json?: boolean }) => {
      const result = await client().post<{
        items: { rule: AlertRule; transition: "fired" | "resolved" | "none" }[];
      }>("/api/v1/alerts/evaluate", {});
      const firing = result.items.filter((e) => e.rule.state === "firing");
      if (opts.json) json(result);
      else if (result.items.length === 0) out("no enabled alert rules");
      else {
        out(alertTable(result.items.map((e) => e.rule)));
        out(`${firing.length} of ${result.items.length} rule(s) firing`);
      }
      if (firing.length > 0) {
        throw new CliError(`firing: ${firing.map((e) => e.rule.name).join(", ")}`, EXIT.error);
      }
    });

  program
    .command("trend")
    .description("one agent's traces, failures, latency or cost per day or hour (UTC)")
    .argument("<agent>", "agent slug")
    .option("--project <slug>", "only this project")
    .option("--collection <name>", "only the agent's traces in this collection")
    .option(
      "--bucket <bucket>",
      "day | hour",
      (value: string) => {
        if (value !== "day" && value !== "hour")
          throw new InvalidArgumentError("expected day or hour");
        return value;
      },
      "day",
    )
    .option(
      "--metric <metric>",
      "traces | failed | policyViolations | p95DurationMs | totalEstimatedCost | totalTokens",
      (value: string) => {
        if (!TREND_METRIC_KEYS.includes(value as TrendMetricKey)) {
          throw new InvalidArgumentError(`expected one of ${TREND_METRIC_KEYS.join(", ")}`);
        }
        return value;
      },
      "traces",
    )
    .option("--from <cutoff>", "start of the window (ISO timestamp or age such as 7d)", cutoff)
    .option("--to <cutoff>", "end of the window (default: now)", cutoff)
    .option("--json", "print JSON")
    .option("--csv", "print every bucket with all its metrics as CSV (for spreadsheets)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout (implies --csv)")
    .action(
      async (
        agent: string,
        opts: {
          project?: string;
          collection?: string;
          bucket: string;
          metric: TrendMetricKey;
          from?: string;
          to?: string;
          json?: boolean;
          csv?: boolean;
          out?: string;
        },
      ) => {
        const endpoint = `/api/v1/stats/agents/${encodeURIComponent(agent)}/timeseries`;
        const range = {
          bucket: opts.bucket,
          project: opts.project,
          collection: opts.collection,
          from: opts.from,
          to: opts.to,
        };
        if (opts.csv || opts.out) return usageCsv(endpoint, range, opts.out);
        const trend = await client().get<CliTrend>(endpoint, range);
        if (opts.json) return json(trend);
        const values = trend.points.map((p) => p[opts.metric] ?? 0);
        out(`${agent} ${opts.metric} per ${trend.bucket}, ${trend.from} to ${trend.to}`);
        out(sparkline(values));
        const busy = trend.points.filter((p) => p.traces > 0);
        if (busy.length === 0) return out("no traces in this window");
        out(
          table(
            ["BUCKET", opts.metric.toUpperCase(), "TRACES", "FAILED"],
            busy.map((p) => [
              p.start,
              opts.metric === "totalEstimatedCost"
                ? money(p.totalEstimatedCost)
                : opts.metric === "p95DurationMs"
                  ? duration(p.p95DurationMs)
                  : String(p[opts.metric] ?? "-"),
              String(p.traces),
              String(p.failed),
            ]),
          ),
        );
      },
    );

  program
    .command("agents")
    .description("per-agent volume, failures, policy violations, latency, cost and tokens")
    .option("--project <slug>", "only this project")
    .option("--collection <name>", "only traces in this collection")
    .option(
      "--from <cutoff>",
      "traces started at or after (ISO timestamp or age such as 7d)",
      cutoff,
    )
    .option("--to <cutoff>", "traces started at or before", cutoff)
    .option("--json", "print JSON")
    .option("--csv", "print the rows as CSV (for spreadsheets)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout (implies --csv)")
    .action(
      async (opts: {
        project?: string;
        collection?: string;
        from?: string;
        to?: string;
        json?: boolean;
        csv?: boolean;
        out?: string;
      }) => {
        const filters = {
          project: opts.project,
          collection: opts.collection,
          from: opts.from,
          to: opts.to,
        };
        if (opts.csv || opts.out) return usageCsv("/api/v1/stats/agents", filters, opts.out);
        const stats = await client().get<{
          items: {
            agentSlug: string;
            projectSlug: string;
            traces: number;
            failed: number;
            policyViolations: number;
            toolErrors: number;
            avgDurationMs: number | null;
            p95DurationMs: number | null;
            totalEstimatedCost: number;
            totalTokens: number;
            lastStartedAt: string | null;
          }[];
        }>("/api/v1/stats/agents", filters);
        if (opts.json) return json(stats);
        if (stats.items.length === 0) return out("no traces in range");
        out(
          table(
            [
              "AGENT",
              "PROJECT",
              "TRACES",
              "FAILED",
              "POLICY VIOL.",
              "TOOL ERR",
              "AVG",
              "P95",
              "EST. COST",
              "TOKENS",
              "LAST RUN",
            ],
            stats.items.map((a) => [
              a.agentSlug,
              a.projectSlug,
              String(a.traces),
              String(a.failed),
              String(a.policyViolations),
              String(a.toolErrors),
              duration(a.avgDurationMs),
              duration(a.p95DurationMs),
              money(a.totalEstimatedCost),
              String(a.totalTokens),
              a.lastStartedAt ?? "-",
            ]),
          ),
        );
      },
    );

  program
    .command("models")
    .description("usage per model: calls, traces, tokens and estimated cost, most expensive first")
    .option("--project <slug>", "only this project")
    .option("--agent <slug>", "only this agent")
    .option("--collection <name>", "only traces in this collection")
    .option("--status <status>", "only traces in this state: running | completed | failed")
    .option(
      "--outcome <kind>",
      "only traces that ended with this outcome kind, e.g. policy_violation (none: no outcome)",
    )
    .option(
      "--from <cutoff>",
      "traces started at or after (ISO timestamp or age such as 7d)",
      cutoff,
    )
    .option("--to <cutoff>", "traces started at or before", cutoff)
    .option("--json", "print JSON")
    .option("--csv", "print the rows as CSV (for spreadsheets)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout (implies --csv)")
    .action(
      async (opts: {
        project?: string;
        agent?: string;
        collection?: string;
        status?: string;
        outcome?: string;
        from?: string;
        to?: string;
        json?: boolean;
        csv?: boolean;
        out?: string;
      }) => {
        const filters = {
          project: opts.project,
          agent: opts.agent,
          collection: opts.collection,
          status: opts.status,
          outcome: opts.outcome,
          from: opts.from,
          to: opts.to,
        };
        if (opts.csv || opts.out) return usageCsv("/api/v1/stats/models", filters, opts.out);
        const stats = await client().get<{
          items: {
            provider: string;
            model: string;
            calls: number;
            traces: number;
            inputTokens: number;
            outputTokens: number;
            totalTokens: number;
            estimatedCost: number;
            pricedCalls: number;
            lastUsedAt: string | null;
          }[];
        }>("/api/v1/stats/models", filters);
        if (opts.json) return json(stats);
        if (stats.items.length === 0) return out("no model calls in range");
        out(
          table(
            [
              "PROVIDER",
              "MODEL",
              "CALLS",
              "TRACES",
              "INPUT",
              "OUTPUT",
              "TOKENS",
              "EST. COST",
              "PRICED",
              "LAST USED",
            ],
            stats.items.map((m) => [
              m.provider,
              m.model,
              String(m.calls),
              String(m.traces),
              String(m.inputTokens),
              String(m.outputTokens),
              String(m.totalTokens),
              money(m.estimatedCost),
              m.pricedCalls === m.calls ? "all" : `${m.pricedCalls}/${m.calls}`,
              m.lastUsedAt ?? "-",
            ]),
          ),
        );
        const unpriced = stats.items.filter((m) => m.pricedCalls < m.calls);
        if (unpriced.length > 0) {
          out(
            `${unpriced.length} model(s) have calls without a cost estimate; add their prices with SHADOW_PRICING_FILE (see shadow pricing)`,
          );
        }
      },
    );

  program
    .command("overview")
    .description("totals for a period next to the period before it, plus the busiest agents")
    .option("--days <n>", "window length in days (1 to 90)", positiveInt, 14)
    .option(
      "--to <cutoff>",
      "end of the window (ISO timestamp or age such as 1d; default now)",
      cutoff,
    )
    .option("--project <slug>", "only this project")
    .option("--collection <name>", "only traces in this collection")
    .option("--json", "print JSON")
    .action(
      async (opts: {
        days: number;
        to?: string;
        project?: string;
        collection?: string;
        json?: boolean;
      }) => {
        interface Totals {
          traces: number;
          completed: number;
          failed: number;
          running: number;
          failureRate: number | null;
          policyViolations: number;
          toolErrors: number;
          totalEstimatedCost: number;
          totalTokens: number;
          p95DurationMs: number | null;
          agents: number;
        }
        const overview = await client().get<{
          from: string;
          to: string;
          previousFrom: string;
          totals: Totals;
          previous: Totals;
          topAgents: {
            agentSlug: string;
            projectSlug: string;
            traces: number;
            failed: number;
            totalEstimatedCost: number;
          }[];
        }>("/api/v1/stats/overview", {
          days: opts.days,
          to: opts.to,
          project: opts.project,
          collection: opts.collection,
        });
        if (opts.json) return json(overview);
        const change = (current: number, previous: number): string => {
          if (previous === 0) return current === 0 ? "0.0%" : "new";
          return percent((current - previous) / previous);
        };
        const rate = (value: number | null): string =>
          value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
        const { totals, previous } = overview;
        out(
          `overview ${overview.from} to ${overview.to} (${opts.days} day${opts.days === 1 ? "" : "s"}${opts.project ? `, project ${opts.project}` : ""}${opts.collection ? `, collection ${opts.collection}` : ""}); previous period from ${overview.previousFrom}`,
        );
        const rows: [string, string, string, string][] = [
          [
            "traces",
            String(totals.traces),
            String(previous.traces),
            change(totals.traces, previous.traces),
          ],
          [
            "completed",
            String(totals.completed),
            String(previous.completed),
            change(totals.completed, previous.completed),
          ],
          [
            "failed",
            String(totals.failed),
            String(previous.failed),
            change(totals.failed, previous.failed),
          ],
          ["running", String(totals.running), String(previous.running), "-"],
          ["failure rate", rate(totals.failureRate), rate(previous.failureRate), "-"],
          [
            "policy violations",
            String(totals.policyViolations),
            String(previous.policyViolations),
            change(totals.policyViolations, previous.policyViolations),
          ],
          [
            "tool errors",
            String(totals.toolErrors),
            String(previous.toolErrors),
            change(totals.toolErrors, previous.toolErrors),
          ],
          [
            "est. cost",
            money(totals.totalEstimatedCost),
            money(previous.totalEstimatedCost),
            change(totals.totalEstimatedCost, previous.totalEstimatedCost),
          ],
          [
            "tokens",
            String(totals.totalTokens),
            String(previous.totalTokens),
            change(totals.totalTokens, previous.totalTokens),
          ],
          ["p95 duration", duration(totals.p95DurationMs), duration(previous.p95DurationMs), "-"],
          ["agents", String(totals.agents), String(previous.agents), "-"],
        ];
        out(table(["METRIC", "VALUE", "PREVIOUS", "CHANGE"], rows));
        if (overview.topAgents.length > 0) {
          out("busiest agents:");
          out(
            table(
              ["AGENT", "PROJECT", "TRACES", "FAILED", "EST. COST"],
              overview.topAgents.map((a) => [
                a.agentSlug,
                a.projectSlug,
                String(a.traces),
                String(a.failed),
                money(a.totalEstimatedCost),
              ]),
            ),
          );
        }
      },
    );

  program
    .command("tools")
    .description("usage per tool: calls, traces, errors, blocked calls and latency, busiest first")
    .option("--project <slug>", "only this project")
    .option("--agent <slug>", "only this agent")
    .option("--collection <name>", "only traces in this collection")
    .option("--status <status>", "only traces in this state: running | completed | failed")
    .option(
      "--outcome <kind>",
      "only traces that ended with this outcome kind, e.g. policy_violation (none: no outcome)",
    )
    .option(
      "--from <cutoff>",
      "traces started at or after (ISO timestamp or age such as 7d)",
      cutoff,
    )
    .option("--to <cutoff>", "traces started at or before", cutoff)
    .option("--json", "print JSON")
    .option("--csv", "print the rows as CSV (for spreadsheets)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout (implies --csv)")
    .action(
      async (opts: {
        project?: string;
        agent?: string;
        collection?: string;
        status?: string;
        outcome?: string;
        from?: string;
        to?: string;
        json?: boolean;
        csv?: boolean;
        out?: string;
      }) => {
        const filters = {
          project: opts.project,
          agent: opts.agent,
          collection: opts.collection,
          status: opts.status,
          outcome: opts.outcome,
          from: opts.from,
          to: opts.to,
        };
        if (opts.csv || opts.out) return usageCsv("/api/v1/stats/tools", filters, opts.out);
        const stats = await client().get<{
          items: {
            tool: string;
            calls: number;
            traces: number;
            errors: number;
            blocked: number;
            errorRate: number;
            avgDurationMs: number | null;
            p95DurationMs: number | null;
            estimatedCost: number;
            lastUsedAt: string | null;
          }[];
        }>("/api/v1/stats/tools", filters);
        if (opts.json) return json(stats);
        if (stats.items.length === 0) return out("no tool calls in range");
        out(
          table(
            ["TOOL", "CALLS", "TRACES", "ERRORS", "BLOCKED", "AVG", "P95", "LAST USED"],
            stats.items.map((t) => [
              t.tool,
              String(t.calls),
              String(t.traces),
              t.errors === 0 ? "0" : `${t.errors} (${(t.errorRate * 100).toFixed(1)}%)`,
              String(t.blocked),
              duration(t.avgDurationMs),
              duration(t.p95DurationMs),
              t.lastUsedAt ?? "-",
            ]),
          ),
        );
        const failing = stats.items.filter((t) => t.errors > 0);
        if (failing.length > 0) {
          out(
            `${failing.length} tool(s) had errors; see the runs with: shadow traces list --tool-error <name>`,
          );
        }
      },
    );

  const importers = program
    .command("import")
    .description("import conversation logs recorded outside Shadow");

  const conversationImporter = (
    source: "anthropic" | "openai",
    description: string,
    defaults: { project: string; agent: string },
  ) =>
    importers
      .command(source)
      .description(description)
      .argument(
        "<file>",
        "JSON file: a messages array, or an object with messages plus system, tools, model, responses",
      )
      .option("--project <slug>", `project (default: the file's, or ${defaults.project})`)
      .option("--agent <slug>", `agent (default: the file's, or ${defaults.agent})`)
      .option("--name <name>", "trace name (default: the first user message)")
      .option("--model <id>", "model id, when the file does not say")
      .option(
        "--tag <tag>",
        "tag to add (repeatable)",
        (value: string, previous: string[] = []) => [...previous, value],
      )
      .option("--json", "print JSON")
      .action(
        async (
          file: string,
          opts: {
            project?: string;
            agent?: string;
            name?: string;
            model?: string;
            tag?: string[];
            json?: boolean;
          },
        ) => {
          let raw: unknown;
          try {
            raw = JSON.parse(await readFile(file, "utf8"));
          } catch (error) {
            throw new CliError(
              `could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
              EXIT.usage,
            );
          }
          const base: Record<string, unknown> = Array.isArray(raw)
            ? { messages: raw }
            : raw !== null && typeof raw === "object"
              ? { ...(raw as Record<string, unknown>) }
              : {};
          if (!Array.isArray(base.messages)) {
            throw new CliError(`${file} has no messages array`, EXIT.usage);
          }
          const fileTags = Array.isArray(base.tags) ? (base.tags as unknown[]) : [];
          const endpoint = `/api/v1/import/${source}`;
          const result = await client().post<{
            traceId: string;
            name: string;
            events: number;
            summary: {
              turns: number;
              toolCalls: number;
              serverToolCalls?: number;
              unmatchedToolUses?: number;
              unmatchedToolCalls?: number;
              orphanToolResults?: number;
              stopReason?: string | null;
              finishReason?: string | null;
            };
          }>(endpoint, {
            ...base,
            ...(opts.project ? { project: opts.project } : {}),
            ...(opts.agent ? { agent: opts.agent } : {}),
            ...(opts.name ? { name: opts.name } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.tag ? { tags: [...fileTags, ...opts.tag] } : {}),
          });
          if (opts.json) return json(result);
          const s = result.summary;
          out(
            `imported ${result.traceId}: ${s.turns} turn(s), ${s.toolCalls + (s.serverToolCalls ?? 0)} tool call(s), ${result.events} event(s), stop reason ${s.stopReason ?? s.finishReason ?? "none"}`,
          );
          const unmatched = s.unmatchedToolUses ?? s.unmatchedToolCalls ?? 0;
          if (unmatched > 0) out(`${unmatched} tool call(s) have no result in the file`);
          if ((s.orphanToolResults ?? 0) > 0)
            out(`${s.orphanToolResults} tool result(s) match no tool call`);
        },
      );

  const spool = program
    .command("spool")
    .description("send traces recorded offline with the SDK's SpoolTransport");

  spool
    .command("send")
    .description("replay a spool file's records against the API, in order")
    .argument("<file...>", "newline-delimited JSON written by SpoolTransport")
    .option("--json", "print JSON")
    .action(async (files: string[], opts: { json?: boolean }) => {
      type Record_ =
        | { kind: "trace"; body: { id: string } & Record<string, unknown> }
        | { kind: "events"; traceId: string; events: unknown[] }
        | { kind: "artifact"; traceId: string; artifact: unknown }
        | { kind: "update"; traceId: string; update: unknown }
        | { kind: "collection"; traceId: string; collection: string };
      const api = client();
      const summary = {
        files: files.length,
        traces: 0,
        skippedTraces: 0,
        events: 0,
        artifacts: 0,
        updates: 0,
        collections: 0,
        malformed: 0,
        failed: 0,
      };
      const problems: string[] = [];
      // Records of a trace that already existed (or failed to create) are not sent.
      const skipped = new Set<string>();
      for (const file of files) {
        let raw: string;
        try {
          raw = await readFile(file, "utf8");
        } catch (error) {
          throw new CliError(
            `could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
            EXIT.usage,
          );
        }
        for (const [index, line] of raw.split("\n").entries()) {
          if (!line.trim()) continue;
          let record: Record_;
          try {
            record = JSON.parse(line) as Record_;
            const ok =
              record.kind === "trace"
                ? typeof record.body?.id === "string"
                : record.kind === "collection"
                  ? typeof record.traceId === "string" && typeof record.collection === "string"
                  : ["events", "artifact", "update"].includes(record.kind) &&
                    typeof record.traceId === "string";
            if (!ok) throw new Error("not a spool record");
          } catch (error) {
            summary.malformed += 1;
            problems.push(
              `${file}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
            );
            continue;
          }
          const traceId = record.kind === "trace" ? record.body.id : record.traceId;
          if (skipped.has(traceId)) continue;
          try {
            if (record.kind === "trace") {
              try {
                await api.post("/api/v1/traces", record.body);
                summary.traces += 1;
              } catch (error) {
                if (error instanceof CliError && error.status === 409) {
                  summary.skippedTraces += 1;
                  skipped.add(traceId);
                  continue;
                }
                throw error;
              }
            } else if (record.kind === "events") {
              if (record.events.length === 0) continue;
              await api.post(`/api/v1/traces/${encodeURIComponent(traceId)}/events`, {
                events: record.events,
              });
              summary.events += record.events.length;
            } else if (record.kind === "artifact") {
              await api.post(
                `/api/v1/traces/${encodeURIComponent(traceId)}/artifacts`,
                record.artifact,
              );
              summary.artifacts += 1;
            } else if (record.kind === "collection") {
              try {
                await api.post(
                  `/api/v1/collections/${encodeURIComponent(record.collection)}/traces`,
                  {
                    traceIds: [traceId],
                  },
                );
              } catch (error) {
                if (!(error instanceof CliError && error.status === 404)) throw error;
                await api.post("/api/v1/collections", {
                  name: record.collection,
                  traceIds: [traceId],
                });
              }
              summary.collections += 1;
            } else {
              await api.patch(`/api/v1/traces/${encodeURIComponent(traceId)}`, record.update);
              summary.updates += 1;
            }
          } catch (error) {
            if (error instanceof CliError && error.exitCode === EXIT.connection) throw error;
            summary.failed += 1;
            problems.push(
              `${file}:${index + 1} (${record.kind} ${traceId}): ${error instanceof Error ? error.message : String(error)}`,
            );
            if (record.kind === "trace") skipped.add(traceId);
          }
        }
      }
      if (opts.json) {
        json({ ...summary, problems });
      } else {
        for (const problem of problems) out(problem);
        out(
          `sent ${summary.traces} trace(s), ${summary.events} event(s), ${summary.artifacts} artifact(s), ${summary.updates} update(s), ${summary.collections} collection add(s); ${summary.skippedTraces} trace(s) already present, ${summary.malformed} malformed line(s), ${summary.failed} failed`,
        );
      }
      if (summary.failed > 0 || summary.malformed > 0) {
        throw new CliError(
          `${summary.failed + summary.malformed} record(s) could not be sent`,
          EXIT.error,
        );
      }
    });

  const otlp = program.command("otlp").description("OpenTelemetry (OTLP) tools");

  otlp
    .command("import")
    .description("send an OTLP/HTTP JSON traces export (for example a collector file export)")
    .argument("<file...>", "OTLP JSON file(s); each line may hold one ExportTraceServiceRequest")
    .option("--json", "print JSON")
    .action(async (files: string[], opts: { json?: boolean }) => {
      const api = client();
      const results: { file: string; traces: unknown[] }[] = [];
      for (const file of files) {
        let raw: string;
        try {
          raw = await readFile(file, "utf8");
        } catch (error) {
          throw new CliError(
            `could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
            EXIT.usage,
          );
        }
        // Accept a single JSON document or newline-delimited JSON (collector file exporter).
        const documents: unknown[] = [];
        const trimmed = raw.trim();
        try {
          documents.push(JSON.parse(trimmed));
        } catch {
          for (const [index, line] of trimmed.split("\n").entries()) {
            if (!line.trim()) continue;
            try {
              documents.push(JSON.parse(line));
            } catch {
              throw new CliError(`${file}:${index + 1} is not valid JSON`, EXIT.usage);
            }
          }
        }
        for (const document of documents) {
          const result = await api.post<{ shadow: { traces: unknown[] } }>(
            "/api/v1/otlp/v1/traces",
            document,
          );
          results.push({ file, traces: result.shadow.traces });
        }
      }
      if (opts.json) return json(results);
      let created = 0;
      let extended = 0;
      let accepted = 0;
      for (const r of results) {
        for (const t of r.traces as {
          traceId: string;
          created: boolean;
          accepted: number;
          skipped: number;
        }[]) {
          if (t.created) created++;
          else extended++;
          accepted += t.accepted;
          out(
            `${t.created ? "created " : "extended"} ${t.traceId}: ${t.accepted} event(s)${t.skipped ? `, ${t.skipped} already stored` : ""}`,
          );
        }
      }
      out(
        `imported ${results.length} request(s) from ${files.length} file(s): ${created} trace(s) created, ${extended} extended, ${accepted} event(s) stored`,
      );
    });

  otlp
    .command("export")
    .description("export a trace as OTLP (every branch becomes an OpenTelemetry trace)")
    .argument("<traceId>", "trace id")
    .option("-o, --out <file>", "write the payload to a file instead of stdout")
    .option("--protobuf", "use the protobuf encoding (requires --out or --collector)")
    .option(
      "--collector <url>",
      "also POST the payload to an OTLP/HTTP traces endpoint, e.g. http://localhost:4318/v1/traces",
    )
    .option("--header <name:value...>", "extra request header(s) for the collector")
    .action(
      async (
        traceId: string,
        opts: { out?: string; protobuf?: boolean; collector?: string; header?: string[] },
      ) => {
        if (opts.protobuf && !opts.out && !opts.collector) {
          throw new CliError("--protobuf needs --out <file> or --collector <url>", EXIT.usage);
        }
        const api = client();
        const path = `/api/v1/traces/${encodeURIComponent(traceId)}/export`;
        const contentType = opts.protobuf ? "application/x-protobuf" : "application/json";
        let bytes: Uint8Array<ArrayBuffer>;
        let spans = 0;
        if (opts.protobuf) {
          bytes = (await api.download(path, { format: "otlp", encoding: "protobuf" }, contentType))
            .bytes;
        } else {
          const payload = await api.get<{
            resourceSpans?: { scopeSpans?: { spans?: unknown[] }[] }[];
          }>(path, { format: "otlp" });
          for (const r of payload.resourceSpans ?? [])
            for (const s of r.scopeSpans ?? []) spans += s.spans?.length ?? 0;
          bytes = new TextEncoder().encode(JSON.stringify(payload, null, opts.out ? 2 : 0));
        }
        if (opts.out) {
          await writeFile(opts.out, bytes);
          out(
            `wrote ${opts.protobuf ? `${bytes.length} bytes` : `${spans} span(s)`} to ${opts.out}`,
          );
        }
        if (opts.collector) {
          const headers: Record<string, string> = { "content-type": contentType };
          for (const item of opts.header ?? []) {
            const index = item.indexOf(":");
            if (index <= 0)
              throw new CliError(`--header expects name:value, got '${item}'`, EXIT.usage);
            headers[item.slice(0, index).trim()] = item.slice(index + 1).trim();
          }
          let response: Response;
          try {
            response = await (options.fetch ?? globalThis.fetch)(opts.collector, {
              method: "POST",
              headers,
              body: bytes,
            });
          } catch (error) {
            throw new CliError(
              `could not reach the collector at ${opts.collector} (${error instanceof Error ? error.message : String(error)})`,
              EXIT.connection,
            );
          }
          if (!response.ok) {
            throw new CliError(
              `collector rejected the export with status ${response.status}: ${truncate(await response.text(), 300)}`,
              EXIT.error,
            );
          }
          out(
            `sent ${opts.protobuf ? `${bytes.length} bytes` : `${spans} span(s)`} to ${opts.collector}`,
          );
        }
        if (!opts.out && !opts.collector) out(new TextDecoder().decode(bytes));
      },
    );

  const eventsCmd = program.command("events").description("inspect single events");

  eventsCmd
    .command("show")
    .description("print an event with its payloads and the state change it caused")
    .argument("<traceId>", "trace id")
    .argument("<eventId>", "event id")
    .option("--branch <branchId>", "lineage to reconstruct state from (default: the event's)")
    .option("--json", "print JSON")
    .action(async (traceId: string, eventId: string, opts: { branch?: string; json?: boolean }) => {
      const api = client();
      const base = `/api/v1/traces/${encodeURIComponent(traceId)}/events/${encodeURIComponent(eventId)}`;
      const event = await api.get<ShadowEvent>(base);
      const state = await api.get<{
        branchId: string;
        stateDiff: DiffEntry[];
        contextDiff: DiffEntry[];
      }>(`${base}/state`, { branchId: opts.branch });
      if (opts.json) return json({ event, ...state });
      out(`${event.eventType}  ${event.name}`);
      out(`  event     ${event.id}    sequence ${event.sequence}    branch ${event.branchId}`);
      out(
        `  time      ${event.timestamp}${event.durationMs != null ? `    duration ${duration(event.durationMs)}` : ""}`,
      );
      out(`  severity  ${event.severity}    source ${event.source}`);
      if (event.parentEventId) out(`  parent    ${event.parentEventId}`);
      if (event.tokenUsage) {
        out(
          `  tokens    ${event.tokenUsage.inputTokens} in / ${event.tokenUsage.outputTokens} out (${event.tokenUsage.totalTokens} total)`,
        );
      }
      if (event.estimatedCost)
        out(`  est. cost ${money(event.estimatedCost.amount, event.estimatedCost.currency)}`);
      if (event.tags.length > 0) out(`  tags      ${event.tags.join(", ")}`);
      const section = (title: string, value: unknown) => {
        if (value === undefined || value === null) return;
        out("");
        out(title);
        for (const line of JSON.stringify(value, null, 2).split("\n")) out(`  ${line}`);
      };
      section("input", event.input);
      section("output", event.output);
      if (Object.keys(event.metadata).length > 0) section("metadata", event.metadata);
      const diffs = (title: string, entries: DiffEntry[]) => {
        out("");
        out(`${title} (branch ${state.branchId})`);
        if (entries.length === 0) return out("  no change");
        for (const d of entries) {
          out(
            `  ${d.op.padEnd(8)} ${d.path}  ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`,
          );
        }
      };
      diffs("state diff", state.stateDiff);
      diffs("context diff", state.contextDiff);
    });

  conversationImporter(
    "anthropic",
    "import a stored Anthropic Messages API conversation as a trace",
    { project: "anthropic", agent: "claude-agent" },
  );
  conversationImporter(
    "openai",
    "import a stored OpenAI Chat Completions conversation as a trace",
    { project: "openai", agent: "gpt-agent" },
  );

  program
    .command("shares")
    .description("list share links across traces, newest first (tokens are never shown again)")
    .option("--state <state>", "only links that are active, expired or revoked", lifecycleState)
    .option("--opened", "only links somebody opened at least once")
    .option("--unopened", "only links nobody opened")
    .option("--limit <n>", "maximum rows", positiveInt, 50)
    .option("--json", "print JSON instead of a table")
    .action(async (opts: ShareListOptions) => {
      if (opts.opened && opts.unopened) {
        throw new CliError("--opened and --unopened cannot be combined", EXIT.usage);
      }
      const page = await client().get<{ items: TraceShare[]; nextCursor: string | null }>(
        "/api/v1/shares",
        {
          state: opts.state,
          opened: opts.opened ? "true" : opts.unopened ? "false" : undefined,
          limit: opts.limit,
        },
      );
      if (opts.json) return json(page);
      if (page.items.length === 0) return out("no share links");
      out(
        table(
          ["SHARE", "TRACE", "STATE", "EXPIRES", "OPENED", "NOTE"],
          page.items.map((s) => [
            s.id,
            s.traceId,
            shareState(s),
            s.expiresAt,
            `${s.accessCount}x${s.lastAccessedAt ? ` (last ${s.lastAccessedAt})` : ""}`,
            s.note ?? "",
          ]),
        ),
      );
      const active = page.items.filter((s) => shareState(s) === "active").length;
      out(
        `${page.items.length} link(s), ${active} active${page.nextCursor ? " (older ones exist; raise --limit)" : ""}`,
      );
      if (active > 0) {
        out("revoke one with: shadow traces unshare <traceId> <shareId> (or --all for a trace)");
      }
    });

  program
    .command("audit")
    .description("show the audit log: who forked, replayed, deleted, pruned or imported what")
    .option("--trace <traceId>", "only entries about this trace")
    .option("--action <action>", "one action such as trace.deleted, or a group such as 'key.*'")
    .option("--by <actor>", "only entries by this actor")
    .option("--target-type <type>", "only entries about this kind of resource, e.g. collection")
    .option("--target <id>", "only entries about the resource with this id")
    .option("--from <cutoff>", "recorded at or after (ISO timestamp or age such as 7d)", cutoff)
    .option("--to <cutoff>", "recorded at or before (ISO timestamp or age such as 1h)", cutoff)
    .option("--limit <n>", "maximum rows", positiveInt, 50)
    .option("--json", "print JSON instead of a table")
    .option("--csv", "export every matching entry as CSV (newest first, up to 10,000)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout")
    .option("--summary", "count the matching entries by action and by actor instead of listing")
    .action(
      async (opts: {
        trace?: string;
        action?: string;
        by?: string;
        targetType?: string;
        target?: string;
        from?: string;
        to?: string;
        limit: number;
        json?: boolean;
        csv?: boolean;
        out?: string;
        summary?: boolean;
      }) => {
        const filters = {
          traceId: opts.trace,
          action: opts.action,
          actor: opts.by,
          targetType: opts.targetType,
          targetId: opts.target,
          from: opts.from,
          to: opts.to,
        };
        if (opts.summary) {
          if (opts.csv || opts.out) {
            throw new CliError("--summary and --csv cannot be combined", EXIT.usage);
          }
          const summary = await client().get<AuditSummary>("/api/v1/audit/summary", filters);
          if (opts.json) return json(summary);
          if (summary.total === 0) return out("no audit entries");
          out(
            `${summary.total} audit entr${summary.total === 1 ? "y" : "ies"} from ${summary.firstAt ?? "-"} to ${summary.lastAt ?? "-"}`,
          );
          out("");
          out(
            table(
              ["ACTION", "COUNT"],
              summary.actions.map((row) => [row.action, String(row.count)]),
            ),
          );
          out("");
          out(
            table(
              ["ACTOR", "COUNT"],
              summary.actors.map((row) => [row.actor, String(row.count)]),
            ),
          );
          return;
        }
        if (opts.csv || opts.out) {
          const { bytes, headers } = await client().download(
            "/api/v1/audit",
            { ...filters, format: "csv" },
            "text/csv",
          );
          const text = new TextDecoder().decode(bytes);
          warnIfCut(headers, text, "audit entries");
          if (opts.out) {
            await writeFile(opts.out, text, "utf8");
            const rows = text.split("\r\n").filter((l) => l.length > 0).length - 1;
            out(`wrote ${rows} audit entr${rows === 1 ? "y" : "ies"} to ${opts.out}`);
          } else {
            out(text.replace(/\r\n$/, ""));
          }
          return;
        }
        const page = await client().get<{ items: AuditEntry[]; nextCursor: string | null }>(
          "/api/v1/audit",
          { ...filters, limit: opts.limit },
        );
        if (opts.json) return json(page);
        if (page.items.length === 0) return out("no audit entries");
        out(
          table(
            ["AT", "ACTOR", "ACTION", "TARGET", "TRACE", "DETAIL"],
            page.items.map((e) => [
              e.at,
              e.actor,
              e.action,
              `${e.targetType} ${e.targetId}`,
              e.traceId ?? "-",
              truncate(auditDetail(e), 60),
            ]),
          ),
        );
        if (page.nextCursor) out(`(more entries; raise --limit to see them)`);
      },
    );

  const views = program
    .command("views")
    .description("shared saved views: named trace-explorer filters stored on the server");

  views
    .command("list")
    .description("list shared views")
    .option("--json", "print JSON instead of a table")
    .action(async (opts: { json?: boolean }) => {
      const page = await client().get<{ items: SavedView[] }>("/api/v1/views");
      if (opts.json) return json(page);
      if (page.items.length === 0) return out("no shared views");
      out(
        table(
          ["VIEW", "NAME", "FILTERS", "UPDATED"],
          page.items.map((v) => [v.id, v.name, v.query || "(all traces)", v.updatedAt]),
        ),
      );
    });

  views
    .command("save")
    .description("create a shared view, or replace the filters of the view with that name")
    .argument("<name>", "view name")
    .argument(
      "[query]",
      "explorer query string, e.g. 'status=failed&sort=totalEstimatedCost' (default: all traces)",
    )
    .option("--description <text>", "what the view is for")
    .option("--json", "print JSON")
    .action(
      async (
        name: string,
        query: string | undefined,
        opts: { description?: string; json?: boolean },
      ) => {
        const view = await client().post<SavedView>("/api/v1/views", {
          name,
          query: query ?? "",
          ...(opts.description ? { description: opts.description } : {}),
        });
        if (opts.json) return json(view);
        out(`saved view ${view.name} (${view.id}): ${view.query || "(all traces)"}`);
        out(`open it at /?${view.query} or run: shadow traces list --view '${view.name}'`);
      },
    );

  views
    .command("delete")
    .description("delete a shared view by name or id")
    .argument("<nameOrId>", "view name or id")
    .action(async (nameOrId: string) => {
      const api = client();
      let id = nameOrId;
      if (!nameOrId.startsWith("view_")) {
        const found = await api.get<{ items: SavedView[] }>("/api/v1/views", { name: nameOrId });
        id = found.items[0]?.id ?? nameOrId;
      }
      await api.delete(`/api/v1/views/${encodeURIComponent(id)}`);
      out(`deleted view ${nameOrId}`);
    });

  const artifacts = program
    .command("artifacts")
    .description("list and download documents attached to a trace");

  artifacts
    .command("list")
    .description("list artifacts (email bodies, retrieved pages, reports) of a trace")
    .argument("<traceId>", "trace id")
    .option("--branch <branchId>", "only artifacts of this branch")
    .option("--event <eventId>", "only artifacts linked to this event")
    .option("--limit <n>", "maximum rows", positiveInt, 100)
    .option("--json", "print JSON instead of a table")
    .action(
      async (
        traceId: string,
        opts: { branch?: string; event?: string; limit: number; json?: boolean },
      ) => {
        const page = await client().get<{ items: Artifact[] }>(
          `/api/v1/traces/${encodeURIComponent(traceId)}/artifacts`,
          { branchId: opts.branch, eventId: opts.event, limit: opts.limit },
        );
        if (opts.json) return json(page);
        if (page.items.length === 0) return out("no artifacts found");
        out(
          table(
            ["ARTIFACT", "KIND", "NAME", "CONTENT TYPE", "EVENT", "BRANCH", "BY", "CREATED"],
            page.items.map((a) => [
              a.id,
              a.kind,
              truncate(a.name, 40),
              a.contentType,
              a.eventId ?? "-",
              a.branchId,
              a.createdBy ?? "-",
              a.createdAt,
            ]),
          ),
        );
        out(`${page.items.length} artifact(s)`);
      },
    );

  artifacts
    .command("remove")
    .description("delete an artifact or note from a trace")
    .argument("<traceId>", "trace id")
    .argument("<artifactId>", "artifact id from `shadow artifacts list`")
    .action(async (traceId: string, artifactId: string) => {
      await client().delete(
        `/api/v1/traces/${encodeURIComponent(traceId)}/artifacts/${encodeURIComponent(artifactId)}`,
      );
      out(`deleted artifact ${artifactId}`);
    });

  artifacts
    .command("add")
    .description("attach a document or note to a trace, branch or event")
    .argument("<traceId>", "trace id")
    .requiredOption("--kind <kind>", "artifact kind, e.g. note, report, email")
    .option("--name <name>", "artifact name (default: the kind)")
    .option("--event <eventId>", "link to this event")
    .option("--branch <branchId>", "branch (default: root)")
    .option("--content <text>", "inline content (JSON is parsed when valid)")
    .option("--file <path>", "read the content from a file instead")
    .option(
      "--content-type <type>",
      "content type (default: text/plain, or application/json for objects)",
    )
    .option("--json", "print the stored artifact as JSON")
    .action(
      async (
        traceId: string,
        opts: {
          kind: string;
          name?: string;
          event?: string;
          branch?: string;
          content?: string;
          file?: string;
          contentType?: string;
          json?: boolean;
        },
      ) => {
        if ((opts.content === undefined) === (opts.file === undefined)) {
          throw new CliError("pass exactly one of --content or --file", EXIT.usage);
        }
        let raw = opts.content ?? "";
        if (opts.file) {
          try {
            raw = await readFile(opts.file, "utf8");
          } catch (error) {
            throw new CliError(
              `could not read ${opts.file}: ${error instanceof Error ? error.message : String(error)}`,
              EXIT.usage,
            );
          }
        }
        let content: unknown = raw;
        if (/^\s*[[{]/.test(raw)) {
          try {
            content = JSON.parse(raw);
          } catch {
            content = raw;
          }
        }
        const artifact = await client().post<Artifact>(
          `/api/v1/traces/${encodeURIComponent(traceId)}/artifacts`,
          {
            kind: opts.kind,
            name: opts.name ?? opts.kind,
            eventId: opts.event,
            branchId: opts.branch,
            contentType:
              opts.contentType ?? (typeof content === "string" ? "text/plain" : "application/json"),
            content,
          },
        );
        if (opts.json) return json(artifact);
        out(
          `stored ${artifact.kind} ${artifact.id} (${artifact.contentType}) on ${artifact.eventId ? `event ${artifact.eventId}` : `branch ${artifact.branchId}`}`,
        );
      },
    );

  artifacts
    .command("get")
    .description("print an artifact's content, or save it to a file")
    .argument("<traceId>", "trace id")
    .argument("<artifactId>", "artifact id")
    .option("-o, --out <file>", "write the content to a file instead of stdout")
    .option("--json", "print the full artifact record as JSON")
    .action(async (traceId: string, artifactId: string, opts: { out?: string; json?: boolean }) => {
      const artifact = await client().get<Artifact>(
        `/api/v1/traces/${encodeURIComponent(traceId)}/artifacts/${encodeURIComponent(artifactId)}`,
      );
      if (opts.json) return json(artifact);
      const text = artifactText(artifact);
      if (opts.out) {
        await writeFile(opts.out, text, "utf8");
        out(`wrote ${artifact.name} (${artifact.contentType}) to ${opts.out}`);
      } else {
        out(text);
      }
    });

  program
    .command("fork")
    .description("create a branch that diverges before an event, with overrides")
    .argument("<traceId>", "trace id")
    .requiredOption("--at <eventId>", "event to rewind to (it is re-executed on the new branch)")
    .option("--branch <branchId>", "parent branch (default: the event's branch)")
    .option("--name <name>", "branch name (default: fork-N)")
    .option("--set <key=value...>", "context override, e.g. --set refundLimit=100")
    .option("--unset <key...>", "remove a context key")
    .option(
      "--state <path=value...>",
      'state override by JSON pointer, e.g. --state /customer/tier="enterprise"',
    )
    .option("--tool-result <tool=json...>", "replace the next result of a tool")
    .option("--tool-error <tool=message...>", "make the next call of a tool fail")
    .option("--policy <policy=json...>", "override a policy's configuration")
    .option("--replay", "run the deterministic replay immediately")
    .option("--json", "print JSON")
    .action(
      async (
        traceId: string,
        opts: {
          at: string;
          branch?: string;
          name?: string;
          set?: string[];
          unset?: string[];
          state?: string[];
          toolResult?: string[];
          toolError?: string[];
          policy?: string[];
          replay?: boolean;
          json?: boolean;
        },
      ) => {
        const overrides: Override[] = [];
        for (const item of opts.set ?? []) {
          const { key, value } = parseAssignment(item);
          overrides.push({
            kind: "context",
            op: "set",
            key,
            value: value as Override extends { value?: infer V } ? V : never,
          });
        }
        for (const key of opts.unset ?? []) overrides.push({ kind: "context", op: "remove", key });
        for (const item of opts.state ?? []) {
          const { key, value } = parseAssignment(item);
          overrides.push({ kind: "state", op: "set", path: key, value: value as never });
        }
        for (const item of opts.toolResult ?? []) {
          const { key, value } = parseAssignment(item);
          overrides.push({ kind: "tool_result", tool: key, occurrence: 1, result: value as never });
        }
        for (const item of opts.toolError ?? []) {
          const { key, value } = parseAssignment(item);
          overrides.push({
            kind: "tool_error",
            tool: key,
            occurrence: 1,
            error: { message: String(value) },
          });
        }
        for (const item of opts.policy ?? []) {
          const { key, value } = parseAssignment(item);
          if (value === null || typeof value !== "object" || Array.isArray(value)) {
            throw new CliError(`--policy value for ${key} must be a JSON object`, EXIT.usage);
          }
          overrides.push({ kind: "policy", policy: key, config: value as never });
        }
        const api = client();
        const result = await api.post<{ branch: Branch; fork: Fork }>(
          `/api/v1/traces/${encodeURIComponent(traceId)}/forks`,
          {
            forkEventId: opts.at,
            parentBranchId: opts.branch,
            name: opts.name,
            overrides,
          },
        );
        let replay: Replay | undefined;
        let branch = result.branch;
        if (opts.replay) {
          const replayed = await api.post<{ replay: Replay; branch: Branch }>(
            `/api/v1/branches/${encodeURIComponent(branch.id)}/replay`,
            { mode: "deterministic" },
          );
          replay = replayed.replay;
          branch = replayed.branch;
        }
        if (opts.json) return json({ ...result, branch, replay });
        out(
          `created branch ${branch.name} (${branch.id}) forking before ${result.fork.forkEventId} (inherits sequences <= ${result.fork.forkSequence})`,
        );
        for (const o of overrides) out(`  override: ${describeOverride(o)}`);
        if (replay) out(replayLine(replay, branch));
        else out(`run \`shadow replay ${branch.id}\` to execute the counterfactual`);
      },
    );

  program
    .command("matrix")
    .description(
      "fork one event with a grid of context values, tool results or policy configs, replay and compare every variant",
    )
    .argument("<traceId>", "trace id")
    .requiredOption("--at <eventId>", "event to rewind to")
    .option(
      "--vary <key=v1,v2,...>",
      "context key and comma-separated values; repeat for a grid (max 20 variants)",
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .option(
      "--vary-tool <tool=json>",
      "replace the tool's next result; repeat the same tool to add values to its axis",
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .option(
      "--vary-policy <policy=json>",
      "policy configuration object; repeat the same policy to add values to its axis",
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .option("--branch <branchId>", "parent branch (default: the event's branch)")
    .option("--max-events <n>", "replay budget: abort a replay after this many events", positiveInt)
    .option(
      "--max-cost <usd>",
      "replay budget: abort a replay past this estimated cost",
      nonNegative,
    )
    .option(
      "--max-duration <ms>",
      "replay budget: abort a replay past this replayed time",
      positiveInt,
    )
    .option("--json", "print JSON")
    .action(
      async (
        traceId: string,
        opts: {
          at: string;
          vary?: string[];
          varyTool?: string[];
          varyPolicy?: string[];
          branch?: string;
          maxEvents?: number;
          maxCost?: number;
          maxDuration?: number;
          json?: boolean;
        },
      ) => {
        const axes = matrixAxes(opts.vary ?? [], opts.varyTool ?? [], opts.varyPolicy ?? []);
        if (axes.length === 0) {
          throw new CliError(
            "pass at least one of --vary, --vary-tool or --vary-policy",
            EXIT.usage,
          );
        }
        let combos: MatrixCell[][] = [[]];
        for (const axis of axes) {
          combos = combos.flatMap((combo) =>
            axis.values.map((value) => [...combo, { axis, value }]),
          );
        }
        if (combos.length > 20) {
          throw new CliError(`${combos.length} variants requested; the limit is 20`, EXIT.usage);
        }
        const result = await client().post<{
          variants: {
            name: string;
            branch: Branch;
            replay: Replay;
            comparisonId: string;
            outcome: { target: { label: string } | null; changed: boolean };
            firstDivergence: { sequence: number; summary: string } | null;
            deltas: { totalEstimatedCost: number; durationMs: number };
          }[];
        }>(`/api/v1/traces/${encodeURIComponent(traceId)}/forks/matrix`, {
          forkEventId: opts.at,
          parentBranchId: opts.branch,
          ...budgetOption(opts),
          variants: combos.map((combo) => ({
            name: truncate(
              combo.map((c) => `${c.axis.name}=${JSON.stringify(c.value)}`).join(" "),
              120,
            ),
            overrides: combo.map((c) => matrixOverride(c)),
          })),
        });
        if (opts.json) return json(result);
        out(
          table(
            [
              "VARIANT",
              "BRANCH",
              "REPLAY",
              "OUTCOME",
              "CHANGED",
              "FIRST DIVERGENCE",
              "COST Δ",
              "COMPARISON",
            ],
            result.variants.map((v) => {
              // A replay that failed stopped part of the way and left the fork without an
              // outcome. That is not a changed outcome, and what it is compared on is partial.
              const failed = v.replay.status === "failed";
              return [
                v.name,
                v.branch.id,
                v.replay.status,
                failed ? "-" : (v.outcome.target?.label ?? "-"),
                failed ? "-" : v.outcome.changed ? "yes" : "no",
                failed
                  ? "-"
                  : v.firstDivergence
                    ? truncate(`#${v.firstDivergence.sequence} ${v.firstDivergence.summary}`, 50)
                    : "identical",
                failed ? "-" : money(v.deltas.totalEstimatedCost),
                v.comparisonId,
              ];
            }),
          ),
        );
        const failed = result.variants.filter((v) => v.replay.status === "failed");
        for (const v of failed) {
          out(`${v.name}: replay failed: ${v.replay.error ?? "unknown error"}`);
        }
        const changed = result.variants.filter(
          (v) => v.replay.status !== "failed" && v.outcome.changed,
        ).length;
        out(
          `${result.variants.length} variant(s), ${changed} changed the outcome${failed.length > 0 ? `, ${failed.length} replay(s) failed` : ""}`,
        );
      },
    );

  program
    .command("batch")
    .description("apply one override set to many recorded traces of an agent and compare each")
    .requiredOption("--agent <slug>", "agent whose traces to re-run")
    .requiredOption(
      "--at <[eventType:]name>",
      "fork each trace at its first matching event, e.g. refund_order or policy.evaluated:refund.limit",
    )
    .option("--project <slug>", "only this project")
    .option("--set <key=value...>", "context override, e.g. --set refundLimit=100")
    .option("--tool-result <tool=json...>", "replace the next result of a tool")
    .option("--policy <policy=json...>", "override a policy's configuration")
    .option("--name <branchName>", "branch name for every fork (default: fork-N)")
    .option("--status <status>", "running | completed | failed")
    .option(
      "--outcome <kind>",
      "only traces that ended with this outcome kind, e.g. policy_violation (none: no outcome)",
    )
    .option("--tag <tag>", "only traces carrying this tag")
    .option("--from <cutoff>", "traces started at or after", cutoff)
    .option("--to <cutoff>", "traces started at or before", cutoff)
    .option("--limit <n>", "maximum traces (1-50, or up to 500 with --background)", positiveInt, 20)
    .option("--max-events <n>", "replay budget: abort a replay after this many events", positiveInt)
    .option(
      "--max-cost <usd>",
      "replay budget: abort a replay past this estimated cost",
      nonNegative,
    )
    .option(
      "--max-duration <ms>",
      "replay budget: abort a replay past this replayed time",
      positiveInt,
    )
    .option("--background", "queue the batch as a job and print its id")
    .option("--wait", "run in the background and poll until the job finishes")
    .option("--interval <ms>", "poll interval for --wait", positiveInt, 2000)
    .option("--json", "print JSON")
    .action(
      async (opts: {
        background?: boolean;
        wait?: boolean;
        interval: number;
        agent: string;
        at: string;
        project?: string;
        set?: string[];
        toolResult?: string[];
        policy?: string[];
        name?: string;
        status?: string;
        outcome?: string;
        tag?: string;
        from?: string;
        to?: string;
        limit: number;
        maxEvents?: number;
        maxCost?: number;
        maxDuration?: number;
        json?: boolean;
      }) => {
        const overrides: Override[] = [];
        for (const item of opts.set ?? []) {
          const { key, value } = parseAssignment(item);
          overrides.push({ kind: "context", op: "set", key, value: value as never });
        }
        for (const item of opts.toolResult ?? []) {
          const { key, value } = parseAssignment(item);
          overrides.push({ kind: "tool_result", tool: key, occurrence: 1, result: value as never });
        }
        for (const item of opts.policy ?? []) {
          const { key, value } = parseAssignment(item);
          if (value === null || typeof value !== "object" || Array.isArray(value)) {
            throw new CliError(`--policy value for ${key} must be a JSON object`, EXIT.usage);
          }
          overrides.push({ kind: "policy", policy: key, config: value as never });
        }
        if (overrides.length === 0) {
          throw new CliError("pass at least one of --set, --tool-result or --policy", EXIT.usage);
        }
        const separator = opts.at.indexOf(":");
        const at =
          separator > 0 && opts.at.slice(0, separator).includes(".")
            ? { eventType: opts.at.slice(0, separator), name: opts.at.slice(separator + 1) }
            : { eventType: "tool.request", name: opts.at };
        const api = client();
        const background = Boolean(opts.background || opts.wait);
        const request = {
          agent: opts.agent,
          project: opts.project,
          at,
          overrides,
          branchName: opts.name,
          status: opts.status,
          outcome: opts.outcome,
          tag: opts.tag,
          from: opts.from,
          to: opts.to,
          limit: opts.limit,
          ...budgetOption(opts),
          ...(background ? { background: true } : {}),
        };
        if (!background) {
          const result = await api.post<BatchCliResult>("/api/v1/batch/counterfactuals", request);
          if (opts.json) return json(result);
          return printBatch(result);
        }
        const job = await api.post<BatchJob>("/api/v1/batch/counterfactuals", request);
        if (!opts.wait) {
          if (opts.json) return json(job);
          out(`queued ${job.id}; follow it with: shadow jobs show ${job.id}`);
          return;
        }
        const finished = await waitForJob(api, job.id, opts.interval, opts.json ? null : out);
        if (opts.json) return json(finished);
        if (finished.status === "failed") {
          throw new CliError(`job ${finished.id} failed: ${finished.error ?? "unknown error"}`);
        }
        if (finished.result) printBatch(finished.result as unknown as BatchCliResult);
        if (finished.status === "cancelled") out(`job ${finished.id} was cancelled`);
      },
    );

  const jobs = program.command("jobs").description("background batch jobs");

  jobs
    .command("list")
    .description("list recent background jobs")
    .option("--status <status>", "queued | running | completed | failed | cancelled")
    .option("--limit <n>", "maximum rows", positiveInt, 20)
    .option("--json", "print JSON instead of a table")
    .action(async (opts: { status?: string; limit: number; json?: boolean }) => {
      const page = await client().get<{ items: BatchJob[] }>("/api/v1/batch/jobs", {
        status: opts.status,
        limit: opts.limit,
      });
      if (opts.json) return json(page);
      if (page.items.length === 0) return out("no jobs");
      out(
        table(
          ["JOB", "STATUS", "AGENT", "AT", "PROGRESS", "CHANGED", "CREATED"],
          page.items.map((j) => [
            j.id,
            j.status,
            String(j.request.agent ?? "-"),
            String((j.request.at as { name?: string } | undefined)?.name ?? "-"),
            `${j.progress.done}/${j.progress.total}`,
            String(j.progress.changed),
            j.createdAt,
          ]),
        ),
      );
    });

  jobs
    .command("show")
    .description("show a job's progress, and its results once finished")
    .argument("<jobId>", "job id")
    .option("--json", "print JSON")
    .action(async (jobId: string, opts: { json?: boolean }) => {
      const job = await client().get<BatchJob>(`/api/v1/batch/jobs/${encodeURIComponent(jobId)}`);
      if (opts.json) return json(job);
      out(`${job.id}  ${job.status}  ${progressLine(job)}`);
      if (job.error) out(`error: ${job.error}`);
      if (job.result) printBatch(job.result as unknown as BatchCliResult);
    });

  jobs
    .command("cancel")
    .description("cancel a queued or running job (a running batch stops before its next trace)")
    .argument("<jobId>", "job id")
    .action(async (jobId: string) => {
      const job = await client().post<BatchJob>(
        `/api/v1/batch/jobs/${encodeURIComponent(jobId)}/cancel`,
        {},
      );
      out(
        job.status === "cancelled"
          ? `cancelled ${job.id}`
          : `asked ${job.id} to stop; it finishes the current trace first`,
      );
    });

  function printBatch(result: BatchCliResult): void {
    if (result.results.length === 0) return out("no traces matched");
    out(
      table(
        ["TRACE", "STARTED", "RESULT", "ORIGINAL", "COUNTERFACTUAL", "DETAIL"],
        result.results.map((r) => [
          r.traceId,
          r.startedAt,
          r.status === "ok" ? (r.outcome?.changed ? "changed" : "same") : r.status,
          r.outcome?.base?.label ?? "-",
          r.outcome?.target?.label ?? "-",
          truncate(
            r.status === "ok"
              ? r.firstDivergence
                ? `#${r.firstDivergence.sequence} ${r.firstDivergence.summary}`
                : "identical"
              : (r.reason ?? ""),
            60,
          ),
        ]),
      ),
    );
    const s = result.summary;
    out(
      `${result.results.length} of ${result.matched} matching trace(s): ${s.changed} changed, ${s.unchanged} unchanged, ${s.skipped} skipped, ${s.failed} failed`,
    );
  }

  /** Poll a job until it leaves queued/running, printing progress whenever it moves. */
  async function waitForJob(
    api: ApiClient,
    jobId: string,
    intervalMs: number,
    report: ((line: string) => void) | null,
  ): Promise<BatchJob> {
    let last = "";
    for (;;) {
      const job = await api.get<BatchJob>(`/api/v1/batch/jobs/${encodeURIComponent(jobId)}`);
      const line = `${job.id}  ${job.status}  ${progressLine(job)}`;
      if (report && line !== last) report(line);
      last = line;
      if (job.status !== "queued" && job.status !== "running") return job;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  const branchesCmd = program
    .command("branches")
    .description("list, rename and delete the branches of a trace");

  branchesCmd
    .command("list")
    .description("list a trace's branches: where each was forked and how its last replay went")
    .argument("<traceId>", "trace id")
    .option("--json", "print JSON instead of a table")
    .action(async (traceId: string, opts: { json?: boolean }) => {
      const api = client();
      const base = `/api/v1/traces/${encodeURIComponent(traceId)}`;
      const branches = (await api.get<{ items: Branch[] }>(`${base}/branches`)).items;
      if (opts.json) return json({ items: branches });
      const replays = (await api.get<{ items: Replay[] }>(`${base}/replays`)).items;
      // Replays come oldest first, so the last one listed for a branch is its most recent.
      const last = new Map(replays.map((r) => [r.branchId, r]));
      const names = new Map(branches.map((b) => [b.id, b.name]));
      out(
        table(
          ["BRANCH", "NAME", "PARENT", "FORK SEQ", "STATUS", "OUTCOME", "LAST REPLAY"],
          branches.map((b) => [
            b.id,
            b.name,
            b.parentBranchId === null ? "-" : (names.get(b.parentBranchId) ?? b.parentBranchId),
            b.forkSequence === null ? "-" : String(b.forkSequence),
            b.status,
            b.outcome?.label ?? "-",
            b.parentBranchId === null ? "-" : lastReplayCell(last.get(b.id)),
          ]),
        ),
      );
      out(`${branches.length} branch(es)`);
    });

  branchesCmd
    .command("rename")
    .description("give a branch another name")
    .argument("<branchId>", "branch id")
    .argument("<name>", "the new name")
    .option("--json", "print JSON")
    .action(async (branchId: string, name: string, opts: { json?: boolean }) => {
      const trimmed = name.trim();
      if (trimmed === "") throw new CliError("the new name must not be empty", EXIT.usage);
      const updated = await client().patch<Branch>(
        `/api/v1/branches/${encodeURIComponent(branchId)}`,
        { name: trimmed },
      );
      if (opts.json) return json(updated);
      out(`renamed ${updated.id} to ${updated.name}`);
    });

  branchesCmd
    .command("delete")
    .description(
      "delete forked branches, each with the branches forked from it and their comparisons",
    )
    .argument("<branchId...>", "branch ids")
    .option("--yes", "confirm the deletion")
    .action(async (branchIds: string[], opts: { yes?: boolean }) => {
      if (!opts.yes) {
        throw new CliError(
          `refusing to delete ${branchIds.length} branch(es), the branches forked from them and the comparisons made with any of them without --yes`,
          EXIT.usage,
        );
      }
      const api = client();
      const failures: { id: string; status?: number }[] = [];
      // A branch named after one of its ancestors is already gone when its turn comes.
      const gone = new Map<string, string>();
      for (const branchId of branchIds) {
        const ancestor = gone.get(branchId);
        if (ancestor !== undefined) {
          out(`${branchId} was deleted with ${ancestor}`);
          continue;
        }
        try {
          // An API from before comparisons went with their branches does not count them.
          const { deleted, comparisons = 0 } = await api.delete<{
            deleted: string[];
            comparisons?: number;
          }>(`/api/v1/branches/${encodeURIComponent(branchId)}`);
          const others = deleted.filter((id) => id !== branchId);
          for (const id of deleted) gone.set(id, branchId);
          out(
            `deleted ${branchId}${others.length > 0 ? ` and ${others.length} branch(es) forked from it (${others.join(", ")})` : ""}${comparisons > 0 ? `; ${comparisons} comparison(s) went with ${others.length > 0 ? "them" : "it"}` : ""}`,
          );
        } catch (error) {
          err(`${branchId}: ${error instanceof Error ? error.message : String(error)}`);
          failures.push({
            id: branchId,
            ...(error instanceof CliError && error.status !== undefined
              ? { status: error.status }
              : {}),
          });
        }
      }
      if (failures.length > 0) {
        throw new CliError(
          `${failures.length} of ${branchIds.length} branch(es) could not be deleted`,
          branchIds.length === 1 && failures[0]?.status === 404 ? EXIT.notFound : EXIT.error,
        );
      }
    });

  program
    .command("replay")
    .description("execute the deterministic replay of a forked branch")
    .argument("<branchId>", "branch id")
    .option("--max-events <n>", "abort once the replay produced this many events", positiveInt)
    .option("--max-cost <usd>", "abort once replayed model calls cost this much", nonNegative)
    .option("--max-duration <ms>", "abort once replayed time exceeds this", positiveInt)
    .option("--json", "print JSON")
    .action(
      async (
        branchId: string,
        opts: { maxEvents?: number; maxCost?: number; maxDuration?: number; json?: boolean },
      ) => {
        const result = await client().post<{ replay: Replay; branch: Branch }>(
          `/api/v1/branches/${encodeURIComponent(branchId)}/replay`,
          { mode: "deterministic", ...budgetOption(opts) },
        );
        if (opts.json) return json(result);
        out(replayLine(result.replay, result.branch));
        if (result.replay.status === "failed")
          throw new CliError(result.replay.error ?? "replay failed", EXIT.error);
      },
    );

  program
    .command("replays")
    .description("list the replays of a trace's branches, oldest first, with why any failed")
    .argument("<traceId>", "trace id")
    .option("--branch <branchId>", "only replays of this branch")
    .option("--failed", "only replays that failed")
    .option("--json", "print JSON instead of a table")
    .action(
      async (traceId: string, opts: { branch?: string; failed?: boolean; json?: boolean }) => {
        const api = client();
        const base = `/api/v1/traces/${encodeURIComponent(traceId)}`;
        const all = (await api.get<{ items: Replay[] }>(`${base}/replays`)).items;
        const items = all.filter(
          (r) =>
            (opts.branch === undefined || r.branchId === opts.branch) &&
            (!opts.failed || r.status === "failed"),
        );
        if (opts.json) return json({ items });
        if (items.length === 0) {
          return out(items.length === all.length ? "no replays" : "no matching replays");
        }
        const branches = (await api.get<{ items: Branch[] }>(`${base}/branches`)).items;
        const names = new Map(branches.map((b) => [b.id, b.name]));
        out(
          table(
            ["REPLAY", "BRANCH", "NAME", "STATUS", "STARTED", "TOOK", "EVENTS", "ERROR"],
            items.map((r) => [
              r.id,
              r.branchId,
              names.get(r.branchId) ?? "-",
              r.status,
              r.startedAt,
              r.completedAt ? duration(Date.parse(r.completedAt) - Date.parse(r.startedAt)) : "-",
              String(r.eventCount),
              truncate(r.error ?? "", 100),
            ]),
          ),
        );
        const failed = items.filter((r) => r.status === "failed").length;
        const unfinished = items.filter(
          (r) => r.status === "running" || r.status === "pending",
        ).length;
        out(
          `${items.length} replay(s), ${failed} failed${unfinished > 0 ? `, ${unfinished} not finished` : ""}`,
        );
        if (failed > 0) out("run a failed one again with: shadow replay <branchId>");
      },
    );

  program
    .command("compare")
    .description("compare two branches, of the same trace or of two different traces")
    .argument("<baseBranchId>", "original branch")
    .argument("<targetBranchId>", "counterfactual branch")
    .option("--json", "print JSON")
    .action(async (baseBranchId: string, targetBranchId: string, opts: { json?: boolean }) => {
      const comparison = await client().post<Comparison>("/api/v1/comparisons", {
        baseBranchId,
        targetBranchId,
      });
      if (opts.json) return json(comparison);
      printComparison(comparison);
    });

  const comparisonsCmd = program
    .command("comparisons")
    .description("list, show and delete saved comparisons");

  comparisonsCmd
    .command("list")
    .description("list saved comparisons, newest first: all of them or those involving a trace")
    .argument("[traceId]", "only comparisons involving this trace")
    .option("--branch <branchId>", "only comparisons with this branch on either side")
    .option(
      "--outcome <outcome>",
      "only comparisons whose outcome is 'changed' or 'same'",
      comparisonOutcome,
    )
    .option("--outdated", "only comparisons made before one of their branches was replayed again")
    .option("--current", "only comparisons that no later replay has overtaken")
    .option("--limit <n>", "maximum rows", positiveInt, 50)
    .option("--json", "print JSON")
    .option("--csv", "export every matching comparison as CSV (newest first, up to 5,000)")
    .option("-o, --out <file>", "write the CSV to a file instead of stdout")
    .action(
      async (
        traceId: string | undefined,
        opts: {
          branch?: string;
          outcome?: string;
          outdated?: boolean;
          current?: boolean;
          limit: number;
          json?: boolean;
          csv?: boolean;
          out?: string;
        },
      ) => {
        if (opts.outdated && opts.current) {
          throw new CliError("--outdated and --current exclude each other", EXIT.usage);
        }
        const filters = {
          traceId,
          branchId: opts.branch,
          outcome: opts.outcome,
          stale: opts.outdated ? "true" : opts.current ? "false" : undefined,
        };
        if (opts.csv || opts.out) {
          const { bytes, headers } = await client().download(
            "/api/v1/comparisons",
            { ...filters, format: "csv" },
            "text/csv",
          );
          const text = new TextDecoder().decode(bytes);
          warnIfCut(headers, text, "comparisons");
          if (opts.out) {
            await writeFile(opts.out, text, "utf8");
            const rows = text.split("\r\n").filter((l) => l.length > 0).length - 1;
            out(`wrote ${rows} comparison${rows === 1 ? "" : "s"} to ${opts.out}`);
          } else {
            out(text.replace(/\r\n$/, ""));
          }
          return;
        }
        const page = await client().get<Page<Comparison>>("/api/v1/comparisons", {
          ...filters,
          limit: opts.limit,
        });
        if (opts.json) return json(page);
        if (page.items.length === 0) return out("no comparisons found");
        // Without a trace the list spans traces, so each row names the base's trace.
        const across = traceId === undefined;
        out(
          table(
            [
              "COMPARISON",
              "CREATED",
              ...(across ? ["TRACE"] : []),
              "BASE",
              "TARGET",
              "OUTCOME",
              "FIRST DIVERGENCE",
            ],
            page.items.map((c) => [
              c.id,
              c.createdAt,
              ...(across ? [c.traceId] : []),
              c.result.base.name,
              `${c.result.target.name}${c.targetTraceId && c.targetTraceId !== traceId ? ` (${c.targetTraceId})` : ""}`,
              `${c.result.outcome.changed ? "changed" : "same"}${c.stale === true ? ", outdated" : ""}`,
              c.result.firstDivergence
                ? truncate(
                    `#${c.result.firstDivergence.sequence} ${c.result.firstDivergence.summary}`,
                    60,
                  )
                : "identical",
            ]),
          ),
        );
        out(
          `${page.items.length} comparison(s)${page.nextCursor ? " (more available; raise --limit)" : ""}`,
        );
        const outdated = page.items.filter((c) => c.stale === true).length;
        if (outdated > 0) {
          out(
            `${outdated} outdated: a branch was replayed after the comparison was made; compare the two branches again with \`shadow compare <baseBranchId> <targetBranchId>\``,
          );
        }
      },
    );

  comparisonsCmd
    .command("show")
    .description("print a saved comparison")
    .argument("<comparisonId>", "comparison id")
    .option("--json", "print JSON")
    .option("--markdown", "print a Markdown report (paste it into an issue or a thread)")
    .action(async (comparisonId: string, opts: { json?: boolean; markdown?: boolean }) => {
      const comparison = await client().get<Comparison>(
        `/api/v1/comparisons/${encodeURIComponent(comparisonId)}`,
      );
      if (opts.json) return json(comparison);
      if (opts.markdown) return out(comparisonReportMarkdown(comparison));
      printComparison(comparison);
    });

  comparisonsCmd
    .command("delete")
    .description(
      "delete saved comparisons, by id or every outdated one; the branches they compared are kept",
    )
    .argument("[comparisonId...]", "comparison ids from `shadow comparisons list`")
    .option(
      "--outdated",
      "instead of ids: every comparison made before one of its branches was replayed again",
    )
    .option("--trace <traceId>", "with --outdated: only the comparisons involving this trace")
    .option("--yes", "confirm the deletion")
    .action(
      async (
        comparisonIds: string[],
        opts: { outdated?: boolean; trace?: string; yes?: boolean },
      ) => {
        if (opts.outdated && comparisonIds.length > 0) {
          throw new CliError("give comparison ids or --outdated, not both", EXIT.usage);
        }
        if (!opts.outdated && opts.trace !== undefined) {
          throw new CliError("--trace goes with --outdated", EXIT.usage);
        }
        if (!opts.outdated && comparisonIds.length === 0) {
          throw new CliError(
            "give the ids of the comparisons to delete, or --outdated for every comparison that a later replay overtook",
            EXIT.usage,
          );
        }
        const api = client();
        const where = opts.trace === undefined ? "" : ` of ${opts.trace}`;
        const what = opts.outdated ? `outdated comparison(s)${where}` : "comparison(s)";
        // The same id twice is one comparison to delete, not a failure the second time.
        const ids = opts.outdated
          ? await outdatedComparisonIds(api, opts.trace)
          : [...new Set(comparisonIds)];
        if (opts.outdated && ids.length === 0) return out(`no outdated comparisons${where}`);
        if (!opts.yes) {
          throw new CliError(`refusing to delete ${ids.length} ${what} without --yes`, EXIT.usage);
        }
        const failures: { id: string; status?: number }[] = [];
        for (const id of ids) {
          try {
            await api.delete(`/api/v1/comparisons/${encodeURIComponent(id)}`);
            out(`deleted ${id}`);
          } catch (error) {
            err(`${id}: ${error instanceof Error ? error.message : String(error)}`);
            failures.push({
              id,
              ...(error instanceof CliError && error.status !== undefined
                ? { status: error.status }
                : {}),
            });
          }
        }
        if (failures.length > 0) {
          throw new CliError(
            `${failures.length} of ${ids.length} ${what} could not be deleted`,
            ids.length === 1 && failures[0]?.status === 404 ? EXIT.notFound : EXIT.error,
          );
        }
        if (opts.outdated) out(`deleted ${ids.length} ${what}`);
      },
    );

  try {
    await program.parseAsync(argv, { from: "user" });
    return EXIT.ok;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (
        error.code === "commander.helpDisplayed" ||
        error.code === "commander.version" ||
        error.code === "commander.help"
      )
        return EXIT.ok;
      return EXIT.usage;
    }
    if (error instanceof CliError) {
      err(`error: ${error.message}`);
      return error.exitCode;
    }
    err(`error: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT.error;
  }
}

/** The ids of every comparison that a later replay overtook, newest first, page by page. */
async function outdatedComparisonIds(
  api: ApiClient,
  traceId: string | undefined,
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.get<Page<Comparison>>("/api/v1/comparisons", {
      traceId,
      stale: "true",
      limit: 100,
      cursor,
    });
    ids.push(...page.items.map((comparison) => comparison.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return ids;
}

async function allEvents(
  api: ApiClient,
  traceId: string,
  branchId: string,
  filter: { q?: string; eventType?: string; severity?: string } = {},
): Promise<ShadowEvent[]> {
  const events: ShadowEvent[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.get<Page<ShadowEvent>>(
      `/api/v1/traces/${encodeURIComponent(traceId)}/events`,
      { branchId, cursor, limit: 1000, ...filter },
    );
    events.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return events;
}

/** Text form of an artifact: strings verbatim, everything else pretty-printed JSON. */
interface MatrixAxis {
  kind: "context" | "tool_result" | "policy";
  name: string;
  values: unknown[];
}
interface MatrixCell {
  axis: MatrixAxis;
  value: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build the axes of a scenario matrix. `--vary key=v1,v2` is one context axis per option;
 * `--vary-tool` and `--vary-policy` take one `name=json` value per option and group repeated
 * names into a single axis, because JSON values may themselves contain commas.
 */
export function matrixAxes(vary: string[], varyTool: string[], varyPolicy: string[]): MatrixAxis[] {
  const axes: MatrixAxis[] = vary.map((item) => {
    const index = item.indexOf("=");
    if (index <= 0) throw new CliError(`--vary expects key=v1,v2 but got '${item}'`, EXIT.usage);
    const key = item.slice(0, index).trim();
    const values = item
      .slice(index + 1)
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v.length > 0)
      .map((v) => parseAssignment(`${key}=${v}`).value);
    if (values.length === 0) throw new CliError(`--vary ${key} has no values`, EXIT.usage);
    return { kind: "context", name: key, values };
  });
  const grouped = (items: string[], kind: "tool_result" | "policy", flag: string): MatrixAxis[] => {
    const byName = new Map<string, MatrixAxis>();
    for (const item of items) {
      let parsed: { key: string; value: unknown };
      try {
        parsed = parseAssignment(item);
      } catch (error) {
        throw new CliError(
          `${flag}: ${error instanceof Error ? error.message : String(error)}`,
          EXIT.usage,
        );
      }
      if (kind === "policy" && !isPlainObject(parsed.value)) {
        throw new CliError(`${flag} value for ${parsed.key} must be a JSON object`, EXIT.usage);
      }
      const axis = byName.get(parsed.key) ?? { kind, name: parsed.key, values: [] };
      axis.values.push(parsed.value);
      byName.set(parsed.key, axis);
    }
    return [...byName.values()];
  };
  return [
    ...axes,
    ...grouped(varyTool, "tool_result", "--vary-tool"),
    ...grouped(varyPolicy, "policy", "--vary-policy"),
  ];
}

function matrixOverride(cell: MatrixCell): Record<string, unknown> {
  switch (cell.axis.kind) {
    case "context":
      return { kind: "context", op: "set", key: cell.axis.name, value: cell.value };
    case "tool_result":
      return { kind: "tool_result", tool: cell.axis.name, occurrence: 1, result: cell.value };
    case "policy":
      return { kind: "policy", policy: cell.axis.name, config: cell.value };
  }
}

interface BatchCliResult {
  matched: number;
  summary: { changed: number; unchanged: number; skipped: number; failed: number };
  results: {
    traceId: string;
    startedAt: string;
    status: "ok" | "skipped" | "failed";
    reason?: string;
    outcome?: {
      base: { label: string } | null;
      target: { label: string } | null;
      changed: boolean;
    };
    firstDivergence?: { sequence: number; summary: string } | null;
    comparisonId?: string;
  }[];
}

/** Parse a lifetime such as `90m`, `12h`, `7d` or `2w` into whole hours (at least one). */
function durationHours(value: string): number {
  const match = /^(\d+)\s*(m|h|d|w)$/i.exec(value.trim());
  if (!match)
    throw new CliError(`--expires expects an age such as 12h or 7d, got '${value}'`, EXIT.usage);
  const amount = Number(match[1]);
  const unit = (match[2] ?? "h").toLowerCase();
  const hours =
    unit === "m" ? amount / 60 : unit === "h" ? amount : unit === "d" ? amount * 24 : amount * 168;
  const rounded = Math.max(1, Math.ceil(hours));
  if (rounded > 24 * 30) throw new CliError("--expires is limited to 30d", EXIT.usage);
  return rounded;
}

/** The OS user name, or undefined when it cannot be read (some containers). */
function defaultActor(): string | undefined {
  try {
    return userInfo().username || undefined;
  } catch {
    return undefined;
  }
}

/** One-line summary of an audit entry's details for the table. */
function auditDetail(entry: AuditEntry): string {
  const d = entry.details;
  const pick = (key: string) => (d[key] === undefined ? undefined : JSON.stringify(d[key]));
  return (
    [
      d.name !== undefined ? `name=${String(d.name)}` : undefined,
      d.status !== undefined ? `status=${String(d.status)}` : undefined,
      d.deleted !== undefined ? `deleted=${pick("deleted")}` : undefined,
      d.changes !== undefined ? `changes=${pick("changes")}` : undefined,
      d.overrides !== undefined ? `overrides=${pick("overrides")}` : undefined,
    ]
      .filter((x): x is string => x !== undefined)
      .join(" ") || JSON.stringify(d)
  );
}

interface CollectionChange {
  collection: Collection;
  added: string[];
  missing: string[];
}

function alertValue(rule: AlertRule, value: number | null): string {
  if (value === null) return "-";
  if (rule.metric === "failure_rate") return `${Math.round(value * 100)}%`;
  if (rule.metric === "total_cost" || rule.metric === "avg_cost") return money(value);
  if (rule.metric === "p95_duration_ms") return duration(value);
  return String(value);
}

/** `current` relative to `previous` as a signed percentage; `new` when there was nothing before. */
function relativeChange(current: number, previous: number): string {
  if (previous === 0) return current === 0 ? "0.0%" : "new";
  return percent((current - previous) / previous);
}

function alertTable(rules: AlertRule[]): string {
  return table(
    ["RULE", "STATE", "SCOPE", "METRIC", "THRESHOLD", "VALUE", "WINDOW", "TRACES", "EVALUATED"],
    rules.map((r) => [
      r.name,
      r.enabled ? r.state : "disabled",
      [r.project, r.agent, r.tag && `#${r.tag}`, r.tool && `tool:${r.tool}`]
        .filter(Boolean)
        .join(" ") || "all agents",
      r.metric,
      r.mode === "baseline"
        ? `${r.threshold}x ${r.lastBaseline === null ? "baseline" : alertValue(r, r.lastBaseline)}`
        : alertValue(r, r.threshold),
      alertValue(r, r.lastValue),
      `${r.windowMinutes}m`,
      r.lastTraces === null ? "-" : String(r.lastTraces),
      r.lastEvaluatedAt ?? "never",
    ]),
  );
}

/** Parse a window such as `30m`, `6h` or `7d` into minutes (1 minute to 30 days). */
function windowMinutes(value: string): number {
  return ageMinutes(value, "--window", 1, 43_200);
}

/** Parse an age such as `30m`, `6h` or `7d` (or `0`) into minutes within `[min, max]`. */
function ageMinutes(value: string, flag: string, min: number, max: number): number {
  const match = /^(\d+)\s*(m|h|d)?$/i.exec(value.trim());
  if (!match || (match[2] === undefined && match[1] !== "0"))
    throw new CliError(`${flag} expects an age such as 30m or 6h, got '${value}'`, EXIT.usage);
  const amount = Number(match[1]);
  const unit = (match[2] ?? "m").toLowerCase();
  const minutes = unit === "m" ? amount : unit === "h" ? amount * 60 : amount * 1440;
  const label = (n: number) => (n % 1440 === 0 && n > 0 ? `${n / 1440}d` : `${n}m`);
  if (minutes < min || minutes > max)
    throw new CliError(`${flag} must be between ${label(min)} and ${label(max)}`, EXIT.usage);
  return minutes;
}

const TREND_METRIC_KEYS = [
  "traces",
  "failed",
  "policyViolations",
  "p95DurationMs",
  "totalEstimatedCost",
  "totalTokens",
] as const;
type TrendMetricKey = (typeof TREND_METRIC_KEYS)[number];

interface CliTrend {
  bucket: string;
  from: string;
  to: string;
  points: ({ start: string; traces: number; failed: number } & Record<
    TrendMetricKey,
    number | null
  >)[];
}

/** Unicode block sparkline scaled to the largest value; zero stays at the lowest block. */
export function sparkline(values: readonly number[]): string {
  const blocks = "▁▂▃▄▅▆▇█";
  const max = Math.max(0, ...values);
  if (max === 0) return blocks[0]?.repeat(values.length) ?? "";
  return values
    .map((v) => blocks[Math.min(7, Math.round((Math.max(0, v) / max) * 7))] ?? "")
    .join("");
}

function progressLine(job: BatchJob): string {
  const p = job.progress;
  return `${p.done}/${p.total} trace(s): ${p.changed} changed, ${p.unchanged} unchanged, ${p.skipped} skipped, ${p.failed} failed`;
}

function artifactText(artifact: Artifact): string {
  return typeof artifact.content === "string"
    ? artifact.content
    : JSON.stringify(artifact.content, null, 2);
}

function nonNegative(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0)
    throw new InvalidArgumentError("expected a non-negative number");
  return n;
}

/** Traces one call takes from a selection at most, as the API caps it. */
const SELECTION_LIMIT = 500;
const GROUP_DIMENSIONS = ["agent", "project", "status", "outcome", "tag", "day"];

/** Commander parser for `--by`: what a summary can be broken down by. */
function groupDimension(value: string): string {
  if (!GROUP_DIMENSIONS.includes(value))
    throw new InvalidArgumentError(`expected one of ${GROUP_DIMENSIONS.join(", ")}`);
  return value;
}

/** Whether a share link still works, ran out or was revoked. */
function shareState(share: TraceShare, now: number = Date.now()): string {
  if (share.revokedAt) return "revoked";
  return Date.parse(share.expiresAt) <= now ? "expired" : "active";
}

/** Commander parser for `--state`: one of the three states of a share link or an API key. */
function lifecycleState(value: string): string {
  if (value !== "active" && value !== "expired" && value !== "revoked")
    throw new InvalidArgumentError("expected 'active', 'expired' or 'revoked'");
  return value;
}

/** Commander parser for `--scope` when listing keys. */
function keyScope(value: string): string {
  if (value !== "ingest" && value !== "read" && value !== "admin")
    throw new InvalidArgumentError("expected 'ingest', 'read' or 'admin'");
  return value;
}

interface ShareListOptions {
  state?: string;
  opened?: boolean;
  unopened?: boolean;
  limit: number;
  json?: boolean;
}

/** Commander parser for `--unused` and `--expiring`: whole days, as `30d`, `4w` or a bare number. */
function dayCount(value: string): number {
  const match = /^(\d+)\s*(d|w)?$/i.exec(value.trim());
  const days = match ? Number(match[1]) * (match[2]?.toLowerCase() === "w" ? 7 : 1) : Number.NaN;
  if (!Number.isInteger(days) || days < 1 || days > 365)
    throw new InvalidArgumentError("expected an age between 1d and 365d, such as 30d or 4w");
  return days;
}

/** Commander parser for `--outcome`: whether a comparison's two branches ended alike. */
function comparisonOutcome(value: string): string {
  if (value !== "changed" && value !== "same")
    throw new InvalidArgumentError("expected 'changed' or 'same'");
  return value;
}

/** Commander parser for cutoff options: ISO timestamps or relative ages. */
function cutoff(value: string): string {
  try {
    return parseCutoff(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function positiveInt(value: string): number {
  const n = Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError("expected a positive integer");
  return n;
}

function describeEvent(e: ShadowEvent): string {
  const parts: string[] = [];
  if (e.durationMs != null) parts.push(duration(e.durationMs));
  if (e.tokenUsage) parts.push(`${e.tokenUsage.totalTokens} tok`);
  if (e.estimatedCost) parts.push(money(e.estimatedCost.amount, e.estimatedCost.currency));
  if (
    e.eventType === "policy.evaluated" &&
    e.output &&
    typeof e.output === "object" &&
    !Array.isArray(e.output)
  ) {
    parts.push(String((e.output as { decision?: unknown }).decision ?? ""));
  }
  if (e.severity === "error" || e.severity === "warn") parts.push(e.severity.toUpperCase());
  return parts.join(" ");
}

function describeOverride(o: Override): string {
  switch (o.kind) {
    case "context":
      return o.op === "set"
        ? `context ${o.key} = ${JSON.stringify(o.value)}`
        : `remove context ${o.key}`;
    case "state":
      return o.op === "set"
        ? `state ${o.path} = ${JSON.stringify(o.value)}`
        : `remove state ${o.path}`;
    case "tool_result":
      return `tool ${o.tool} (#${o.occurrence}) returns ${JSON.stringify(o.result)}`;
    case "tool_error":
      return `tool ${o.tool} (#${o.occurrence}) fails: ${o.error.message}`;
    case "policy":
      return `policy ${o.policy} config ${JSON.stringify(o.config)}`;
  }
}

/** How a fork's most recent replay went, for one cell of the branch table. */
function lastReplayCell(replay: Replay | undefined): string {
  if (!replay) return "never replayed";
  if (replay.status === "completed") return `completed, ${replay.eventCount} events`;
  if (replay.status === "failed") return `failed: ${truncate(replay.error ?? "unknown error", 80)}`;
  return "not finished";
}

function replayLine(replay: Replay, branch: Branch): string {
  return replay.status === "completed"
    ? `replay ${replay.id} completed: ${replay.eventCount} events, outcome "${branch.outcome?.label ?? "-"}", est. cost ${money(branch.metrics.totalEstimatedCost)}, duration ${duration(branch.metrics.durationMs)}`
    : `replay ${replay.id} failed: ${replay.error ?? "unknown error"}`;
}

function policyCounts(c: { allow: number; deny: number; approval_required: number }): string {
  return `${c.allow} allow / ${c.deny} deny / ${c.approval_required} approval`;
}
