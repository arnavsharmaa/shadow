import { z } from "zod";
import { comparisonSchema } from "./comparison.js";
import {
  agentSchema,
  artifactSchema,
  branchSchema,
  forkSchema,
  projectSchema,
  replayModeSchema,
  replaySchema,
  traceSchema,
  traceStatusSchema,
  ALERT_MODES,
  BATCH_JOB_STATUSES,
  alertMetricSchema,
  apiKeyScopeSchema,
} from "./entities.js";
import { eventSchema, ingestEventSchema } from "./events.js";
import { idSchema } from "./ids.js";
import { jsonObjectSchema, jsonValueSchema } from "./json.js";
import { overrideSchema } from "./overrides.js";
import { SCHEMA_VERSION, schemaVersionSchema } from "./version.js";

/** Consistent error envelope returned by every API error. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    requestId: z.string().optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

export const cursorPageQuerySchema = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

export function pageSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}

export const createProjectBodySchema = projectSchema
  .pick({ slug: true, name: true })
  .extend({ description: z.string().max(2000).optional(), metadata: jsonObjectSchema.optional() });

export const createTraceBodySchema = z.object({
  id: idSchema.optional(),
  project: z.string().min(1).max(64).describe("Project slug; created on first use."),
  agent: z.string().min(1).max(64).describe("Agent slug; created on first use."),
  name: z.string().min(1).max(256),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  tags: z.array(z.string().max(64)).max(64).optional(),
  metadata: jsonObjectSchema.optional(),
});
export type CreateTraceBody = z.infer<typeof createTraceBodySchema>;

export const traceListQuerySchema = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  project: z.string().max(64).optional(),
  agent: z.string().max(64).optional(),
  status: traceStatusSchema.optional(),
  /**
   * Traces whose declared outcome is of this kind (`policy_violation`, `completed`, `error`, or
   * whatever the program reports); `none` matches traces without an outcome.
   */
  outcome: z.string().min(1).max(64).optional(),
  tag: z.string().max(64).optional(),
  tool: z.string().max(128).optional(),
  /** Traces in which this tool raised an error, on any branch. */
  toolError: z.string().max(128).optional(),
  q: z.string().max(256).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  minCost: z.coerce.number().nonnegative().optional(),
  minDurationMs: z.coerce.number().nonnegative().optional(),
  /** Only traces in the collection with this name. */
  collection: z.string().max(64).optional(),
  /**
   * `key=value` matches a top-level metadata entry exactly (`value` as a string, or as JSON
   * when it parses, so `attempt=3` matches the number 3); `key` alone matches its presence.
   */
  meta: z.string().min(1).max(256).optional(),
  sort: z
    .enum([
      "startedAt",
      "durationMs",
      "totalEstimatedCost",
      "totalTokens",
      "toolCalls",
      "toolErrors",
      "name",
    ])
    .default("startedAt"),
  order: z.enum(["asc", "desc"]).default("desc"),
  /** `csv` returns every matching trace (up to 10,000) as one CSV document for spreadsheets. */
  format: z.enum(["json", "csv"]).optional(),
});
export type TraceListQuery = z.infer<typeof traceListQuerySchema>;

/** Trace list parameters a saved view may carry (everything except paging). */
export const SAVED_VIEW_KEYS = [
  "project",
  "agent",
  "status",
  "outcome",
  "tag",
  "tool",
  "toolError",
  "q",
  "from",
  "to",
  "minCost",
  "minDurationMs",
  "collection",
  "meta",
  "sort",
  "order",
] as const;

export type SavedViewKey = (typeof SAVED_VIEW_KEYS)[number];

/**
 * Picked from `SAVED_VIEW_KEYS` itself, so a filter cannot be listed there (and named in the
 * error message) while a view carrying it is refused.
 */
const savedViewFiltersSchema = traceListQuerySchema
  .pick(Object.fromEntries(SAVED_VIEW_KEYS.map((key) => [key, true])) as Record<SavedViewKey, true>)
  .partial()
  .strict();

