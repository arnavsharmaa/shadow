import type { TraceStatus } from "@shadow/schemas";
import { and, asc, desc, eq, gte, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import { agents, collectionTraces, collections, events, projects, traces } from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { ServiceContext } from "./context.js";
import { isoOrNull } from "./mappers.js";

export interface AgentStatsQuery {
  from?: string;
  to?: string;
  project?: string;
  /** Only traces in the collection with this name. */
  collection?: string;
}

export interface AgentStats {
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

const num = (value: unknown): number => Number(value ?? 0) || 0;
const nullableNum = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

/**
 * Per-agent aggregates over traces started in a time range: volume, failure and
 * policy-violation counts, latency (mean and p95), estimated cost and tokens.
 * Computed in SQL from the trace rows' stored metrics, so it stays cheap as the
 * event table grows.
 */
export async function agentStats(
  ctx: ServiceContext,
  query: AgentStatsQuery,
): Promise<AgentStats[]> {
  const filters: SQL[] = [];
  if (query.from) filters.push(gte(traces.startedAt, query.from));
  if (query.to) filters.push(lte(traces.startedAt, query.to));
  if (query.project) filters.push(eq(projects.slug, query.project));
  if (query.collection) filters.push(inCollection(query.collection));
  const cost = sql<number>`coalesce((${traces.metrics}->>'totalEstimatedCost')::float, 0)`;
  const durationMs = sql<number>`coalesce(${traces.durationMs}, (${traces.metrics}->>'durationMs')::float, 0)`;
  const base = ctx.handle.db
    .select({
      agentId: agents.id,
      agentSlug: agents.slug,
      agentName: agents.name,
      projectSlug: projects.slug,
      projectName: projects.name,
      traces: sql<number>`count(*)`,
      completed: sql<number>`count(*) filter (where ${traces.status} = 'completed')`,
      failed: sql<number>`count(*) filter (where ${traces.status} = 'failed')`,
      running: sql<number>`count(*) filter (where ${traces.status} = 'running')`,
      policyViolations: sql<number>`count(*) filter (where ${traces.outcome}->>'kind' = 'policy_violation')`,
      toolErrors: sql<number>`coalesce(sum((${traces.metrics}->>'toolErrors')::float), 0)`,
      avgDurationMs: sql<number | null>`avg(${durationMs})`,
      p95DurationMs: sql<
        number | null
      >`percentile_cont(0.95) within group (order by ${durationMs})`,
      totalEstimatedCost: sql<number>`coalesce(sum(${cost}), 0)`,
      avgEstimatedCost: sql<number | null>`avg(${cost})`,
      totalTokens: sql<number>`coalesce(sum((${traces.metrics}->>'totalTokens')::float), 0)`,
      lastStartedAt: sql<string | null>`max(${traces.startedAt})`,
    })
    .from(traces)
    .innerJoin(agents, eq(agents.id, traces.agentId))
    .innerJoin(projects, eq(projects.id, traces.projectId));
  const rows = await (filters.length > 0 ? base.where(and(...filters)) : base)
    .groupBy(agents.id, agents.slug, agents.name, projects.slug, projects.name)
    .orderBy(desc(sql`count(*)`), agents.slug);
  return rows.map((row) => ({
    agentId: row.agentId,
    agentSlug: row.agentSlug,
    agentName: row.agentName,
    projectSlug: row.projectSlug,
    projectName: row.projectName,
    traces: num(row.traces),
    completed: num(row.completed),
    failed: num(row.failed),
    running: num(row.running),
    policyViolations: num(row.policyViolations),
    toolErrors: num(row.toolErrors),
    avgDurationMs: nullableNum(row.avgDurationMs),
    p95DurationMs: nullableNum(row.p95DurationMs),
    totalEstimatedCost: num(row.totalEstimatedCost),
    avgEstimatedCost: nullableNum(row.avgEstimatedCost),
    totalTokens: num(row.totalTokens),
    lastStartedAt: isoOrNull(row.lastStartedAt),
  }));
}

export type TrendBucket = "hour" | "day";

export interface AgentTrendQuery {
  bucket: TrendBucket;
  from?: string;
  to?: string;
  project?: string;
  /** Only traces in the collection with this name. */
  collection?: string;
}

export interface AgentTrendPoint {
  /** Start of the bucket (UTC). */
  start: string;
  traces: number;
  completed: number;
  failed: number;
  policyViolations: number;
  avgDurationMs: number | null;
  p95DurationMs: number | null;
  totalEstimatedCost: number;
  totalTokens: number;
}

export interface AgentTrend {
  agent: string;
  project: string | null;
  bucket: TrendBucket;
  from: string;
  to: string;
  points: AgentTrendPoint[];
}

const BUCKET_MS: Record<TrendBucket, number> = { hour: 3_600_000, day: 86_400_000 };
const DEFAULT_SPAN: Record<TrendBucket, number> = { hour: 48, day: 30 };
export const MAX_TREND_POINTS = 1000;

function truncateUtc(ms: number, bucket: TrendBucket): number {
  return Math.floor(ms / BUCKET_MS[bucket]) * BUCKET_MS[bucket];
}

/**
 * One agent's traces grouped into hourly or daily UTC buckets, with every bucket in the range
 * present (empty ones as zeros) so charts need no gap handling. Defaults to the last 30 days
 * (daily) or 48 hours (hourly); at most 1000 buckets.
 */
export async function agentTrend(
  ctx: ServiceContext,
  agentSlug: string,
  query: AgentTrendQuery,
): Promise<AgentTrend> {
  const agentFilters: SQL[] = [eq(agents.slug, agentSlug)];
  if (query.project) agentFilters.push(eq(projects.slug, query.project));
  const matching = await ctx.handle.db
    .select({ id: agents.id })
    .from(agents)
    .innerJoin(projects, eq(projects.id, agents.projectId))
    .where(and(...agentFilters));
  if (matching.length === 0) throw ApiError.notFound("agent", agentSlug);
  const scope: SQL[] = [
    inArray(
      traces.agentId,
      matching.map((m) => m.id),
    ),
  ];
  if (query.collection) scope.push(inCollection(query.collection));
  const series = await trendSeries(ctx, query, scope);
  return { agent: agentSlug, project: query.project ?? null, ...series };
}

/** Bucketed series over the traces matching `scope` (an agent, a project, or everything). */
async function trendSeries(
  ctx: ServiceContext,
  query: AgentTrendQuery,
  scope: SQL[],
): Promise<Pick<AgentTrend, "bucket" | "from" | "to" | "points">> {
  const step = BUCKET_MS[query.bucket];
  const toMs = query.to ? Date.parse(query.to) : ctx.clock.now();
  const fromMs = query.from ? Date.parse(query.from) : toMs - DEFAULT_SPAN[query.bucket] * step;
  if (fromMs > toMs) throw ApiError.badRequest("from must not be after to");
  const first = truncateUtc(fromMs, query.bucket);
  const last = truncateUtc(toMs, query.bucket);
  const count = (last - first) / step + 1;
  if (count > MAX_TREND_POINTS) {
    throw ApiError.badRequest(
      `the range covers ${count} ${query.bucket}s; at most ${MAX_TREND_POINTS} buckets are returned`,
    );
  }

  const unit = sql.raw(`'${query.bucket}'`);
  const bucketStart = sql<string>`date_trunc(${unit}, ${traces.startedAt} at time zone 'UTC') at time zone 'UTC'`;
  const cost = sql<number>`coalesce((${traces.metrics}->>'totalEstimatedCost')::float, 0)`;
  const durationMs = sql<number>`coalesce(${traces.durationMs}, (${traces.metrics}->>'durationMs')::float, 0)`;
  const rows = await ctx.handle.db
    .select({
      start: bucketStart,
      traces: sql<number>`count(*)`,
      completed: sql<number>`count(*) filter (where ${traces.status} = 'completed')`,
      failed: sql<number>`count(*) filter (where ${traces.status} = 'failed')`,
      policyViolations: sql<number>`count(*) filter (where ${traces.outcome}->>'kind' = 'policy_violation')`,
      avgDurationMs: sql<number | null>`avg(${durationMs})`,
      p95DurationMs: sql<
        number | null
      >`percentile_cont(0.95) within group (order by ${durationMs})`,
      totalEstimatedCost: sql<number>`coalesce(sum(${cost}), 0)`,
      totalTokens: sql<number>`coalesce(sum((${traces.metrics}->>'totalTokens')::float), 0)`,
    })
    .from(traces)
    .where(
      and(
        ...scope,
        gte(traces.startedAt, new Date(first).toISOString()),
        lt(traces.startedAt, new Date(last + step).toISOString()),
      ),
    )
    .groupBy(bucketStart);

  const byStart = new Map(rows.map((row) => [Date.parse(isoOrNull(row.start) ?? ""), row]));
  const points: AgentTrendPoint[] = [];
  for (let at = first; at <= last; at += step) {
    const row = byStart.get(at);
    points.push({
      start: new Date(at).toISOString(),
      traces: num(row?.traces),
      completed: num(row?.completed),
      failed: num(row?.failed),
      policyViolations: num(row?.policyViolations),
      avgDurationMs: row ? nullableNum(row.avgDurationMs) : null,
      p95DurationMs: row ? nullableNum(row.p95DurationMs) : null,
      totalEstimatedCost: num(row?.totalEstimatedCost),
      totalTokens: num(row?.totalTokens),
    });
  }
  return {
    bucket: query.bucket,
    from: new Date(first).toISOString(),
    to: new Date(last + step).toISOString(),
    points,
  };
}

export interface ModelStatsQuery {
  from?: string;
  to?: string;
  project?: string;
  agent?: string;
  /** Only traces in the collection with this name. */
  collection?: string;
  /** Only traces in this state. */
  status?: TraceStatus;
  /** Only traces that ended with this outcome kind; `none` for traces without an outcome. */
  outcome?: string;
}

/** Which traces a usage query covers; the model and tool aggregates share these conditions. */
function usageScope(query: ModelStatsQuery): SQL[] {
  const filters: SQL[] = [];
  if (query.from) filters.push(gte(traces.startedAt, query.from));
  if (query.to) filters.push(lte(traces.startedAt, query.to));
  if (query.project) filters.push(eq(projects.slug, query.project));
  if (query.agent) filters.push(eq(agents.slug, query.agent));
  if (query.collection) filters.push(inCollection(query.collection));
  if (query.status) filters.push(eq(traces.status, query.status));
  if (query.outcome) {
    filters.push(sql`coalesce(${traces.outcome}->>'kind', 'none') = ${query.outcome}`);
  }
  return filters;
}

/** Traces that are in the named collection (an unknown name matches nothing). */
function inCollection(name: string): SQL {
  return sql`exists (select 1 from ${collectionTraces} inner join ${collections} on ${collections.id} = ${collectionTraces.collectionId} where ${collectionTraces.traceId} = ${traces.id} and ${collections.name} = ${name})`;
}

/** Usage of one model across the matching traces (every branch, replays included). */
export interface ModelStats {
  provider: string;
  model: string;
  /** Model requests recorded. */
  calls: number;
  /** Traces the model was used in. */
  traces: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Sum of the responses' estimated costs; responses without a price count as zero. */
  estimatedCost: number;
  /** How many of the calls carried a cost estimate. */
  pricedCalls: number;
  lastUsedAt: string | null;
}

/**
 * Model requests grouped by provider and model, with the token usage and estimated cost of
 * the responses that answered them (matched by span), most expensive first. Tells which models
 * the spend goes to and which run unpriced.
 */
export async function modelStats(
  ctx: ServiceContext,
  query: ModelStatsQuery,
): Promise<ModelStats[]> {
  const filters: SQL[] = [eq(events.eventType, "model.request")];
  filters.push(...usageScope(query));
  const provider = sql<string>`coalesce(${events.input}->>'provider', 'unknown')`;
  const model = sql<string>`coalesce(${events.input}->>'model', 'unknown')`;
  const response = sql`(
    select e.token_usage as token_usage, e.estimated_cost as estimated_cost
    from ${events} e
    where e.trace_id = ${events.traceId}
      and e.span_id = ${events.spanId}
      and e.event_type = 'model.response'
    order by e.sequence asc
    limit 1
  )`;
  const rows = await ctx.handle.db
    .select({
      provider,
      model,
      calls: sql<number>`count(*)`,
      traces: sql<number>`count(distinct ${events.traceId})`,
      inputTokens: sql<number>`coalesce(sum((r.token_usage->>'inputTokens')::float), 0)`,
      outputTokens: sql<number>`coalesce(sum((r.token_usage->>'outputTokens')::float), 0)`,
      totalTokens: sql<number>`coalesce(sum((r.token_usage->>'totalTokens')::float), 0)`,
      estimatedCost: sql<number>`coalesce(sum((r.estimated_cost->>'amount')::float), 0)`,
      pricedCalls: sql<number>`count(r.estimated_cost)`,
      lastUsedAt: sql<string | null>`max(${events.timestamp})`,
    })
    .from(events)
    .innerJoin(traces, eq(traces.id, events.traceId))
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId))
    .leftJoin(sql`lateral ${response} r`, sql`true`)
    .where(and(...filters))
    .groupBy(provider, model)
    .orderBy(
      desc(sql`coalesce(sum((r.estimated_cost->>'amount')::float), 0)`),
      desc(sql`count(*)`),
    );
  return rows.map((row) => ({
    provider: row.provider,
    model: row.model,
    calls: num(row.calls),
    traces: num(row.traces),
    inputTokens: num(row.inputTokens),
    outputTokens: num(row.outputTokens),
    totalTokens: num(row.totalTokens),
    estimatedCost: num(row.estimatedCost),
    pricedCalls: num(row.pricedCalls),
    lastUsedAt: isoOrNull(row.lastUsedAt),
  }));
}

