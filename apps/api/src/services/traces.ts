import {
  SCHEMA_VERSION,
  type CreateTraceBody,
  type PruneTracesBody,
  type TagTracesBody,
  type Trace,
  type TraceListQuery,
  type TraceGroupBy,
  type TraceSelection,
  type TraceSummary,
  type TraceSummaryQuery,
  type TraceTotals,
  type TraceTotalsBreakdown,
  type UpdateTraceBody,
} from "@shadow/schemas";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  agents,
  branches,
  collectionTraces,
  collections,
  events,
  projects,
  traces,
} from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { ServiceContext } from "./context.js";
import {
  iso,
  isoOrNull,
  toTrace,
  toTraceSummary,
  type AgentRow,
  type ProjectRow,
  type TraceRow,
} from "./mappers.js";
import { ensureAgent, ensureProject } from "./projects.js";
import { likeSearchProvider } from "./search.js";

export async function getTraceRow(ctx: ServiceContext, traceId: string): Promise<TraceRow> {
  const [row] = await ctx.handle.db.select().from(traces).where(eq(traces.id, traceId)).limit(1);
  if (!row) throw ApiError.notFound("trace", traceId);
  return row;
}

export async function getTraceSummary(ctx: ServiceContext, traceId: string): Promise<TraceSummary> {
  const rows = await ctx.handle.db
    .select({ trace: traces, project: projects, agent: agents })
    .from(traces)
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId))
    .where(eq(traces.id, traceId))
    .limit(1);
  const row = rows[0];
  if (!row) throw ApiError.notFound("trace", traceId);
  return toTraceSummary(row.trace, row.project, row.agent);
}

export async function createTrace(
  ctx: ServiceContext,
  body: CreateTraceBody,
  options: { rootBranchId?: string; source?: string } = {},
): Promise<Trace> {
  const project = await ensureProject(ctx, { slug: body.project });
  const agent = await ensureAgent(ctx, { projectId: project.id, slug: body.agent });
  const id = body.id ?? ctx.ids.next("trc");
  const existing = await ctx.handle.db
    .select({ id: traces.id })
    .from(traces)
    .where(eq(traces.id, id))
    .limit(1);
  if (existing[0]) throw ApiError.conflict(`trace ${id} already exists`, { traceId: id });
  const now = iso(new Date(ctx.clock.now()));
  const startedAt = body.startedAt ?? now;
  const rootBranchId = options.rootBranchId ?? ctx.ids.next("br");
  const searchText = likeSearchProvider.buildSearchText({
    trace: { id, name: body.name, tags: body.tags ?? [], metadata: body.metadata ?? {} },
    agent,
    project,
    events: [],
  });
  const row = await ctx.handle.db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(traces)
      .values({
        id,
        projectId: project.id,
        agentId: agent.id,
        rootBranchId,
        name: body.name,
        status: "running",
        schemaVersion: SCHEMA_VERSION,
        startedAt,
        tags: body.tags ?? [],
        metadata: body.metadata ?? {},
        metrics: {},
        branchCount: 1,
        searchText,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await tx.insert(branches).values({
      id: rootBranchId,
      traceId: id,
      name: "main",
      depth: 0,
      status: "recording",
      metrics: {},
      createdAt: now,
      updatedAt: now,
    });
    return inserted as TraceRow;
  });
  ctx.metrics.tracesCreated.inc({ source: options.source ?? "api" });
  return toTrace(row);
}

function sortColumn(sort: TraceListQuery["sort"]) {
  switch (sort) {
    case "durationMs":
      return sql`coalesce(${traces.durationMs}, 0)`;
    case "totalEstimatedCost":
      return sql`coalesce((${traces.metrics}->>'totalEstimatedCost')::float, 0)`;
    case "totalTokens":
      return sql`coalesce((${traces.metrics}->>'totalTokens')::float, 0)`;
    case "toolCalls":
      return sql`coalesce((${traces.metrics}->>'toolCalls')::float, 0)`;
    case "toolErrors":
      return sql`coalesce((${traces.metrics}->>'toolErrors')::float, 0)`;
    case "name":
      return traces.name;
    case "startedAt":
    default:
      return traces.startedAt;
  }
}

