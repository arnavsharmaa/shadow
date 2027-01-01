import {
  ForkError,
  aggregateMetrics,
  mergeMetrics,
  ReplayError,
  createFork,
  createReplay,
  effectiveEvents,
  executeReplay,
} from "@shadow/core";
import type {
  Branch,
  CreateForkBody,
  Fork,
  JsonObject,
  Replay,
  ReplayBudget,
  ReplayMode,
  ShadowEvent,
} from "@shadow/schemas";
import { and, asc, eq, gt, inArray, ne, or } from "drizzle-orm";
import {
  branches,
  comparisons,
  events,
  forks,
  replays,
  stateSnapshots,
  traces,
} from "../db/schema.js";
import { ApiError } from "../errors.js";
import { chunk, type ServiceContext } from "./context.js";
import {
  getBranchRow,
  insertSnapshots,
  lineageChain,
  listBranches,
  loadOwnEvents,
  updateSearchText,
  writeBranchMetrics,
} from "./events.js";
import { iso, toBranch, toEventRow, toFork, toReplay, type ForkRow } from "./mappers.js";
import { storableJson, storableText } from "./storable.js";
import { getTraceRow, getTraceSummary } from "./traces.js";

export async function getBranch(ctx: ServiceContext, branchId: string): Promise<Branch> {
  return toBranch(await getBranchRow(ctx, branchId));
}

export async function getForkRow(ctx: ServiceContext, forkId: string): Promise<ForkRow> {
  const [row] = await ctx.handle.db.select().from(forks).where(eq(forks.id, forkId)).limit(1);
  if (!row) throw ApiError.notFound("fork", forkId);
  return row;
}

export async function listForks(ctx: ServiceContext, traceId: string): Promise<Fork[]> {
  const rows = await ctx.handle.db
    .select()
    .from(forks)
    .where(eq(forks.traceId, traceId))
    .orderBy(asc(forks.createdAt));
  return rows.map(toFork);
}

export async function listReplays(ctx: ServiceContext, traceId: string): Promise<Replay[]> {
  const rows = await ctx.handle.db
    .select()
    .from(replays)
    .where(eq(replays.traceId, traceId))
    .orderBy(asc(replays.startedAt));
  return rows.map(toReplay);
}

export async function updateBranch(
  ctx: ServiceContext,
  branchId: string,
  patch: { name?: string; metadata?: JsonObject },
): Promise<Branch> {
  const row = await getBranchRow(ctx, branchId);
  if (patch.name !== undefined && patch.name !== row.name) {
    // The name is how a branch is told apart in the graph, in comparisons and in lists, and a
    // fork cannot be created with a name that is taken either.
    const [clash] = await ctx.handle.db
      .select({ id: branches.id })
      .from(branches)
      .where(
        and(
          eq(branches.traceId, row.traceId),
          eq(branches.name, patch.name),
          ne(branches.id, branchId),
        ),
      )
      .limit(1);
    if (clash) {
      throw ApiError.conflict(`a branch named '${patch.name}' already exists`, {
        name: patch.name,
        branchId: clash.id,
      });
    }
  }
  const set: Partial<typeof branches.$inferInsert> = { updatedAt: iso(new Date(ctx.clock.now())) };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.metadata !== undefined) set.metadata = patch.metadata;
  await ctx.handle.db.update(branches).set(set).where(eq(branches.id, branchId));
  return getBranch(ctx, branchId);
}

/**
 * Delete a forked branch and all of its descendants, with the comparisons made with any of
 * them: a comparison is a stored result about two branches, and reads as current for as long
 * as it is listed.
 */