/**
 * Normalise a saved-view query string: drop paging, sort the keys and reject parameters or
 * values the trace list would not accept. Returns `null` when the query is invalid.
 */
export function normalizeViewQuery(query: string): string | null {
  const text = query.startsWith("?") ? query.slice(1) : query;
  const record: Record<string, string> = {};
  for (const pair of text.split("&")) {
    if (pair === "") continue;
    const index = pair.indexOf("=");
    const key = formDecode(index < 0 ? pair : pair.slice(0, index));
    const value = formDecode(index < 0 ? "" : pair.slice(index + 1));
    if (key === null || value === null) return null;
    if (key === "cursor" || key === "limit") continue;
    if (Object.hasOwn(record, key)) return null;
    record[key] = value;
  }
  if (!savedViewFiltersSchema.safeParse(record).success) return null;
  return Object.keys(record)
    .sort()
    .map((key) => `${formEncode(key)}=${formEncode(record[key] ?? "")}`)
    .join("&");
}

/** `application/x-www-form-urlencoded` decoding, as `URLSearchParams` does it. */
function formDecode(text: string): string | null {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

/** `application/x-www-form-urlencoded` encoding, byte-for-byte what `URLSearchParams` emits. */
function formEncode(text: string): string {
  return encodeURIComponent(text)
    .replace(/%20/g, "+")
    .replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export const saveViewBodySchema = z.object({
  name: z.string().trim().min(1).max(64),
  query: z
    .string()
    .max(2048)
    .transform((value, ctx) => {
      const normalized = normalizeViewQuery(value);
      if (normalized === null) {
        ctx.addIssue({
          code: "custom",
          message: `query must only contain trace list filters (${SAVED_VIEW_KEYS.join(", ")}) with valid values`,
        });
        return z.NEVER;
      }
      return normalized;
    }),
  description: z.string().max(500).optional(),
});
export type SaveViewBody = z.infer<typeof saveViewBodySchema>;

export const ingestEventsBodySchema = z.object({
  branchId: idSchema.optional(),
  events: z.array(ingestEventSchema).min(1).max(5000),
});
export type IngestEventsBody = z.infer<typeof ingestEventsBodySchema>;
export type IngestEventsBodyInput = z.input<typeof ingestEventsBodySchema>;

export const eventListQuerySchema = cursorPageQuerySchema.extend({
  branchId: idSchema.optional(),
  eventType: z.string().max(96).optional(),
  /** Exact event name (tool, model, policy or step name). */
  name: z.string().max(256).optional(),
  severity: z.enum(["debug", "info", "warn", "error"]).optional(),
  /** Case-insensitive substring of the event name or type. */
  q: z.string().max(256).optional(),
  /**
   * Only events with a greater sequence. A stable way for pollers (`shadow traces tail`) to
   * read what is new without decoding cursors; combined with `cursor`, the later one wins.
   */
  afterSequence: z.coerce.number().int().min(-1).optional(),
  /** Include events inherited from parent branches (default true). */
  inherited: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .transform((v) => v === true || v === "true")
    .default(true),
  /** `csv` returns every matching event of the branch as one CSV document (up to 100,000). */
  format: z.enum(["json", "csv"]).default("json"),
});

export const createForkBodySchema = z.object({
  /** Event after which the new branch diverges. */
  forkEventId: idSchema,
  parentBranchId: idSchema.optional(),
  /** Branch name, unique within the trace; surrounding spaces are dropped. */
  name: z.string().trim().min(1).max(128).optional(),
  overrides: z.array(overrideSchema).max(200).default([]),
  metadata: jsonObjectSchema.optional(),
});
export type CreateForkBody = z.infer<typeof createForkBodySchema>;
export type CreateForkBodyInput = z.input<typeof createForkBodySchema>;

/**
 * Partial update of a trace's editable fields. `tags` replaces the whole list;
 * `addTags`/`removeTags` adjust it. `metadata` is merged key-by-key (set a key to
 * `null` to delete it).
 */
export const updateTraceBodySchema = z
  .object({
    name: z.string().min(1).max(256).optional(),
    tags: z.array(z.string().min(1).max(64)).max(64).optional(),
    addTags: z.array(z.string().min(1).max(64)).max(64).optional(),
    removeTags: z.array(z.string().min(1).max(64)).max(64).optional(),
    metadata: z.record(z.string(), jsonValueSchema.nullable()).optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "provide at least one field to update",
  });
export type UpdateTraceBody = z.infer<typeof updateTraceBodySchema>;

/**
 * Bulk deletion for retention: every trace that started before `before` and
 * matches the optional filters. `dryRun` reports what would be deleted.
 */
export const pruneTracesBodySchema = z.object({
  before: z.iso.datetime({ offset: true }),
  project: z.string().max(64).optional(),
  agent: z.string().max(64).optional(),
  status: traceStatusSchema.optional(),
  tag: z.string().max(64).optional(),
  /** Traces carrying this tag are never deleted (retention uses `SHADOW_RETENTION_KEEP_TAG`). */
  excludeTag: z.string().max(64).optional(),
  /** Traces in any collection are never deleted (retention: `SHADOW_RETENTION_KEEP_COLLECTED`). */
  keepCollected: z.boolean().default(false),
  dryRun: z.boolean().default(false),
  limit: z.number().int().min(1).max(10_000).default(1000),
});
export type PruneTracesBody = z.infer<typeof pruneTracesBodySchema>;

/**
 * Batch counterfactual: apply one override set to many recorded traces of an agent,
 * forking each at its first event matching `at`.
 */
export const MAX_SYNC_BATCH = 50;
export const MAX_BACKGROUND_BATCH = 500;

/** Limits that abort a replay once exceeded; the replay then fails with `budget_exceeded`. */
export const replayBudgetSchema = z.object({
  /** Events the replay may produce on the branch. */
  maxEvents: z.number().int().min(1).max(1_000_000).optional(),
  /** Estimated cost (USD) the replayed model calls may accumulate. */
  maxCostUsd: z.number().nonnegative().optional(),
  /** Replayed (virtual) time the run may take, in milliseconds. */
  maxDurationMs: z.number().int().min(1).optional(),
});
export type ReplayBudget = z.infer<typeof replayBudgetSchema>;

export const batchCounterfactualBodySchema = z
  .object({
    agent: z.string().min(1).max(64),
    project: z.string().max(64).optional(),
    at: z.object({
      eventType: z.string().min(1).max(96).default("tool.request"),
      name: z.string().min(1).max(256),
    }),
    overrides: z.array(overrideSchema).min(1).max(200),
    /** Branch name given to every fork (default: the next `fork-N` of each trace). */
    branchName: z.string().trim().min(1).max(128).optional(),
    status: traceStatusSchema.optional(),
    /** Only traces that ended with this outcome kind (`none`: no outcome), as the list filters. */
    outcome: z.string().min(1).max(64).optional(),
    tag: z.string().max(64).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    /** Up to 50 traces synchronously, or up to 500 as a background job. */
    limit: z.number().int().min(1).max(MAX_BACKGROUND_BATCH).default(20),
    /** Applied to every replay in the batch; a replay over budget is a `failed` result. */
    budget: replayBudgetSchema.optional(),
    /** Queue the batch as a job and return `202` right away (see `GET /batch/jobs/:jobId`). */
    background: z.boolean().default(false),
  })
  .superRefine((body, ctx) => {
    if (!body.background && body.limit > MAX_SYNC_BATCH) {
      ctx.addIssue({
        code: "custom",
        path: ["limit"],
        message: `synchronous batches are limited to ${MAX_SYNC_BATCH} traces; set background: true for up to ${MAX_BACKGROUND_BATCH}`,
      });
    }
  });
export type BatchCounterfactualBody = z.infer<typeof batchCounterfactualBodySchema>;

/** Collection names appear in URLs and CLI arguments, so they stay simple. */
const collectionNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\w][\w .:-]*$/, "use letters, digits, spaces and _ . : -");