/** Usage of one tool across the matching traces (every branch, replays included). */
export interface ToolStats {
  tool: string;
  /** Finished tool calls: responses plus errors. */
  calls: number;
  /** Traces the tool was called in. */
  traces: number;
  /** Calls that ended in a `tool.error`. */
  errors: number;
  /** Errors raised because a guard policy blocked the call (part of `errors`). */
  blocked: number;
  /** Errors divided by calls. */
  errorRate: number;
  avgDurationMs: number | null;
  p95DurationMs: number | null;
  /** Sum of the tool results' estimated costs; most tools report none. */
  estimatedCost: number;
  lastUsedAt: string | null;
}

export type ToolStatsQuery = ModelStatsQuery;

/** Error code the runtime puts on a `tool.error` raised by a guard policy. */
const POLICY_BLOCKED_CODE = "policy_blocked";

/**
 * Per-tool aggregates over the tool calls of the traces started in a time range: how often
 * each tool was called, in how many traces, how often it failed (and how often a guard policy
 * blocked it), its latency and what it cost. Counts finished calls (`tool.response` and
 * `tool.error` events) of every branch, so replays are included; a call still waiting for its
 * result is not counted. Busiest tool first.
 */
export async function toolStats(ctx: ServiceContext, query: ToolStatsQuery): Promise<ToolStats[]> {
  const filters: SQL[] = [inArray(events.eventType, ["tool.response", "tool.error"])];
  filters.push(...usageScope(query));
  const isError = sql`${events.eventType} = 'tool.error'`;
  const rows = await ctx.handle.db
    .select({
      tool: events.name,
      calls: sql<number>`count(*)`,
      traces: sql<number>`count(distinct ${events.traceId})`,
      errors: sql<number>`count(*) filter (where ${isError})`,
      blocked: sql<number>`count(*) filter (where ${isError} and ${events.output}->'error'->>'code' = ${POLICY_BLOCKED_CODE})`,
      avgDurationMs: sql<number | null>`avg(${events.durationMs})`,
      p95DurationMs: sql<
        number | null
      >`percentile_cont(0.95) within group (order by ${events.durationMs})`,
      estimatedCost: sql<number>`coalesce(sum((${events.estimatedCost}->>'amount')::float), 0)`,
      lastUsedAt: sql<string | null>`max(${events.timestamp})`,
    })
    .from(events)
    .innerJoin(traces, eq(traces.id, events.traceId))
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId))
    .where(and(...filters))
    .groupBy(events.name)
    .orderBy(desc(sql`count(*)`), asc(events.name));
  return rows.map((row) => {
    const calls = num(row.calls);
    const errors = num(row.errors);
    return {
      tool: row.tool,
      calls,
      traces: num(row.traces),
      errors,
      blocked: num(row.blocked),
      errorRate: calls === 0 ? 0 : errors / calls,
      avgDurationMs: nullableNum(row.avgDurationMs),
      p95DurationMs: nullableNum(row.p95DurationMs),
      estimatedCost: num(row.estimatedCost),
      lastUsedAt: isoOrNull(row.lastUsedAt),
    };
  });
}