export async function deleteBranch(
  ctx: ServiceContext,
  branchId: string,
): Promise<{ deleted: string[]; comparisons: number }> {
  const row = await getBranchRow(ctx, branchId);
  const trace = await getTraceRow(ctx, row.traceId);
  if (trace.rootBranchId === branchId)
    throw ApiError.unprocessable("root_branch", "the root branch cannot be deleted");
  const all = await listBranches(ctx, row.traceId);
  const toDelete = new Set<string>([branchId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const b of all) {
      if (b.parentBranchId && toDelete.has(b.parentBranchId) && !toDelete.has(b.id)) {
        toDelete.add(b.id);
        grew = true;
      }
    }
  }
  const ids = [...toDelete];
  const comparisonCount = await ctx.handle.db.transaction(async (tx) => {
    await tx.delete(forks).where(inArray(forks.childBranchId, ids));
    // Either side, so that comparisons made from another trace go as well.
    const compared = await tx
      .delete(comparisons)
      .where(or(inArray(comparisons.baseBranchId, ids), inArray(comparisons.targetBranchId, ids)))
      .returning({ id: comparisons.id });
    await tx.delete(branches).where(inArray(branches.id, ids));
    await tx
      .update(traces)
      .set({ branchCount: all.length - ids.length, updatedAt: iso(new Date(ctx.clock.now())) })
      .where(eq(traces.id, row.traceId));
    return compared.length;
  });
  return { deleted: ids, comparisons: comparisonCount };
}

/** Create a child branch diverging before `forkEventId`, with overrides. */
export async function createForkForTrace(
  ctx: ServiceContext,
  traceId: string,
  body: CreateForkBody,
): Promise<{ branch: Branch; fork: Fork }> {
  const trace = await getTraceRow(ctx, traceId);
  let parentBranchId = body.parentBranchId;
  if (!parentBranchId) {
    const [eventRow] = await ctx.handle.db
      .select({ branchId: events.branchId })
      .from(events)
      .where(and(eq(events.traceId, traceId), eq(events.id, body.forkEventId)))
      .limit(1);
    if (!eventRow) throw ApiError.notFound("event", body.forkEventId);
    parentBranchId = eventRow.branchId;
  }
  const { all, chain } = await lineageChain(ctx, parentBranchId);
  const parent = chain[chain.length - 1] as Branch;
  if (parent.traceId !== traceId)
    throw ApiError.badRequest(`branch ${parentBranchId} does not belong to trace ${traceId}`);
  const own = new Map<string, ShadowEvent[]>();
  for (const b of chain) own.set(b.id, await loadOwnEvents(ctx, b.id));
  const lineage = effectiveEvents(all, parent.id, (id) => own.get(id) ?? []);
  const inheritedMetrics = (forkSequence: number) =>
    aggregateMetrics(lineage.filter((e) => e.sequence <= forkSequence));
  let created;
  try {
    created = createFork({
      trace: { id: traceId },
      parentBranch: parent,
      lineage,
      existingBranches: all,
      forkEventId: body.forkEventId,
      overrides: body.overrides,
      name: body.name,
      metadata: body.metadata,
      ids: ctx.ids,
      clock: ctx.clock,
    });
  } catch (error) {
    if (error instanceof ForkError) {
      if (error.code === "event_not_found") throw ApiError.notFound("event", body.forkEventId);
      throw ApiError.unprocessable("not_forkable", error.message);
    }
    throw error;
  }
  if (all.some((b) => b.name === created.branch.name)) {
    throw ApiError.conflict(`a branch named '${created.branch.name}' already exists`, {
      name: created.branch.name,
    });
  }
  await ctx.handle.db.transaction(async (tx) => {
    await tx.insert(branches).values({
      id: created.branch.id,
      traceId,
      name: created.branch.name,
      parentBranchId: created.branch.parentBranchId,
      forkId: created.branch.forkId,
      forkEventId: created.branch.forkEventId,
      forkSequence: created.branch.forkSequence,
      depth: created.branch.depth,
      status: created.branch.status,
      outcome: null,
      metrics: mergeMetrics(
        inheritedMetrics(created.branch.forkSequence ?? -1),
        aggregateMetrics(created.events),
      ),
      metadata: created.branch.metadata,
      createdAt: created.branch.createdAt,
      updatedAt: created.branch.updatedAt,
    });
    await tx.insert(forks).values({
      id: created.fork.id,
      traceId,
      parentBranchId: created.fork.parentBranchId,
      childBranchId: created.fork.childBranchId,
      forkEventId: created.fork.forkEventId,
      forkSequence: created.fork.forkSequence,
      overrides: created.fork.overrides,
      metadata: created.fork.metadata,
      createdAt: created.fork.createdAt,
    });
    await tx.insert(events).values(created.events.map(toEventRow));
    await tx
      .update(traces)
      .set({ branchCount: all.length + 1, updatedAt: iso(new Date(ctx.clock.now())) })
      .where(eq(traces.id, trace.id));
  });
  ctx.metrics.forks.inc();
  return { branch: created.branch, fork: created.fork };
}