export const createCollectionBodySchema = z.object({
  name: collectionNameSchema,
  description: z.string().max(500).optional(),
  /** Traces to add straight away. */
  traceIds: z.array(idSchema).max(500).default([]),
});
export type CreateCollectionBody = z.infer<typeof createCollectionBodySchema>;

export const updateCollectionBodySchema = z
  .object({ name: collectionNameSchema, description: z.string().max(500).nullable() })
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: "nothing to update" });
export type UpdateCollectionBody = z.infer<typeof updateCollectionBodySchema>;

/** The explorer's filters without paging and sorting: which traces, not how many or in what order. */
export const traceSelectionSchema = traceListQuerySchema.omit({
  cursor: true,
  limit: true,
  sort: true,
  order: true,
  format: true,
});
export type TraceSelection = z.infer<typeof traceSelectionSchema>;

/** What a selection of traces adds up to: `GET /traces/summary` for the same filters as the list. */
export const traceTotalsSchema = z.object({
  traces: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  policyViolations: z.number().int().nonnegative(),
  /** Failed divided by finished traces; `null` when none has finished. */
  failureRate: z.number().nullable(),
  totalEstimatedCost: z.number().nonnegative(),
  /** Estimated cost per trace; `null` without traces. */
  avgEstimatedCost: z.number().nullable(),
  totalTokens: z.number().nonnegative(),
  modelCalls: z.number().nonnegative(),
  toolCalls: z.number().nonnegative(),
  toolErrors: z.number().nonnegative(),
  /** Over finished traces; `null` when none has finished. */
  avgDurationMs: z.number().nullable(),
  p95DurationMs: z.number().nullable(),
  firstStartedAt: z.string().nullable(),
  lastStartedAt: z.string().nullable(),
});
export type TraceTotals = z.infer<typeof traceTotalsSchema>;