export interface OverviewTotals {
  traces: number;
  completed: number;
  failed: number;
  running: number;
  /** Failed divided by finished traces, or `null` with nothing finished. */
  failureRate: number | null;
  policyViolations: number;
  toolErrors: number;
  totalEstimatedCost: number;
  totalTokens: number;
  p95DurationMs: number | null;
  agents: number;
}

export interface OverviewQuery {
  /** Window length in days (1 to 90, default 14), ending at `to` (default now). */
  days: number;
  to?: string;
  project?: string;
  /** Only traces in the collection with this name. */
  collection?: string;
}

export interface Overview {
  from: string;
  to: string;
  previousFrom: string;
  totals: OverviewTotals;
  /** The same totals for the window of the same length just before `from`. */
  previous: OverviewTotals;
  daily: AgentTrendPoint[];
  topAgents: AgentStats[];
}

async function totalsBetween(
  ctx: ServiceContext,
  from: string,
  to: string,
  only: Pick<OverviewQuery, "project" | "collection">,
): Promise<OverviewTotals> {
  const filters: SQL[] = [gte(traces.startedAt, from), lt(traces.startedAt, to)];
  if (only.project) filters.push(eq(projects.slug, only.project));
  if (only.collection) filters.push(inCollection(only.collection));
  const durationMs = sql<number>`coalesce(${traces.durationMs}, (${traces.metrics}->>'durationMs')::float, 0)`;
  const [row] = await ctx.handle.db
    .select({
      traces: sql<number>`count(*)`,
      completed: sql<number>`count(*) filter (where ${traces.status} = 'completed')`,
      failed: sql<number>`count(*) filter (where ${traces.status} = 'failed')`,
      running: sql<number>`count(*) filter (where ${traces.status} = 'running')`,
      policyViolations: sql<number>`count(*) filter (where ${traces.outcome}->>'kind' = 'policy_violation')`,
      toolErrors: sql<number>`coalesce(sum((${traces.metrics}->>'toolErrors')::float), 0)`,
      totalEstimatedCost: sql<number>`coalesce(sum((${traces.metrics}->>'totalEstimatedCost')::float), 0)`,
      totalTokens: sql<number>`coalesce(sum((${traces.metrics}->>'totalTokens')::float), 0)`,
      p95DurationMs: sql<
        number | null
      >`percentile_cont(0.95) within group (order by ${durationMs}) filter (where ${traces.status} <> 'running')`,
      agents: sql<number>`count(distinct ${traces.agentId})`,
    })
    .from(traces)
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .where(and(...filters));
  const completed = num(row?.completed);
  const failed = num(row?.failed);
  return {
    traces: num(row?.traces),
    completed,
    failed,
    running: num(row?.running),
    failureRate: completed + failed > 0 ? failed / (completed + failed) : null,
    policyViolations: num(row?.policyViolations),
    toolErrors: num(row?.toolErrors),
    totalEstimatedCost: num(row?.totalEstimatedCost),
    totalTokens: num(row?.totalTokens),
    p95DurationMs: nullableNum(row?.p95DurationMs),
    agents: num(row?.agents),
  };
}