/** Execute a deterministic replay of a forked branch and persist its events. */
export async function runReplay(
  ctx: ServiceContext,
  branchId: string,
  mode: ReplayMode,
  budget?: ReplayBudget,
): Promise<{ replay: Replay; branch: Branch }> {
  const branchRow = await getBranchRow(ctx, branchId);
  const branch = toBranch(branchRow);
  if (!branch.parentBranchId || !branch.forkId || branch.forkSequence == null) {
    throw ApiError.unprocessable(
      "not_forked",
      "only forked branches can be replayed; fork a branch first",
    );
  }
  if (mode === "historical") {
    throw ApiError.unprocessable(
      "unsupported_mode",
      "historical replay is served by the events endpoint; nothing is executed",
    );
  }
  if (mode === "live") {
    throw new ApiError(
      501,
      "live_replay_disabled",
      "live re-execution against real models/tools is not enabled in this release (see docs/concepts/replay-modes.md)",
    );
  }
  const summary = await getTraceSummary(ctx, branch.traceId);
  const definition = ctx.registry.get(summary.agentSlug);
  if (!definition) {
    throw ApiError.unprocessable(
      "agent_not_replayable",
      `no replayable program is registered for agent '${summary.agentSlug}'; deterministic replay requires the agent program (see docs/concepts/replay-modes.md)`,
      { agent: summary.agentSlug, replayable: ctx.registry.list().map((d) => d.slug) },
    );
  }
  const fork = toFork(await getForkRow(ctx, branch.forkId));
  const { all, chain } = await lineageChain(ctx, branch.parentBranchId);
  const own = new Map<string, ShadowEvent[]>();
  for (const b of chain) own.set(b.id, await loadOwnEvents(ctx, b.id));
  // A replay deletes the branch's replayed events and writes new ones under new ids. A fork that
  // starts from one of them would be left pointing at an event that is gone, with its own events
  // replayed against output that no longer exists.
  const dependents = all.filter(
    (b) => b.parentBranchId === branchId && (b.forkSequence ?? -1) > fork.forkSequence,
  );
  if (dependents.length > 0) {
    throw ApiError.conflict(
      `branch ${branchId} cannot be replayed again: ${dependents.length === 1 ? "a branch was" : `${dependents.length} branches were`} forked from its replayed events (${dependents.map((b) => b.name).join(", ")}); delete ${dependents.length === 1 ? "it" : "them"} first`,
      {
        branchId,
        forks: dependents.map((b) => ({ id: b.id, name: b.name, forkSequence: b.forkSequence })),
      },
    );
  }
  const parentLineage = effectiveEvents(all, branch.parentBranchId, (id) => own.get(id) ?? []);
  const inherited: Fork["overrides"] = [];
  for (const ancestor of chain) {
    if (ancestor.forkId)
      inherited.push(...toFork(await getForkRow(ctx, ancestor.forkId)).overrides);
  }

  const now = iso(new Date(ctx.clock.now()));
  const replayId = ctx.ids.next("rpl");
  await ctx.handle.db.transaction(async (tx) => {
    // Claim the branch before touching it. Of two replays asked for at once only one finds it
    // free; the other would discard the events the first is writing and then collide with them.
    const claimed = await tx
      .update(branches)
      .set({ status: "replaying", updatedAt: now })
      .where(and(eq(branches.id, branchId), ne(branches.status, "replaying")))
      .returning({ id: branches.id });
    if (claimed.length === 0) {
      throw ApiError.conflict(`branch ${branchId} is already being replayed`, {
        branchId,
        status: "replaying",
      });
    }
    // Discard any previous replay output (keeps the fork.created event).
    await tx
      .delete(events)
      .where(and(eq(events.branchId, branchId), gt(events.sequence, fork.forkSequence + 1)));
    await tx.delete(stateSnapshots).where(eq(stateSnapshots.branchId, branchId));
    await tx.insert(replays).values({
      id: replayId,
      traceId: branch.traceId,
      branchId,
      forkId: branch.forkId,
      mode,
      status: "running",
      startedAt: now,
      metadata: { agent: definition.slug },
    });
  });
  /** Tell the webhook that the replay failed; delivery is off the request path, never throws. */
  const announceFailure = (
    error: string | null,
    completedAt: string,
    target: { id: string; name: string },
  ): void => {
    if (!ctx.webhook.enabled) return;
    void ctx.webhook.replayFailed({
      replay: { id: replayId, mode, error, startedAt: now, completedAt },
      trace: {
        id: summary.id,
        name: summary.name,
        projectSlug: summary.projectSlug,
        agentSlug: summary.agentSlug,
      },
      branch: { id: target.id, name: target.name },
    });
  };
  // From here on the branch reads as replaying, so whatever goes wrong has to end that.
  const run = async () => {
    const existing = await loadOwnEvents(ctx, branchId);
    let plan;
    try {
      plan = createReplay({
        trace: { id: branch.traceId },
        branch,
        fork,
        parentLineage,
        existingBranchEvents: existing,
        inheritedOverrides: inherited,
        mode,
        replayId,
      });
    } catch (error) {
      if (error instanceof ReplayError)
        throw ApiError.unprocessable(error.code, error.message, error.details);
      throw error;
    }
    const log = ctx.logger.child({
      replayId,
      branchId,
      traceId: branch.traceId,
      agent: definition.slug,
    });
    log.info("replay started");
    // What a tool or model returned during the replay is kept even when the database could not
    // hold it as it came, exactly as for recorded events.
    const outcome = storableJson(
      await withinTimeLimit(
        executeReplay(plan, definition, budget ? { budget } : {}),
        ctx.replayTimeoutMs,
      ),
    );
    const completedAt = iso(new Date(ctx.clock.now()));
    await ctx.handle.db.transaction(async (tx) => {
      for (const part of chunk(outcome.events))
        await tx.insert(events).values(part.map(toEventRow));
      await insertSnapshots(tx, outcome.events);
      await tx
        .update(replays)
        .set({
          status: outcome.status,
          completedAt,
          eventCount: outcome.events.length,
          error: outcome.error,
        })
        .where(eq(replays.id, replayId));
      await tx
        .update(branches)
        .set({ status: outcome.branchStatus, outcome: outcome.outcome, updatedAt: completedAt })
        .where(eq(branches.id, branchId));
    });
    return { outcome, completedAt, log };
  };
  const { outcome, completedAt, log } = await run().catch(async (error: unknown) => {
    // Deleting the branch, or its trace, takes the replay with it. Nothing is left to mark or
    // to report as failed, and the caller should hear what happened rather than a 500 for the
    // rows that could not be written.
    if (!(await branchStillExists(ctx, branchId))) {
      throw ApiError.conflict(`branch ${branchId} was deleted while it was being replayed`, {
        branchId,
      });
    }
    const abandoned = await abandonReplay(ctx, replayId, branchId, error);
    // A replay that never ran is the failure most worth hearing about.
    if (abandoned) announceFailure(abandoned.error, abandoned.completedAt, branch);
    throw error;
  });
  ctx.metrics.replays.inc({ status: outcome.status });
  if (outcome.status === "failed") log.error({ error: outcome.error }, "replay failed");
  else
    log.info({ events: outcome.events.length, outcome: outcome.outcome?.kind }, "replay completed");
  // `outcome.metrics` already covers the inherited prefix, the fork event and
  // the replayed events, so no timeline reload is needed.
  const updated = await writeBranchMetrics(ctx, branchId, outcome.metrics);
  if (outcome.status === "failed") announceFailure(outcome.error, completedAt, updated);
  await updateSearchText(ctx, await getTraceRow(ctx, branch.traceId), outcome.events);
  const [replayRow] = await ctx.handle.db
    .select()
    .from(replays)
    .where(eq(replays.id, replayId))
    .limit(1);
  return { replay: toReplay(replayRow as typeof replays.$inferSelect), branch: updated };
}