/**
 * What `GET /traces/summary` can break its totals down by: `outcome` is the outcome kind
 * (`none` without one), `tag` each tag a trace carries (so a trace can count in several
 * groups, or in none) and `day` the UTC day a trace started.
 */
export const TRACE_GROUP_BYS = ["agent", "project", "status", "outcome", "tag", "day"] as const;
export type TraceGroupBy = (typeof TRACE_GROUP_BYS)[number];

export const traceSummaryQuerySchema = traceSelectionSchema.extend({
  /** Also answer the totals per agent, project, status, outcome, tag or day among the matches. */
  groupBy: z.enum(TRACE_GROUP_BYS).optional(),
  /** `csv` answers one row per group (or one for the whole selection) for spreadsheets. */
  format: z.enum(["json", "csv"]).optional(),
});
export type TraceSummaryQuery = z.infer<typeof traceSummaryQuerySchema>;

export const traceTotalsBreakdownSchema = traceTotalsSchema.extend({
  /** With `groupBy`: the same totals per group, each under its `key`. */
  groups: z.array(traceTotalsSchema.extend({ key: z.string() })).optional(),
});
export type TraceTotalsBreakdown = z.infer<typeof traceTotalsBreakdownSchema>;

export const collectionTracesBodySchema = z
  .object({
    traceIds: z.array(idSchema).max(500).default([]),
    /** Also add the traces matching these filters, newest first, as the explorer lists them. */
    query: traceSelectionSchema.optional(),
    /** How many of the traces `query` matches to add at most. */
    limit: z.number().int().min(1).max(500).default(500),
  })
  .refine((body) => body.traceIds.length > 0 || body.query !== undefined, {
    message: "traceIds or query is required",
  });
export type CollectionTracesBody = z.infer<typeof collectionTracesBodySchema>;

/** Add or remove tags on many traces at once: by id, by a selection, or both. */
export const tagTracesBodySchema = z
  .object({
    traceIds: z.array(idSchema).max(500).default([]),
    /** Also tag the traces matching these filters, newest first, as the explorer lists them. */
    query: traceSelectionSchema.optional(),
    /** How many of the traces `query` matches to tag at most. */
    limit: z.number().int().min(1).max(500).default(500),
    add: z.array(z.string().min(1).max(64)).max(16).default([]),
    remove: z.array(z.string().min(1).max(64)).max(16).default([]),
  })
  .refine((body) => body.traceIds.length > 0 || body.query !== undefined, {
    message: "traceIds or query is required",
  })
  .refine((body) => body.add.length > 0 || body.remove.length > 0, {
    message: "add or remove is required",
  });
