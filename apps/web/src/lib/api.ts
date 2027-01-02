import type {
  AlertRule,
  ApiKey,
  ApiKeyScope,
  Artifact,
  AuditEntry,
  AuditSummary,
  BatchJob,
  Branch,
  Collection,
  Comparison,
  Fork,
  ModelPricing,
  Override,
  ReconstructedState,
  Replay,
  SavedView as SharedView,
  ShadowEvent,
  TraceExport,
  TraceShare,
  TraceSummary,
  DiffEntry,
  TraceListQuery,
  TraceGroupBy,
  TraceSelection,
  TraceTotalsBreakdown,
} from "@shadow/schemas";

import type { TrendPoint } from "./trend";

export function apiBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_SHADOW_API_URL ?? "http://localhost:4000").replace(/\/+$/, "");
}

/**
 * Token for APIs started with SHADOW_API_TOKEN. It is embedded in the browser
 * bundle, which is acceptable for the single-user local mode Shadow ships
 * with; see SECURITY.md before sharing a deployment.
 */
export function apiToken(): string | undefined {
  const value = process.env.NEXT_PUBLIC_SHADOW_API_TOKEN;
  return value && value.length > 0 ? value : undefined;
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      method,
      headers: {
        accept: "application/json",
        ...(apiToken() ? { authorization: `Bearer ${apiToken()}` } : {}),
        // Shown as the actor in the audit log; self-reported, like every client's.
        "x-shadow-actor": process.env.NEXT_PUBLIC_SHADOW_ACTOR || "web",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
  } catch (error) {
    throw new ApiRequestError(
      0,
      "network_error",
      `Cannot reach the Shadow API at ${apiBaseUrl()} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!response.ok) {
    const envelope = (parsed ?? {}) as {
      error?: { code?: string; message?: string; details?: unknown; requestId?: string };
    };
    throw new ApiRequestError(
      response.status,
      envelope.error?.code ?? "http_error",
      envelope.error?.message ?? `Request failed with status ${response.status}`,
      envelope.error?.details,
      envelope.error?.requestId,
    );
  }
  return parsed as T;
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : "";
}

export interface TracePage {
  items: TraceSummary[];
  nextCursor: string | null;
  total: number;
}

export interface Facets {
  projects: { slug: string; name: string }[];
  agents: { slug: string; name: string; projectSlug: string }[];
  tags: string[];
  tools: string[];
  /** Outcome kinds in use; absent from an API that predates the outcome filter. */
  outcomes?: string[];
}

export interface TraceDetail {
  trace: TraceSummary;
  branches: Branch[];
}

export interface TreeNode {
  id: string;
  depth: number;
  childCount: number;
  spanDurationMs: number | null;
}

export interface TreeResponse {
  branchId: string;
  events: ShadowEvent[];
  nodes: TreeNode[];
}

export interface EventStateResponse {
  event: { id: string; sequence: number };
  branchId: string;
  before: ReconstructedState & { branchId: string };
  after: ReconstructedState & { branchId: string };
  stateDiff: DiffEntry[];
  contextDiff: DiffEntry[];
}

export type TraceFilters = Partial<Omit<TraceListQuery, "limit" | "cursor">> & {
  limit?: number;
  cursor?: string;
};

export interface MatrixVariant {
  name: string;
  branch: Branch;
  replay: Replay;
  comparisonId: string;
  outcome: {
    base: { kind: string; label: string } | null;
    target: { kind: string; label: string } | null;
    changed: boolean;
  };
  policyChanged: boolean;
  firstDivergence: { sequence: number; reason: string; summary: string } | null;
  deltas: {
    totalEstimatedCost: number;
    durationMs: number;
    totalTokens: number;
    toolCalls: number;
  };
}

export type BatchItem =
  | ({
      traceId: string;
      traceName: string;
      startedAt: string;
      status: "ok";
      forkEventId: string;
    } & MatrixVariant)
  | {
      traceId: string;
      traceName: string;
      startedAt: string;
      status: "skipped" | "failed";
      reason: string;
    };

export interface BatchResult {
  agent: string;
  matched: number;
  summary: { changed: number; unchanged: number; skipped: number; failed: number };
  results: BatchItem[];
}

export interface OverviewTotals {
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

export interface Overview {
  from: string;
  to: string;
  previousFrom: string;
  totals: OverviewTotals;
  previous: OverviewTotals;
  daily: TrendPoint[];
  topAgents: AgentStatsRow[];
}

export interface ModelStatsRow {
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
}

export interface ToolStatsRow {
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
}

export interface AgentStatsRow {
  agentId: string;
  agentSlug: string;
  agentName: string;
  projectSlug: string;
  projectName: string;
  traces: number;
  completed: number;
  failed: number;
  running: number;
  policyViolations: number;
  toolErrors: number;
  avgDurationMs: number | null;
  p95DurationMs: number | null;
  totalEstimatedCost: number;
  avgEstimatedCost: number | null;
  totalTokens: number;
  lastStartedAt: string | null;
}

/** What the API reports under `features` on `/health`; older APIs omit some of these. */
export interface HealthFeatures {
  auth: boolean;
  retention: {
    enabled: boolean;
    days?: number;
    failedDays?: number;
    intervalMinutes?: number;
    keepTag?: string;
    keepCollected?: boolean;
  };
  sampling?: { enabled: boolean; rate: number };
  otlp?: {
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
    /** Outcome kinds a finished trace must end with to notify, when restricted. */
    outcomes?: string[];
    minCost?: number;
  };
  fileExport?: { enabled: boolean; dir?: string };
  s3Export?: { enabled: boolean; bucket?: string; endpoint?: string; prefix?: string };
}

/** What the web app sends to create an alert rule; the API fills in the defaults. */
export interface AlertRuleInput {
  name: string;
  metric: AlertRule["metric"];
  threshold: number;
  mode?: AlertRule["mode"];
  agent?: string;
  project?: string;
  tag?: string;
  tool?: string;
  windowMinutes?: number;
  minTraces?: number;
  keepFiringMinutes?: number;
  baselineWindows?: number;
}

/** A batch counterfactual request; `budget` applies to every replay in the batch. */
export interface BatchRequest {
  agent: string;
  project?: string;
  at: { eventType?: string; name: string };
  overrides: Override[];
  branchName?: string;
  /** Only traces that ended with this outcome kind; `none` for traces without an outcome. */
  outcome?: string;
  limit?: number;
  budget?: { maxEvents?: number; maxCostUsd?: number; maxDurationMs?: number };
}

export const api = {
  views: () => request<{ items: SharedView[] }>("GET", "/api/v1/views"),
  saveView: (body: { name: string; query: string; description?: string }) =>
    request<SharedView>("POST", "/api/v1/views", body),
  deleteView: (viewId: string) =>
    request<void>("DELETE", `/api/v1/views/${encodeURIComponent(viewId)}`),
  overview: (filter: { days?: number; project?: string; collection?: string; to?: string } = {}) =>
    request<Overview>("GET", `/api/v1/stats/overview${query(filter)}`),
  /** Usage per provider and model, most expensive first. */
  modelStats: (
    filter: {
      from?: string;
      to?: string;
      project?: string;
      agent?: string;
      collection?: string;
    } = {},
  ) =>
    request<{ from: string | null; to: string | null; items: ModelStatsRow[] }>(
      "GET",
      `/api/v1/stats/models${query(filter)}`,
    ),
  /** A link that downloads the usage per model as CSV (the browser follows it directly). */
  modelStatsCsvUrl: (
    filter: { from?: string; to?: string; project?: string; collection?: string } = {},
  ) => `${apiBaseUrl()}/api/v1/stats/models${query({ ...filter, format: "csv" })}`,
  /** A link that downloads the usage per tool as CSV (the browser follows it directly). */
  toolStatsCsvUrl: (
    filter: { from?: string; to?: string; project?: string; collection?: string } = {},
  ) => `${apiBaseUrl()}/api/v1/stats/tools${query({ ...filter, format: "csv" })}`,
  /** Usage per tool, busiest first. */
  toolStats: (
    filter: {
      from?: string;
      to?: string;
      project?: string;
      agent?: string;
      collection?: string;
    } = {},
  ) =>
    request<{ from: string | null; to: string | null; items: ToolStatsRow[] }>(
      "GET",
      `/api/v1/stats/tools${query(filter)}`,
    ),
  agentStats: (
    filter: { from?: string; to?: string; project?: string; collection?: string } = {},
  ) =>
    request<{ from: string | null; to: string | null; items: AgentStatsRow[] }>(
      "GET",
      `/api/v1/stats/agents${query(filter)}`,
    ),
  /** A link that downloads the per-agent statistics as CSV (the browser follows it directly). */
  agentStatsCsvUrl: (
    filter: { from?: string; to?: string; project?: string; collection?: string } = {},
  ) => `${apiBaseUrl()}/api/v1/stats/agents${query({ ...filter, format: "csv" })}`,
  listTraces: (filters: TraceFilters) =>
    request<TracePage>(
      "GET",
      `/api/v1/traces${query(filters as Record<string, string | number | undefined>)}`,
    ),
  /** What the traces a selection matches add up to (counts, cost, tokens, latency). */
  traceTotals: (selection: TraceSelection, groupBy?: TraceGroupBy) =>
    request<TraceTotalsBreakdown>(
      "GET",
      `/api/v1/traces/summary${query({ ...(selection as Record<string, string | number | undefined>), groupBy })}`,
    ),
  /** The same totals as a CSV document: one row per group, or one for the whole selection. */
  traceSummaryCsvUrl: (selection: TraceSelection, groupBy?: TraceGroupBy) =>
    `${apiBaseUrl()}/api/v1/traces/summary${query({ ...(selection as Record<string, string | number | undefined>), groupBy, format: "csv" })}`,
  facets: () => request<Facets>("GET", "/api/v1/traces/facets"),
  trace: (traceId: string) =>
    request<TraceDetail>("GET", `/api/v1/traces/${encodeURIComponent(traceId)}`),
  updateTrace: (
    traceId: string,
    body: {
      name?: string;
      tags?: string[];
      addTags?: string[];
      removeTags?: string[];
      metadata?: Record<string, unknown>;
    },
  ) => request<TraceSummary>("PATCH", `/api/v1/traces/${encodeURIComponent(traceId)}`, body),
  deleteTrace: (traceId: string) =>
    request<void>("DELETE", `/api/v1/traces/${encodeURIComponent(traceId)}`),
  tree: (traceId: string, branchId?: string) =>
    request<TreeResponse>(
      "GET",
      `/api/v1/traces/${encodeURIComponent(traceId)}/tree${query({ branchId })}`,
    ),
  eventState: (traceId: string, eventId: string, branchId?: string) =>
    request<EventStateResponse>(
      "GET",
      `/api/v1/traces/${encodeURIComponent(traceId)}/events/${encodeURIComponent(eventId)}/state${query({ branchId })}`,
    ),
  branchState: (branchId: string, sequence?: number) =>
    request<ReconstructedState & { branchId: string }>(
      "GET",
      `/api/v1/branches/${encodeURIComponent(branchId)}/state${query({ sequence })}`,
    ),
  branches: (traceId: string) =>
    request<{ items: Branch[] }>("GET", `/api/v1/traces/${encodeURIComponent(traceId)}/branches`),
  forks: (traceId: string) =>
    request<{ items: Fork[] }>("GET", `/api/v1/traces/${encodeURIComponent(traceId)}/forks`),
  createFork: (
    traceId: string,
    body: { forkEventId: string; parentBranchId?: string; name?: string; overrides: Override[] },
  ) =>
    request<{ branch: Branch; fork: Fork }>(
      "POST",
      `/api/v1/traces/${encodeURIComponent(traceId)}/forks`,
      body,
    ),
  batchCounterfactual: (body: BatchRequest) =>
    request<BatchResult>("POST", "/api/v1/batch/counterfactuals", body),
  startBatchJob: (body: BatchRequest) =>
    request<BatchJob>("POST", "/api/v1/batch/counterfactuals", { ...body, background: true }),
  batchJob: (jobId: string) =>
    request<BatchJob>("GET", `/api/v1/batch/jobs/${encodeURIComponent(jobId)}`),
  cancelBatchJob: (jobId: string) =>
    request<BatchJob>("POST", `/api/v1/batch/jobs/${encodeURIComponent(jobId)}/cancel`, {}),
  forkMatrix: (
    traceId: string,
    body: {
      forkEventId: string;
      parentBranchId?: string;
      variants: { name?: string; overrides: Override[] }[];
    },
  ) =>
    request<{ traceId: string; parentBranchId: string; variants: MatrixVariant[] }>(
      "POST",
      `/api/v1/traces/${encodeURIComponent(traceId)}/forks/matrix`,
      body,
    ),
  /** Every replay of the trace's branches, oldest first. */
  replays: (traceId: string) =>
    request<{ items: Replay[] }>("GET", `/api/v1/traces/${encodeURIComponent(traceId)}/replays`),
  replay: (branchId: string) =>
    request<{ replay: Replay; branch: Branch }>(
      "POST",
      `/api/v1/branches/${encodeURIComponent(branchId)}/replay`,
      { mode: "deterministic" },
    ),
  updateBranch: (branchId: string, body: { name?: string }) =>
    request<Branch>("PATCH", `/api/v1/branches/${encodeURIComponent(branchId)}`, body),
  deleteBranch: (branchId: string) =>
    request<{ deleted: string[] }>("DELETE", `/api/v1/branches/${encodeURIComponent(branchId)}`),
  createComparison: (baseBranchId: string, targetBranchId: string) =>
    request<Comparison>("POST", "/api/v1/comparisons", { baseBranchId, targetBranchId }),
  comparison: (comparisonId: string) =>
    request<Comparison>("GET", `/api/v1/comparisons/${encodeURIComponent(comparisonId)}`),
  deleteComparison: (comparisonId: string) =>
    request<void>("DELETE", `/api/v1/comparisons/${encodeURIComponent(comparisonId)}`),
  agentTrend: (
    agent: string,
    filter: {
      bucket: "day" | "hour";
      project?: string;
      collection?: string;
      from?: string;
      to?: string;
    },
  ) =>
    request<{
      agent: string;
      bucket: "day" | "hour";
      from: string;
      to: string;
      points: TrendPoint[];
    }>("GET", `/api/v1/stats/agents/${encodeURIComponent(agent)}/timeseries${query(filter)}`),
  alertRules: () => request<{ items: AlertRule[] }>("GET", "/api/v1/alerts/rules"),
  /** Send a test notification to the configured webhook and report the delivery. */
  testWebhook: () =>
    request<{
      delivered: boolean;
      status: number | null;
      error: string | null;
      format: string;
      durationMs: number;
    }>("POST", "/api/v1/webhook/test", {}),
  /** Measure a rule against recorded traces now, without storing it. */
  previewAlertRule: (body: AlertRuleInput) =>
    request<{
      value: number | null;
      baseline: number | null;
      traces: number;
      limit: number | null;
      wouldFire: boolean;
    }>("POST", "/api/v1/alerts/preview", body),
  createAlertRule: (body: AlertRuleInput) =>
    request<AlertRule>("POST", "/api/v1/alerts/rules", body),
  updateAlertRule: (
    ruleId: string,
    body: Partial<Pick<AlertRule, "enabled" | "threshold" | "name">>,
  ) => request<AlertRule>("PATCH", `/api/v1/alerts/rules/${encodeURIComponent(ruleId)}`, body),
  deleteAlertRule: (ruleId: string) =>
    request<void>("DELETE", `/api/v1/alerts/rules/${encodeURIComponent(ruleId)}`),
  /**
   * Keys by name; `state`, `unusedDays` and `expiringDays` narrow the list to one state, to
   * idle keys or to working keys that expire within that many days.
   */
  apiKeys: (filter: { state?: string; unusedDays?: number; expiringDays?: number } = {}) =>
    request<{ items: ApiKey[] }>("GET", `/api/v1/keys${query(filter)}`),
  createApiKey: (body: { name: string; scope: ApiKeyScope; project?: string }) =>
    request<{ key: ApiKey; secret: string }>("POST", "/api/v1/keys", body),
  revokeApiKey: (nameOrId: string) =>
    request<ApiKey>("DELETE", `/api/v1/keys/${encodeURIComponent(nameOrId)}`),
  rotateApiKey: (nameOrId: string) =>
    request<{ key: ApiKey; secret: string; retired: ApiKey }>(
      "POST",
      `/api/v1/keys/${encodeURIComponent(nameOrId)}/rotate`,
      {},
    ),
  collections: (traceId?: string) =>
    request<{ items: Collection[] }>("GET", `/api/v1/collections${query({ traceId })}`),
  /** Add or remove tags on traces by id and/or on every trace a selection matches. */
  tagTraces: (body: {
    traceIds?: string[];
    query?: TraceSelection;
    add?: string[];
    remove?: string[];
  }) =>
    request<{ matched: number; updated: string[]; missing: string[] }>(
      "POST",
      "/api/v1/traces/tags",
      body,
    ),
  /** Add traces by id and/or every trace a selection matches (the newest 500). */
  addToCollection: (collection: string, traceIds: string[], query?: TraceSelection) =>
    request<{ collection: Collection; added: string[]; missing: string[]; matched: number }>(
      "POST",
      `/api/v1/collections/${encodeURIComponent(collection)}/traces`,
      { traceIds, ...(query ? { query } : {}) },
    ),
  createCollection: (name: string, traceIds: string[], description?: string) =>
    request<{ collection: Collection; added: string[]; missing: string[] }>(
      "POST",
      "/api/v1/collections",
      { name, traceIds, ...(description ? { description } : {}) },
    ),
  updateCollection: (name: string, body: { name?: string; description?: string | null }) =>
    request<Collection>("PATCH", `/api/v1/collections/${encodeURIComponent(name)}`, body),
  deleteCollection: (name: string) =>
    request<void>("DELETE", `/api/v1/collections/${encodeURIComponent(name)}`),
  removeFromCollection: (collection: string, traceId: string) =>
    request<Collection>(
      "DELETE",
      `/api/v1/collections/${encodeURIComponent(collection)}/traces/${encodeURIComponent(traceId)}`,
    ),
  /** A shared trace bundle; the token in the path is the credential. */
  sharedTrace: (token: string) =>
    request<TraceExport>("GET", `/api/v1/shared/${encodeURIComponent(token)}`),
  auditLog: (filter: {
    action?: string;
    actor?: string;
    targetType?: string;
    targetId?: string;
    from?: string;
    to?: string;
    cursor?: string;
    limit?: number;
  }) =>
    request<{ items: AuditEntry[]; nextCursor: string | null }>(
      "GET",
      `/api/v1/audit${query(filter)}`,
    ),
  /** The matching audit entries counted by action and by actor. */
  auditSummary: (filter: {
    action?: string;
    actor?: string;
    targetType?: string;
    targetId?: string;
    from?: string;
    to?: string;
  }) => request<AuditSummary>("GET", `/api/v1/audit/summary${query(filter)}`),
  /** A link that downloads the filtered audit log as CSV (the browser follows it directly). */
  auditCsvUrl: (filter: {
    action?: string;
    actor?: string;
    targetType?: string;
    targetId?: string;
    from?: string;
    to?: string;
  }) => `${apiBaseUrl()}/api/v1/audit${query({ ...filter, format: "csv" })}`,
  audit: (traceId: string) =>
    request<{ items: AuditEntry[]; nextCursor: string | null }>(
      "GET",
      `/api/v1/audit${query({ traceId, limit: 100 })}`,
    ),
  comparisons: (
    traceId: string,
    filter: { outcome?: "changed" | "same"; stale?: "true" | "false" } = {},
  ) =>
    request<{ items: Comparison[]; nextCursor?: string | null }>(
      "GET",
      `/api/v1/comparisons${query({ traceId, limit: 100, ...filter })}`,
    ),
  /** A link that downloads the saved comparisons involving a trace as CSV. */
  comparisonsCsvUrl: (filter: {
    traceId: string;
    outcome?: "changed" | "same";
    stale?: "true" | "false";
  }) => `${apiBaseUrl()}/api/v1/comparisons${query({ ...filter, format: "csv" })}`,
  createArtifact: (
    traceId: string,
    body: {
      branchId?: string;
      eventId?: string;
      kind: string;
      name: string;
      contentType?: string;
      content: unknown;
    },
  ) => request<Artifact>("POST", `/api/v1/traces/${encodeURIComponent(traceId)}/artifacts`, body),
  deleteArtifact: (traceId: string, artifactId: string) =>
    request<void>(
      "DELETE",
      `/api/v1/traces/${encodeURIComponent(traceId)}/artifacts/${encodeURIComponent(artifactId)}`,
    ),
  artifacts: (traceId: string, filter: { branchId?: string; eventId?: string } = {}) =>
    request<{ items: Artifact[] }>(
      "GET",
      `/api/v1/traces/${encodeURIComponent(traceId)}/artifacts${query({ ...filter, limit: 100 })}`,
    ),
  shares: (traceId: string) =>
    request<{ items: TraceShare[] }>("GET", `/api/v1/traces/${encodeURIComponent(traceId)}/shares`),
  /** Share links across traces, newest first; `opened` is `true` or `false`. */
  allShares: (filter: { state?: string; opened?: string; cursor?: string; limit?: number } = {}) =>
    request<{ items: TraceShare[]; nextCursor: string | null }>(
      "GET",
      `/api/v1/shares${query(filter)}`,
    ),
  /** Creates a read-only link; the token comes back once and is never stored in clear. */
  createShare: (traceId: string, body: { expiresInHours: number; note?: string }) =>
    request<{ share: TraceShare; token: string; path: string }>(
      "POST",
      `/api/v1/traces/${encodeURIComponent(traceId)}/shares`,
      body,
    ),
  /** Revokes every link of the trace that still works; answers the links it revoked. */
  revokeAllShares: (traceId: string) =>
    request<{ items: TraceShare[] }>(
      "DELETE",
      `/api/v1/traces/${encodeURIComponent(traceId)}/shares`,
    ),
  revokeShare: (traceId: string, shareId: string) =>
    request<TraceShare>(
      "DELETE",
      `/api/v1/traces/${encodeURIComponent(traceId)}/shares/${encodeURIComponent(shareId)}`,
    ),
  /**
   * Several traces as newline-delimited `shadow.trace` bundles (one request, one document):
   * the ones named, the newest ones a selection matches, or both.
   */
  exportTracesNdjson: async (body: {
    traceIds?: string[];
    query?: TraceSelection;
    limit?: number;
  }): Promise<string> => {
    const response = await fetch(`${apiBaseUrl()}/api/v1/traces/export`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/x-ndjson",
        ...(apiToken() ? { authorization: `Bearer ${apiToken()}` } : {}),
      },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`export failed with status ${response.status}`);
    return response.text();
  },
  /** The traces matching the explorer's filters as one CSV document. */
  tracesCsvUrl: (filters: TraceFilters) =>
    `${apiBaseUrl()}/api/v1/traces${query({ ...filters, cursor: undefined, limit: undefined, format: "csv" })}`,
  /** Every trace of a collection as newline-delimited `shadow.trace` bundles. */
  collectionExportUrl: (collection: string) =>
    `${apiBaseUrl()}/api/v1/collections/${encodeURIComponent(collection)}/export`,
  exportUrl: (traceId: string) =>
    `${apiBaseUrl()}/api/v1/traces/${encodeURIComponent(traceId)}/export`,
  /** The branch's events (the root branch when `branchId` is omitted) as one CSV document. */
  eventsCsvUrl: (traceId: string, branchId?: string) =>
    `${apiBaseUrl()}/api/v1/traces/${encodeURIComponent(traceId)}/events${query({ branchId, format: "csv" })}`,
  docsUrl: () => `${apiBaseUrl()}/docs`,
  /** The price table applied at ingestion: built-in list prices plus `SHADOW_PRICING_FILE`. */
  pricing: () => request<{ version: string; items: ModelPricing[] }>("GET", "/api/v1/pricing"),
  health: () =>
    request<{
      status: string;
      database: { kind: string; location: string; healthy: boolean };
      agents?: { replayable: string[] };
      features?: HealthFeatures;
    }>("GET", "/health"),
};