function decodeOffset(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number.parseInt(Buffer.from(cursor, "base64url").toString("utf8"), 10);
  if (!Number.isSafeInteger(n) || n < 0) throw ApiError.badRequest("invalid cursor");
  return n;
}

/**
 * `key=value` matches the metadata entry `key` whose value is the string `value` or, when
 * `value` parses as JSON (a number, boolean, null, array or object), that value; `key` on its
 * own matches any trace that has the key. Only top-level keys are addressed.
 */
export function metadataFilter(spec: string): SQL {
  const index = spec.indexOf("=");
  const key = (index < 0 ? spec : spec.slice(0, index)).trim();
  if (index < 0) return sql`${traces.metadata} ? ${key}`;
  const raw = spec.slice(index + 1);
  const alternatives: SQL[] = [sql`${traces.metadata} @> ${JSON.stringify({ [key]: raw })}::jsonb`];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "string") {
      alternatives.push(sql`${traces.metadata} @> ${JSON.stringify({ [key]: parsed })}::jsonb`);
    }
  } catch {
    // Not JSON: the string form is the only reading.
  }
  return alternatives.length === 1 ? (alternatives[0] as SQL) : sql`(${or(...alternatives)})`;
}

/** A trace's outcome kind as filters and breakdowns see it: `none` when it declared no outcome. */
const OUTCOME_KIND = sql<string>`coalesce(${traces.outcome}->>'kind', 'none')`;

/** The `where` conditions a selection's filters translate to; shared by listing and selecting. */
function selectionFilters(query: TraceSelection): SQL[] {
  const filters: SQL[] = [];
  if (query.project) filters.push(eq(projects.slug, query.project));
  if (query.agent) filters.push(eq(agents.slug, query.agent));
  if (query.status) filters.push(eq(traces.status, query.status));
  if (query.outcome) filters.push(sql`${OUTCOME_KIND} = ${query.outcome}`);
  if (query.tag) filters.push(sql`${traces.tags} @> ${JSON.stringify([query.tag])}::jsonb`);
  if (query.tool) filters.push(likeSearchProvider.filter(`tool:${query.tool}`));
  if (query.toolError) {
    filters.push(
      sql`exists (select 1 from ${events} e where e.trace_id = ${traces.id} and e.event_type = 'tool.error' and e.name = ${query.toolError})`,
    );
  }
  if (query.q) filters.push(likeSearchProvider.filter(query.q));
  if (query.from) filters.push(gte(traces.startedAt, query.from));
  if (query.to) filters.push(lte(traces.startedAt, query.to));
  if (query.minCost !== undefined) {
    filters.push(
      sql`coalesce((${traces.metrics}->>'totalEstimatedCost')::float, 0) >= ${query.minCost}`,
    );
  }
  if (query.minDurationMs !== undefined)
    filters.push(sql`coalesce(${traces.durationMs}, 0) >= ${query.minDurationMs}`);
  if (query.meta) filters.push(metadataFilter(query.meta));
  if (query.collection) {
    // An unknown collection simply matches nothing, like any other filter value.
    filters.push(
      sql`exists (select 1 from ${collectionTraces} inner join ${collections} on ${collections.id} = ${collectionTraces.collectionId} where ${collectionTraces.traceId} = ${traces.id} and ${collections.name} = ${query.collection})`,
    );
  }
  return filters;
}