export type TagTracesBody = z.infer<typeof tagTracesBodySchema>;

export const collectionListQuerySchema = z.object({
  /** Only collections that contain this trace. */
  traceId: idSchema.optional(),
});

export const createAlertRuleBodySchema = z.object({
  name: z.string().trim().min(1).max(128),
  agent: z.string().min(1).max(64).optional(),
  project: z.string().min(1).max(64).optional(),
  /** Only traces carrying this tag count, so one rule can watch `prod` and another `staging`. */
  tag: z.string().min(1).max(64).optional(),
  /** Only traces that called this tool count; `tool_errors` then counts this tool's errors. */
  tool: z.string().min(1).max(128).optional(),
  metric: alertMetricSchema,
  /** A value in `threshold` mode, a multiplier of the baseline in `baseline` mode. */
  threshold: z.number().nonnegative(),
  mode: z.enum(ALERT_MODES).default("threshold"),
  /** How many preceding windows form the baseline (baseline mode; default 7). */
  baselineWindows: z.number().int().min(1).max(90).default(7),
  /** 1 minute to 30 days (default 60 minutes). */
  windowMinutes: z.number().int().min(1).max(43_200).default(60),
  minTraces: z.number().int().min(1).max(100_000).default(1),
  /** Minimum time a fired rule keeps firing, 0 to 7 days (default 0). */
  keepFiringMinutes: z.number().int().min(0).max(10_080).default(0),
  enabled: z.boolean().default(true),
});
export type CreateAlertRuleBody = z.infer<typeof createAlertRuleBodySchema>;

export const updateAlertRuleBodySchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    threshold: z.number().nonnegative(),
    baselineWindows: z.number().int().min(1).max(90),
    windowMinutes: z.number().int().min(1).max(43_200),
    minTraces: z.number().int().min(1).max(100_000),
    keepFiringMinutes: z.number().int().min(0).max(10_080),
    /** A tag to scope the rule to; `null` removes the scope. */
    tag: z.string().min(1).max(64).nullable(),
    /** A tool to scope the rule to; `null` removes the scope. */
    tool: z.string().min(1).max(128).nullable(),
    enabled: z.boolean(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: "nothing to update" });
export type UpdateAlertRuleBody = z.infer<typeof updateAlertRuleBodySchema>;

/** Anthropic Messages API content: a plain string or a list of content blocks, kept verbatim. */
const anthropicContentSchema = z.union([
  z.string(),
  z.array(z.looseObject({ type: z.string().min(1).max(64) })).max(2000),
]);

/**
 * A stored Anthropic Messages API conversation to import as a trace: the `messages` array as it
 * was sent to (and returned by) the API, plus the optional `system` prompt and `tools`. Response
 * metadata (`stop_reason`, `usage`, `model`) can be supplied per assistant turn in `responses`,
 * in the order the assistant messages appear.
 */
export const importAnthropicBodySchema = z.object({
  /** Project slug (default `anthropic`, or the project an ingest key is pinned to). */
  project: z.string().min(1).max(64).optional(),
  agent: z.string().min(1).max(64).default("claude-agent"),
  name: z.string().min(1).max(256).optional(),
  traceId: idSchema.optional(),
  tags: z.array(z.string().min(1).max(64)).max(32).default([]),
  metadata: jsonObjectSchema.optional(),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  model: z.string().min(1).max(128).optional(),
  system: anthropicContentSchema.optional(),
  tools: z
    .array(z.looseObject({ name: z.string().min(1).max(128) }))
    .max(500)
    .optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant", "system"]),
        content: anthropicContentSchema,
      }),
    )
    .min(1)
    .max(2000),
  responses: z
    .array(
      z.looseObject({
        id: z.string().max(128).optional(),
        model: z.string().max(128).optional(),
        stop_reason: z.string().max(64).nullable().optional(),
        usage: z
          .looseObject({
            input_tokens: z.number().int().nonnegative().optional(),
            output_tokens: z.number().int().nonnegative().optional(),
            cache_read_input_tokens: z.number().int().nonnegative().nullable().optional(),
            cache_creation_input_tokens: z.number().int().nonnegative().nullable().optional(),
          })
          .optional(),
      }),
    )
    .max(2000)
    .optional(),
});
export type ImportAnthropicBody = z.infer<typeof importAnthropicBodySchema>;