/**
 * Everything the overview page needs in one call: totals for the window and for the window
 * before it (so the page can show deltas), a daily series across all agents, and the busiest
 * agents of the window.
 */
export async function overview(ctx: ServiceContext, query: OverviewQuery): Promise<Overview> {
  const toMs = query.to ? Date.parse(query.to) : ctx.clock.now();
  const windowMs = query.days * BUCKET_MS.day;
  const to = new Date(toMs).toISOString();
  const from = new Date(toMs - windowMs).toISOString();
  const previousFrom = new Date(toMs - 2 * windowMs).toISOString();
  const scope: SQL[] = [];
  if (query.project) {
    const matching = await ctx.handle.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.slug, query.project));
    scope.push(
      inArray(
        traces.projectId,
        matching.map((m) => m.id),
      ),
    );
  }
  if (query.collection) scope.push(inCollection(query.collection));
  const only = { project: query.project, collection: query.collection };
  const [totals, previous, daily, agentsInWindow] = await Promise.all([
    totalsBetween(ctx, from, to, only),
    totalsBetween(ctx, previousFrom, from, only),
    trendSeries(ctx, { bucket: "day", from, to, project: query.project }, scope),
    agentStats(ctx, { from, to, ...only }),
  ]);
  return {
    from,
    to,
    previousFrom,
    totals,
    previous,
    daily: daily.points,
    topAgents: agentsInWindow.slice(0, 5),
  };
}