/** Ids of the newest traces a selection matches, at most `limit` of them. */
export async function selectTraceIds(
  ctx: ServiceContext,
  query: TraceSelection,
  limit: number,
): Promise<string[]> {
  const filters = selectionFilters(query);
  const where = filters.length > 0 ? and(...filters) : undefined;
  const base = ctx.handle.db
    .select({ id: traces.id })
    .from(traces)
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId));
  const rows = await (where ? base.where(where) : base)
    .orderBy(desc(traces.startedAt), desc(traces.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/**
 * The newest `limit` traces a selection matches, and whether it matched more than that. One id
 * beyond the limit is read to tell a selection that was cut from one that just fits.
 */
export async function selectTraces(
  ctx: ServiceContext,
  query: TraceSelection,
  limit: number,
): Promise<{ ids: string[]; truncated: boolean }> {
  const ids = await selectTraceIds(ctx, query, limit + 1);
  return { ids: ids.slice(0, limit), truncated: ids.length > limit };
}

/** The aggregates behind a set of totals: the same for the whole selection and for each group. */
function totalsColumns() {
  const metric = (key: string) =>
    sql<number>`coalesce(sum((${traces.metrics}->>${key})::float), 0)`;
  const durationMs = sql<number>`coalesce(${traces.durationMs}, (${traces.metrics}->>'durationMs')::float, 0)`;
  return {
    traces: sql<number>`count(*)`,
    running: sql<number>`count(*) filter (where ${traces.status} = 'running')`,
    completed: sql<number>`count(*) filter (where ${traces.status} = 'completed')`,
    failed: sql<number>`count(*) filter (where ${traces.status} = 'failed')`,
    policyViolations: sql<number>`count(*) filter (where ${traces.outcome}->>'kind' = 'policy_violation')`,
    cost: metric("totalEstimatedCost"),
    tokens: metric("totalTokens"),
    modelCalls: metric("modelCalls"),
    toolCalls: metric("toolCalls"),
    toolErrors: metric("toolErrors"),
    avgDuration: sql<
      number | null
    >`avg(${durationMs}) filter (where ${traces.status} <> 'running')`,
    p95: sql<
      number | null
    >`percentile_cont(0.95) within group (order by ${durationMs}) filter (where ${traces.status} <> 'running')`,
    first: sql<string | null>`min(${traces.startedAt})`,
    last: sql<string | null>`max(${traces.startedAt})`,
  };
}

interface TotalsRow {
  traces: number;
  running: number;
  completed: number;
  failed: number;
  policyViolations: number;
  cost: number;
  tokens: number;
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  avgDuration: number | null;
  p95: number | null;
  first: string | null;
  last: string | null;
}

function toTotals(row: TotalsRow | undefined): TraceTotals {
  const count = Number(row?.traces ?? 0);
  const failed = Number(row?.failed ?? 0);
  const finished = count - Number(row?.running ?? 0);
  const cost = Number(row?.cost ?? 0);
  const orNull = (value: number | null | undefined) =>
    value === null || value === undefined ? null : Number(value);
  return {
    traces: count,
    running: Number(row?.running ?? 0),
    completed: Number(row?.completed ?? 0),
    failed,
    policyViolations: Number(row?.policyViolations ?? 0),
    failureRate: finished > 0 ? failed / finished : null,
    totalEstimatedCost: cost,
    avgEstimatedCost: count > 0 ? cost / count : null,
    totalTokens: Number(row?.tokens ?? 0),
    modelCalls: Number(row?.modelCalls ?? 0),
    toolCalls: Number(row?.toolCalls ?? 0),
    toolErrors: Number(row?.toolErrors ?? 0),
    avgDurationMs: orNull(row?.avgDuration),
    p95DurationMs: orNull(row?.p95),
    firstStartedAt: isoOrNull(row?.first),
    lastStartedAt: isoOrNull(row?.last),
  };
}

/** The most groups a breakdown answers: the largest ones, or for days the most recent. */
const TOTALS_GROUP_LIMIT = 200;

/** What each `groupBy` groups on. Free of bound parameters, so SELECT and GROUP BY agree. */
const GROUP_KEYS: Record<TraceGroupBy, SQL<string>> = {
  agent: sql<string>`${agents.slug}`,
  project: sql<string>`${projects.slug}`,
  status: sql<string>`${traces.status}`,
  outcome: OUTCOME_KIND,
  tag: sql<string>`trace_tag.value`,
  day: sql<string>`to_char(${traces.startedAt} at time zone 'UTC', 'YYYY-MM-DD')`,
};

/** One row per tag of a trace, joined in when grouping by tag; untagged traces drop out. */
const TRACE_TAGS = sql`jsonb_array_elements_text(${traces.tags}) as trace_tag(value)`;

/**
 * What the traces a selection matches add up to: counts by status, cost, tokens, calls and
 * latency. One aggregate query over the same filters as the list, so the two always agree.
 * With `groupBy`, a second query answers the same totals per agent, project, status, outcome
 * kind, tag or day. Tags are the one dimension that does not partition the traces: a trace
 * counts under every tag it carries.
 */
export async function summarizeTraces(
  ctx: ServiceContext,
  query: TraceSummaryQuery,
): Promise<TraceTotalsBreakdown> {
  const { groupBy, ...selection } = query;
  const filters = selectionFilters(selection);
  const where = filters.length > 0 ? and(...filters) : undefined;
  const [row] = await ctx.handle.db
    .select(totalsColumns())
    .from(traces)
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId))
    .where(where);
  const totals = toTotals(row);
  if (!groupBy) return totals;

  const key = GROUP_KEYS[groupBy];
  const order = groupBy === "day" ? [desc(key)] : [desc(sql`count(*)`), asc(key)];
  const grouped = ctx.handle.db
    .select({ key, ...totalsColumns() })
    .from(traces)
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId));
  const rows = await (groupBy === "tag"
    ? grouped
        .innerJoin(TRACE_TAGS, sql`true`)
        .where(where)
        .groupBy(key)
        .orderBy(...order)
        .limit(TOTALS_GROUP_LIMIT)
    : grouped
        .where(where)
        .groupBy(key)
        .orderBy(...order)
        .limit(TOTALS_GROUP_LIMIT));
  const groups = rows.map((group) => ({ key: String(group.key), ...toTotals(group) }));
  // Days read oldest first, like the x axis of a chart; everything else largest first.
  if (groupBy === "day") groups.reverse();
  return { ...totals, groups };
}