/**
 * A replay runs inside the request that asked for it, so one that was still running when the
 * process stopped can never finish. Mark it and its branch failed at startup, so that neither
 * reads as in progress for good.
 */
export async function failInterruptedReplays(ctx: ServiceContext): Promise<number> {
  const at = iso(new Date(ctx.clock.now()));
  return ctx.handle.db.transaction(async (tx) => {
    const interrupted = await tx
      .update(replays)
      .set({ status: "failed", completedAt: at, error: "interrupted by an API restart" })
      .where(inArray(replays.status, ["pending", "running"]))
      .returning({ id: replays.id });
    await tx
      .update(branches)
      .set({ status: "failed", updatedAt: at })
      .where(eq(branches.status, "replaying"));
    return interrupted.length;
  });
}

/**
 * The replay's result, unless the agent program takes longer than the limit allows. A replay
 * runs the agent's own program, and one that waits for something that never comes would hold
 * its request, and keep its branch reading as being replayed, for as long as the process
 * lives. The program cannot be stopped from here; what it still does is no longer waited for,
 * and nothing of it is stored.
 */
async function withinTimeLimit<T>(execution: Promise<T>, limitMs: number): Promise<T> {
  if (limitMs <= 0) return execution;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new ApiError(
          504,
          "replay_timeout",
          `the agent program did not finish within ${limitMs / 1000} s (SHADOW_REPLAY_TIMEOUT_SECONDS); the replay was abandoned`,
          { timeoutMs: limitMs },
        ),
      );
    }, limitMs);
  });
  try {
    return await Promise.race([execution, expired]);
  } finally {
    clearTimeout(timer);
    // It may still fail long after anybody listens.
    execution.catch(() => undefined);
  }
}

