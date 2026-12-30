import { compareBranches } from "@shadow/core";
import type { Comparison, ComparisonListQuery, Fork } from "@shadow/schemas";
import { and, desc, eq, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { comparisons, forks, replays } from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { ServiceContext } from "./context.js";
import { decodeRowCursor, encodeRowCursor } from "./cursors.js";
import { getBranchRow, loadEffectiveEvents } from "./events.js";
import { iso, toBranch, toComparison, toFork } from "./mappers.js";

export async function createComparison(
  ctx: ServiceContext,
  input: { baseBranchId: string; targetBranchId: string },
): Promise<Comparison> {
  const base = toBranch(await getBranchRow(ctx, input.baseBranchId));
  const target = toBranch(await getBranchRow(ctx, input.targetBranchId));
  if (base.id === target.id)
    throw ApiError.unprocessable("same_branch", "choose two different branches");
  // A replay first discards what the branch held and stores its events only once it has run.
  // Compared in between, the branch would be a fork that did nothing, and that result would
  // be stored as if it were the comparison.
  for (const branch of [base, target]) {
    if (branch.status === "replaying") {
      throw ApiError.conflict(
        `branch ${branch.id} is being replayed; compare it once the replay has finished`,
        { branchId: branch.id, status: "replaying" },
      );
    }
  }
  // Branches of different traces share no prefix, so every step is aligned by content:
  // this is how two separately recorded runs of an agent are compared.
  const crossTrace = base.traceId !== target.traceId;
  const [baseEvents, targetEvents] = await Promise.all([
    loadEffectiveEvents(ctx, base.id),
    loadEffectiveEvents(ctx, target.id),
  ]);
  let overrides: Fork["overrides"] = [];
  const forkId = target.forkId ?? base.forkId;
  if (forkId) {
    const [forkRow] = await ctx.handle.db.select().from(forks).where(eq(forks.id, forkId)).limit(1);
    if (forkRow) overrides = toFork(forkRow).overrides;
  }
  const result = compareBranches(
    { branch: base, events: baseEvents },
    { branch: target, events: targetEvents },
    { overrides },
  );
  const row = {
    id: ctx.ids.next("cmp"),
    traceId: base.traceId,
    targetTraceId: crossTrace ? target.traceId : null,
    baseBranchId: base.id,
    targetBranchId: target.id,
    result,
    createdAt: iso(new Date(ctx.clock.now())),
  };
  await ctx.handle.db.insert(comparisons).values(row);
  ctx.metrics.comparisons.inc({ kind: crossTrace ? "cross_trace" : "branch" });
  // Made from the events as they are now.
  return { ...toComparison({ ...row, result }), stale: false };
}

/**
 * Says of each comparison whether a later replay has overtaken it. A replay discards its
 * branch's events and writes new ones, so a comparison made before it started is about events
 * that are gone, however current it looks in a list.
 */
async function withStaleness(ctx: ServiceContext, items: Comparison[]): Promise<Comparison[]> {
  if (items.length === 0) return items;
  const branchIds = [...new Set(items.flatMap((c) => [c.baseBranchId, c.targetBranchId]))];
  const rows = await ctx.handle.db
    .select({ branchId: replays.branchId, last: sql<string | null>`max(${replays.startedAt})` })
    .from(replays)
    .where(inArray(replays.branchId, branchIds))
    .groupBy(replays.branchId);
  const lastReplay = new Map<string, number>();
  for (const row of rows) {
    if (row.last !== null) lastReplay.set(row.branchId, Date.parse(iso(row.last)));
  }
  return items.map((comparison) => {
    const made = Date.parse(comparison.createdAt);
    const stale = [comparison.baseBranchId, comparison.targetBranchId].some(
      (branchId) => (lastReplay.get(branchId) ?? Number.NEGATIVE_INFINITY) > made,
    );
    return { ...comparison, stale };
  });
}

export async function getComparison(
  ctx: ServiceContext,
  comparisonId: string,
): Promise<Comparison> {
  const [row] = await ctx.handle.db
    .select()
    .from(comparisons)
    .where(eq(comparisons.id, comparisonId))
    .limit(1);
  if (!row) throw ApiError.notFound("comparison", comparisonId);
  const [comparison] = await withStaleness(ctx, [toComparison(row)]);
  return comparison as Comparison;
}

/** Delete one stored comparison; the branches it compared are left as they are. */
export async function deleteComparison(
  ctx: ServiceContext,
  comparisonId: string,
): Promise<Comparison> {
  const [row] = await ctx.handle.db
    .delete(comparisons)
    .where(eq(comparisons.id, comparisonId))
    .returning();
  if (!row) throw ApiError.notFound("comparison", comparisonId);
  return toComparison(row);
}

/** Newest first, keyset-paginated on (createdAt, id). */
export async function listComparisons(
  ctx: ServiceContext,
  query: Omit<ComparisonListQuery, "format">,
): Promise<{ items: Comparison[]; nextCursor: string | null }> {
  const filters: SQL[] = [];
  const after = decodeRowCursor(query.cursor);
  if (after) {
    filters.push(
      or(
        lt(comparisons.createdAt, after.createdAt),
        and(eq(comparisons.createdAt, after.createdAt), lt(comparisons.id, after.id)),
      ) as SQL,
    );
  }
  if (query.traceId) {
    filters.push(
      or(
        eq(comparisons.traceId, query.traceId),
        eq(comparisons.targetTraceId, query.traceId),
      ) as SQL,
    );
  }
  if (query.branchId) {
    filters.push(
      or(
        eq(comparisons.baseBranchId, query.branchId),
        eq(comparisons.targetBranchId, query.branchId),
      ) as SQL,
    );
  }
  if (query.outcome) {
    // The stored result says whether the two branches ended with the same outcome.
    const changed = query.outcome === "changed" ? "true" : "false";
    filters.push(sql`${comparisons.result}->'outcome'->>'changed' = ${changed}`);
  }
  if (query.stale) {
    // The same rule as `withStaleness`, in the query, so that a page holds `limit` matches.
    const overtaken = sql`exists (select 1 from ${replays} where ${replays.branchId} in (${comparisons.baseBranchId}, ${comparisons.targetBranchId}) and ${replays.startedAt} > ${comparisons.createdAt})`;
    filters.push(query.stale === "true" ? overtaken : sql`not ${overtaken}`);
  }
  const base = ctx.handle.db.select().from(comparisons);
  const rows = await (filters.length > 0 ? base.where(and(...filters)) : base)
    .orderBy(desc(comparisons.createdAt), desc(comparisons.id))
    .limit(query.limit + 1);
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: await withStaleness(ctx, page.map(toComparison)),
    nextCursor:
      rows.length > query.limit && last
        ? encodeRowCursor({ createdAt: iso(last.createdAt), id: last.id })
        : null,
  };
}