export async function listTraces(
  ctx: ServiceContext,
  query: TraceListQuery,
): Promise<{ items: TraceSummary[]; nextCursor: string | null; total: number }> {
  const filters = selectionFilters(query);
  const where = filters.length > 0 ? and(...filters) : undefined;
  const offset = decodeOffset(query.cursor);
  const orderBy =
    query.order === "asc" ? asc(sortColumn(query.sort)) : desc(sortColumn(query.sort));

  const base = ctx.handle.db
    .select({ trace: traces, project: projects, agent: agents })
    .from(traces)
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId));
  const rows = await (where ? base.where(where) : base)
    .orderBy(orderBy, desc(traces.id))
    .limit(query.limit + 1)
    .offset(offset);
  const countQuery = ctx.handle.db
    .select({ count: sql<number>`count(*)` })
    .from(traces)
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId));
  const [countRow] = await (where ? countQuery.where(where) : countQuery);
  const items = rows
    .slice(0, query.limit)
    .map((r) => toTraceSummary(r.trace as TraceRow, r.project as ProjectRow, r.agent as AgentRow));
  const nextCursor =
    rows.length > query.limit
      ? Buffer.from(String(offset + query.limit)).toString("base64url")
      : null;
  return { items, nextCursor, total: Number(countRow?.count ?? 0) };
}

/**
 * Edit a trace's name, tags and metadata. Tags are de-duplicated and keep their
 * order; metadata keys set to `null` are removed. The search text is rebuilt so
 * new names and tags become searchable immediately.
 */