/**
 * A stored OpenAI Chat Completions conversation to import as a trace: the `messages` array as it
 * was sent to (and returned by) the API, with `tool_calls` and `tool` messages kept verbatim,
 * plus the optional `tools`. Response metadata (`finish_reason`, `usage`, `model`, `id`) can be
 * supplied per assistant turn in `responses`, in order.
 */
export const importOpenAIBodySchema = z.object({
  /** Project slug (default `openai`, or the project an ingest key is pinned to). */
  project: z.string().min(1).max(64).optional(),
  agent: z.string().min(1).max(64).default("gpt-agent"),
  name: z.string().min(1).max(256).optional(),
  traceId: idSchema.optional(),
  tags: z.array(z.string().min(1).max(64)).max(32).default([]),
  metadata: jsonObjectSchema.optional(),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  model: z.string().min(1).max(128).optional(),
  tools: z
    .array(
      z.looseObject({
        type: z.string().max(64).optional(),
        name: z.string().min(1).max(128).optional(),
        function: z.looseObject({ name: z.string().min(1).max(128) }).optional(),
      }),
    )
    .max(500)
    .optional(),
  messages: z
    .array(
      z.looseObject({
        role: z.enum(["system", "developer", "user", "assistant", "tool"]),
        content: jsonValueSchema.optional(),
        tool_calls: z
          .array(
            z.looseObject({
              id: z.string().max(128).optional(),
              type: z.string().max(64).optional(),
              function: z
                .looseObject({
                  name: z.string().max(128).optional(),
                  arguments: z.string().max(200_000).optional(),
                })
                .optional(),
            }),
          )
          .max(200)
          .optional(),
        tool_call_id: z.string().max(128).optional(),
      }),
    )
    .min(1)
    .max(2000),
  responses: z
    .array(
      z.looseObject({
        id: z.string().max(128).optional(),
        model: z.string().max(128).optional(),
        finish_reason: z.string().max(64).nullable().optional(),
        usage: z
          .looseObject({
            prompt_tokens: z.number().int().nonnegative().optional(),
            completion_tokens: z.number().int().nonnegative().optional(),
            total_tokens: z.number().int().nonnegative().optional(),
            prompt_tokens_details: z
              .looseObject({ cached_tokens: z.number().int().nonnegative().nullable().optional() })
              .nullable()
              .optional(),
          })
          .optional(),
      }),
    )
    .max(2000)
    .optional(),
});
export type ImportOpenAIBody = z.infer<typeof importOpenAIBodySchema>;

export const MAX_API_KEY_DAYS = 365;

export const createApiKeyBodySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[\w][\w .:-]*$/, "use letters, digits, spaces and _ . : -"),
  scope: apiKeyScopeSchema.default("ingest"),
  /** Pin an `ingest` or `read` key to one project slug. */
  project: z.string().min(1).max(64).optional(),
  /** Make the key expire after this many days (at most a year); omitted keys never expire. */
  expiresInDays: z.number().int().min(1).max(MAX_API_KEY_DAYS).optional(),
});
export type CreateApiKeyBody = z.infer<typeof createApiKeyBodySchema>;

/** A key works (`active`) until it passes `expiresAt` (`expired`) or is revoked (`revoked`). */
export const API_KEY_STATES = ["active", "expired", "revoked"] as const;