/** Whether the branch is still there; when that cannot be told, it is taken to be. */
async function branchStillExists(ctx: ServiceContext, branchId: string): Promise<boolean> {
  try {
    const rows = await ctx.handle.db
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.id, branchId))
      .limit(1);
    return rows.length > 0;
  } catch {
    return true;
  }
}

/**
 * Marks a replay that could not be run or stored as failed, and its branch with it. Starting
 * the replay already discarded the branch's earlier output and marked both as in progress;
 * without this they would read so forever. Answers what was stored, or `null` when even that
 * could not be done.
 */
async function abandonReplay(
  ctx: ServiceContext,
  replayId: string,
  branchId: string,
  cause: unknown,
): Promise<{ error: string; completedAt: string } | null> {
  const reason = cause instanceof Error ? cause.message : String(cause);
  const at = iso(new Date(ctx.clock.now()));
  const stored = storableText(`the replay could not be run: ${reason}`.slice(0, 500));
  try {
    await ctx.handle.db.transaction(async (tx) => {
      await tx
        .update(replays)
        .set({ status: "failed", completedAt: at, error: stored })
        .where(eq(replays.id, replayId));
      await tx
        .update(branches)
        .set({ status: "failed", updatedAt: at })
        .where(eq(branches.id, branchId));
    });
    ctx.metrics.replays.inc({ status: "failed" });
    return { error: stored, completedAt: at };
  } catch (error) {
    // The caller still gets the failure that led here.
    ctx.logger.error({ err: error, replayId, branchId }, "could not mark the replay as failed");
    return null;
  }
}