export async function updateTrace(
  ctx: ServiceContext,
  traceId: string,
  body: UpdateTraceBody,
): Promise<Trace> {
  const row = await getTraceRow(ctx, traceId);
  const [project] = await ctx.handle.db
    .select()
    .from(projects)
    .where(eq(projects.id, row.projectId))
    .limit(1);
  const [agent] = await ctx.handle.db
    .select()
    .from(agents)
    .where(eq(agents.id, row.agentId))
    .limit(1);
  if (!project || !agent) throw ApiError.notFound("trace", traceId);

  const current = toTrace(row);
  const name = body.name ?? current.name;
  let tags = body.tags ?? current.tags;
  if (body.addTags) tags = [...tags, ...body.addTags];
  if (body.removeTags) {
    const removed = new Set(body.removeTags);
    tags = tags.filter((tag) => !removed.has(tag));
  }
  tags = [...new Set(tags)];
  const metadata = { ...current.metadata };
  for (const [key, value] of Object.entries(body.metadata ?? {})) {
    if (value === null) delete metadata[key];
    else metadata[key] = value;
  }
  const searchText = likeSearchProvider.buildSearchText({
    trace: { id: row.id, name, tags, metadata },
    agent,
    project,
    events: [],
    previous: row.searchText,
  });
  const [updated] = await ctx.handle.db
    .update(traces)
    .set({ name, tags, metadata, searchText, updatedAt: iso(new Date(ctx.clock.now())) })
    .where(eq(traces.id, traceId))
    .returning();
  return toTrace(updated as TraceRow);
}

export interface TagTracesResult {
  /** How many traces the selection added (0 without a `query`). */
  matched: number;
  /** Whether the selection matched more traces than the body's `limit` let through. */
  truncated: boolean;
  /** Traces whose tags were edited, selection first. */
  updated: string[];
  /** Ids from `traceIds` that do not exist. */
  missing: string[];
}

/**
 * Add and remove tags on the named traces and on every trace a selection matches. Each trace
 * goes through `updateTrace`, so tags stay de-duplicated and searchable exactly as when they
 * are edited one at a time.
 */
export async function tagTraces(
  ctx: ServiceContext,
  body: TagTracesBody,
): Promise<TagTracesResult> {
  const selection = body.query
    ? await selectTraces(ctx, body.query, body.limit)
    : { ids: [], truncated: false };
  const selected = selection.ids;
  const named = [...new Set(body.traceIds)];
  const found =
    named.length > 0
      ? await ctx.handle.db.select({ id: traces.id }).from(traces).where(inArray(traces.id, named))
      : [];
  const existing = new Set(found.map((f) => f.id));
  const missing = named.filter((id) => !existing.has(id));
  const ids = [...new Set([...selected, ...named.filter((id) => existing.has(id))])];
  for (const id of ids) {
    await updateTrace(ctx, id, {
      ...(body.add.length > 0 ? { addTags: body.add } : {}),
      ...(body.remove.length > 0 ? { removeTags: body.remove } : {}),
    });
  }
  return { matched: selected.length, truncated: selection.truncated, updated: ids, missing };
}

export async function deleteTrace(ctx: ServiceContext, traceId: string): Promise<void> {
  await getTraceRow(ctx, traceId);
  await ctx.handle.db.delete(traces).where(eq(traces.id, traceId));
}

export interface PruneResult {
  dryRun: boolean;
  /** Traces matching the criteria (capped at `limit`). */
  matched: number;
  /** Ids removed (or, in a dry run, that would be removed). Oldest first. */
  traceIds: string[];
  /** Whether more traces matched than `limit` allowed in one call. */
  truncated: boolean;
}

/**
 * Delete traces that started before a cutoff, optionally narrowed by project,
 * agent, status or tag. Deletion cascades like `deleteTrace`. Oldest traces go
 * first so repeated calls with the same `limit` drain the backlog in order.
 */