/** Which keys to list: all, or those in one state, with one scope or pinned to one project. */
export const apiKeyListQuerySchema = z.object({
  state: z.enum(API_KEY_STATES).optional(),
  scope: apiKeyScopeSchema.optional(),
  project: z.string().min(1).max(64).optional(),
  /** Only keys not used in the last N days; a key that was never used counts from its creation. */
  unusedDays: z.coerce.number().int().min(1).max(365).optional(),
  /** Only keys that still work and run out within the next N days; a key without an expiry never does. */
  expiringDays: z.coerce.number().int().min(1).max(365).optional(),
});
export type ApiKeyListQuery = z.infer<typeof apiKeyListQuerySchema>;

export const MAX_SHARE_HOURS = 24 * 30;

export const createShareBodySchema = z.object({
  /** Lifetime of the link in hours (default 7 days, at most 30 days). */
  expiresInHours: z
    .number()
    .int()
    .min(1)
    .max(MAX_SHARE_HOURS)
    .default(24 * 7),
  note: z.string().max(500).optional(),
});
export type CreateShareBody = z.infer<typeof createShareBodySchema>;

/** A link works (`active`) until it passes `expiresAt` (`expired`) or is revoked (`revoked`). */
export const SHARE_STATES = ["active", "expired", "revoked"] as const;
export type ShareState = (typeof SHARE_STATES)[number];

/** Share links across traces: all of them, or only those in one state. */
export const shareListQuerySchema = cursorPageQuerySchema.extend({
  state: z.enum(SHARE_STATES).optional(),
  /** `true` keeps the links somebody opened at least once, `false` the ones nobody did. */
  opened: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .transform((v) => v === true || v === "true")
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type ShareListQuery = z.infer<typeof shareListQuerySchema>;

export const auditListQuerySchema = cursorPageQuerySchema.extend({
  traceId: idSchema.optional(),
  /** One action such as `key.revoked`, or a group with a trailing `.*` such as `key.*`. */
  action: z.string().max(64).optional(),
  actor: z.string().max(128).optional(),
  /** Only entries about this kind of resource, e.g. `collection`, `alert` or `key`. */
  targetType: z.string().max(32).optional(),
  /** Only entries about the resource with this id. */
  targetId: z.string().max(128).optional(),
  /** Only entries recorded at or after this instant. */
  from: z.iso.datetime({ offset: true }).optional(),
  /** Only entries recorded at or before this instant. */
  to: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  /** `csv` streams every matching entry (newest first, up to 10,000) as a CSV document. */
  format: z.enum(["json", "csv"]).default("json"),
});
export type AuditListQuery = z.infer<typeof auditListQuerySchema>;

/** The filters of the audit listing without paging: what a summary counts. */
export const auditSummaryQuerySchema = auditListQuerySchema.omit({
  cursor: true,
  limit: true,
  format: true,
});
export type AuditSummaryQuery = z.infer<typeof auditSummaryQuerySchema>;

/** How many audit entries match, the time they span, and who did what most. */
export const auditSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  /** When the oldest and the newest matching entry were recorded; `null` when none match. */
  firstAt: z.iso.datetime({ offset: true }).nullable(),
  lastAt: z.iso.datetime({ offset: true }).nullable(),
  /** Every action that occurs, most frequent first. */
  actions: z.array(z.object({ action: z.string().max(64), count: z.number().int().positive() })),
  /** The busiest actors, most entries first; the list is capped, `total` is not. */
  actors: z.array(z.object({ actor: z.string().max(128), count: z.number().int().positive() })),
});
export type AuditSummary = z.infer<typeof auditSummarySchema>;

export const batchJobListQuerySchema = z.object({
  status: z.enum(BATCH_JOB_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Scenario matrix: fork one event once per variant, replay and compare each. */
export const forkMatrixBodySchema = z.object({
  forkEventId: idSchema,
  parentBranchId: idSchema.optional(),
  variants: z
    .array(
      z.object({
        /** Branch name; defaults to the next `fork-N`. */
        name: z.string().trim().min(1).max(128).optional(),
        overrides: z.array(overrideSchema).min(1).max(200),
      }),
    )
    .min(1)
    .max(20),
  /** Applied to every variant's replay. */
  budget: replayBudgetSchema.optional(),
});
export type ForkMatrixBody = z.infer<typeof forkMatrixBodySchema>;

export const updateBranchBodySchema = z.object({
  /** Unique within the trace, like the name a fork is created with; surrounding spaces are dropped. */
  name: z.string().trim().min(1).max(128).optional(),
  metadata: jsonObjectSchema.optional(),
});

export const replayRequestBodySchema = z.object({
  mode: replayModeSchema.default("deterministic"),
  budget: replayBudgetSchema.optional(),
});

export const branchStateQuerySchema = z.object({
  /** Reconstruct state as of this event (inclusive). Defaults to the latest. */
  eventId: idSchema.optional(),
  sequence: z.coerce.number().int().min(-1).optional(),
});

export const createArtifactBodySchema = z.object({
  branchId: idSchema.optional(),
  eventId: idSchema.optional(),
  kind: z.string().min(1).max(64),
  name: z.string().min(1).max(256),
  contentType: z.string().min(1).max(128).default("application/json"),
  content: jsonValueSchema,
});
export type CreateArtifactBody = z.infer<typeof createArtifactBodySchema>;
export type CreateArtifactBodyInput = z.input<typeof createArtifactBodySchema>;

export const artifactListQuerySchema = z.object({
  branchId: idSchema.optional(),
  eventId: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const createComparisonBodySchema = z.object({
  baseBranchId: idSchema,
  targetBranchId: idSchema,
});

export const comparisonListQuerySchema = cursorPageQuerySchema.extend({
  traceId: idSchema.optional(),
  branchId: idSchema.optional(),
  /** Only comparisons whose target ended differently from the base (`changed`) or alike (`same`). */
  outcome: z.enum(["changed", "same"]).optional(),
  /**
   * Only comparisons that a later replay of one of their branches has overtaken (`true`), or
   * only those that are still about the events on their branches (`false`).
   */
  stale: z.enum(["true", "false"]).optional(),
  /** `csv` answers every matching comparison (newest first, up to 5,000) as one row each. */
  format: z.enum(["json", "csv"]).default("json"),
});
export type ComparisonListQuery = z.infer<typeof comparisonListQuerySchema>;

/** Portable, self-contained export of a trace and all its branches. */
export const traceExportSchema = z.object({
  format: z.literal("shadow.trace"),
  schemaVersion: schemaVersionSchema.default(SCHEMA_VERSION),
  exportedAt: z.iso.datetime({ offset: true }),
  project: projectSchema.pick({ slug: true, name: true, description: true, metadata: true }),
  agent: agentSchema.pick({ slug: true, name: true, description: true, metadata: true }),
  trace: traceSchema,
  branches: z.array(branchSchema),
  forks: z.array(forkSchema),
  replays: z.array(replaySchema),
  events: z.array(eventSchema).max(500_000),
  comparisons: z.array(comparisonSchema).default([]),
  artifacts: z.array(artifactSchema).default([]),
});
export type TraceExport = z.infer<typeof traceExportSchema>;
export type TraceExportInput = z.input<typeof traceExportSchema>;

export const importTraceBodySchema = z.object({
  bundle: traceExportSchema,
  /** `keep` fails on id collisions; `regenerate` assigns fresh ids. */
  idStrategy: z.enum(["keep", "regenerate"]).default("keep"),
});

/** Several traces at once, as newline-delimited bundles: by id, by a selection, or both. */
export const exportTracesBodySchema = z
  .object({
    traceIds: z.array(idSchema).max(500).default([]),
    /** Also export the traces matching these filters, newest first, as the explorer lists them. */
    query: traceSelectionSchema.optional(),
    /** How many of the traces `query` matches to export at most. */
    limit: z.number().int().min(1).max(500).default(500),
  })
  .refine((body) => body.traceIds.length > 0 || body.query !== undefined, {
    message: "traceIds or query is required",
  });
export type ExportTracesBody = z.infer<typeof exportTracesBodySchema>;