export async function pruneTraces(
  ctx: ServiceContext,
  body: PruneTracesBody,
  options: { excludeProjects?: readonly string[]; excludeStatus?: Trace["status"] } = {},
): Promise<PruneResult> {
  const filters: SQL[] = [lt(traces.startedAt, body.before)];
  if (body.project) filters.push(eq(projects.slug, body.project));
  if (options.excludeProjects && options.excludeProjects.length > 0) {
    filters.push(notInArray(projects.slug, [...options.excludeProjects]));
  }
  if (options.excludeStatus) filters.push(ne(traces.status, options.excludeStatus));
  if (body.agent) filters.push(eq(agents.slug, body.agent));
  if (body.status) filters.push(eq(traces.status, body.status));
  if (body.tag) filters.push(sql`${traces.tags} @> ${JSON.stringify([body.tag])}::jsonb`);
  if (body.excludeTag) {
    filters.push(sql`not (${traces.tags} @> ${JSON.stringify([body.excludeTag])}::jsonb)`);
  }
  if (body.keepCollected) {
    // A collection is a deliberate grouping (an incident, an experiment): its traces stay.
    filters.push(
      sql`not exists (select 1 from ${collectionTraces} where ${collectionTraces.traceId} = ${traces.id})`,
    );
  }
  const rows = await ctx.handle.db
    .select({ id: traces.id })
    .from(traces)
    .innerJoin(projects, eq(projects.id, traces.projectId))
    .innerJoin(agents, eq(agents.id, traces.agentId))
    .where(and(...filters))
    .orderBy(asc(traces.startedAt), asc(traces.id))
    .limit(body.limit + 1);
  const truncated = rows.length > body.limit;
  const traceIds = rows.slice(0, body.limit).map((r) => r.id);
  if (!body.dryRun && traceIds.length > 0) {
    await ctx.handle.db.delete(traces).where(inArray(traces.id, traceIds));
    ctx.metrics.pruned.inc({}, traceIds.length);
    ctx.logger.info({ count: traceIds.length, before: body.before }, "pruned traces");
  }
  return { dryRun: body.dryRun, matched: traceIds.length, traceIds, truncated };
}

/** Distinct filter values for the explorer UI. */
/** Filter values for the explorer, optionally limited to one project (slug). */
export async function traceFacets(ctx: ServiceContext, project?: string) {
  const projectRows = await ctx.handle.db
    .select({ slug: projects.slug, name: projects.name })
    .from(projects)
    .where(project ? eq(projects.slug, project) : undefined)
    .orderBy(asc(projects.name));
  const agentRows = await ctx.handle.db
    .select({ slug: agents.slug, name: agents.name, projectSlug: projects.slug })
    .from(agents)
    .innerJoin(projects, eq(projects.id, agents.projectId))
    .where(project ? eq(projects.slug, project) : undefined)
    .orderBy(asc(agents.name));
  const inProject = project
    ? sql`and ${traces.projectId} in (select id from ${projects} where ${projects.slug} = ${project})`
    : sql``;
  const tagRows = (await ctx.handle.db.execute(
    sql`select distinct value as tag from ${traces}, jsonb_array_elements_text(${traces.tags}) as value where true ${inProject} order by value`,
  )) as { rows: { tag: string }[] };
  const toolRows = (await ctx.handle.db.execute(
    sql`select distinct events.name as tool from events join ${traces} on ${traces.id} = events.trace_id where events.event_type = 'tool.request' ${inProject} order by events.name`,
  )) as { rows: { tool: string }[] };
  const outcomeRows = (await ctx.handle.db.execute(
    sql`select distinct ${traces.outcome}->>'kind' as kind from ${traces} where ${traces.outcome}->>'kind' is not null ${inProject} order by kind`,
  )) as { rows: { kind: string }[] };
  return {
    projects: projectRows,
    agents: agentRows,
    tags: tagRows.rows.map((r) => r.tag),
    tools: toolRows.rows.map((r) => r.tool),
    outcomes: outcomeRows.rows.map((r) => r.kind),
  };
}
