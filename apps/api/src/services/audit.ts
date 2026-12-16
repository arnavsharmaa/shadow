import { toJson } from "@shadow/core";
import type {
  AuditAction,
  AuditEntry,
  AuditListQuery,
  AuditSummary,
  AuditSummaryQuery,
  JsonObject,
} from "@shadow/schemas";
import { and, asc, desc, eq, gte, lt, lte, max, min, sql, type SQL } from "drizzle-orm";
import { auditLog } from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { ServiceContext } from "./context.js";
import { MAX_INTEGER } from "./cursors.js";
import { iso, isoOrNull } from "./mappers.js";

export interface AuditInput {
  actor: string;
  action: AuditAction;
  targetType:
    | "trace"
    | "branch"
    | "comparison"
    | "artifact"
    | "job"
    | "view"
    | "alert"
    | "collection"
    | "webhook"
    | "key";
  targetId: string;
  traceId?: string | null;
  details?: Record<string, unknown>;
  requestId?: string | null;
}

const ACTOR_PATTERN = /^[\w .@:+/-]{1,128}$/u;

/**
 * The actor a client reports in `x-shadow-actor` (CLI: the OS user; web app: `web`). It is
 * self-reported, not authenticated: anything that does not look like a plain name becomes
 * `anonymous` rather than being stored verbatim.
 */
export function actorFrom(header: string | string[] | undefined): string {
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  return value && ACTOR_PATTERN.test(value) ? value : "anonymous";
}

/** Append one entry. The audit log is best effort: a failed write is logged, never thrown. */
export async function recordAudit(ctx: ServiceContext, input: AuditInput): Promise<void> {
  try {
    await ctx.handle.db.insert(auditLog).values({
      id: ctx.ids.next("aud"),
      at: iso(new Date(ctx.clock.now())),
      actor: input.actor,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      traceId: input.traceId ?? null,
      details: toJson(ctx.redactor.redact(toJson(input.details ?? {}))),
      requestId: input.requestId ?? null,
    });
  } catch (error) {
    ctx.logger.error({ err: error, action: input.action }, "audit write failed");
  }
}

function decodeCursor(raw: string | undefined): number | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { s?: unknown };
    const { s } = parsed;
    if (typeof s === "number" && Number.isInteger(s) && s >= 0 && s <= MAX_INTEGER) return s;
  } catch {
    // fall through
  }
  throw ApiError.badRequest("invalid cursor");
}

type AuditRow = typeof auditLog.$inferSelect;

function toAuditEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    at: iso(row.at),
    actor: row.actor,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    traceId: row.traceId,
    details: row.details as JsonObject,
    requestId: row.requestId,
  };
}

/** Actors a summary names; entries by the others still count towards its total. */
export const MAX_SUMMARY_ACTORS = 50;

/**
 * How many entries match a filter, the time they span, and the counts by action and by
 * actor, most frequent first (ties by name).
 */
export async function summarizeAudit(
  ctx: ServiceContext,
  query: AuditSummaryQuery,
): Promise<AuditSummary> {
  const filters = auditFilters(query);
  const where = filters.length > 0 ? and(...filters) : undefined;
  const entries = sql<number>`count(*)`;
  const db = ctx.handle.db;
  const [totals] = await db
    .select({ total: entries, firstAt: min(auditLog.at), lastAt: max(auditLog.at) })
    .from(auditLog)
    .where(where);
  const actions = await db
    .select({ action: auditLog.action, count: entries })
    .from(auditLog)
    .where(where)
    .groupBy(auditLog.action)
    .orderBy(desc(entries), asc(auditLog.action));
  const actors = await db
    .select({ actor: auditLog.actor, count: entries })
    .from(auditLog)
    .where(where)
    .groupBy(auditLog.actor)
    .orderBy(desc(entries), asc(auditLog.actor))
    .limit(MAX_SUMMARY_ACTORS);
  return {
    total: Number(totals?.total ?? 0),
    firstAt: isoOrNull(totals?.firstAt),
    lastAt: isoOrNull(totals?.lastAt),
    actions: actions.map((row) => ({ action: row.action, count: Number(row.count) })),
    actors: actors.map((row) => ({ actor: row.actor, count: Number(row.count) })),
  };
}

/** Delete entries recorded before `before`; returns how many went. */
export async function pruneAudit(ctx: ServiceContext, before: string): Promise<number> {
  const rows = await ctx.handle.db
    .delete(auditLog)
    .where(lt(auditLog.at, before))
    .returning({ id: auditLog.id });
  return rows.length;
}

/** What a request can narrow the log by, apart from paging. */
type AuditFilter = Pick<
  AuditListQuery,
  "traceId" | "action" | "actor" | "targetType" | "targetId" | "from" | "to"
>;

/** The conditions a filter stands for; `400` when its range is inverted. */
function auditFilters(query: AuditFilter): SQL[] {
  const filters: SQL[] = [];
  if (query.traceId) filters.push(eq(auditLog.traceId, query.traceId));
  if (query.action?.endsWith(".*")) {
    // `key.*` is every action of the group: the ones that start with `key.`.
    const prefix = query.action.slice(0, -1);
    filters.push(sql`starts_with(${auditLog.action}, ${prefix})`);
  } else if (query.action) {
    filters.push(eq(auditLog.action, query.action));
  }
  if (query.actor) filters.push(eq(auditLog.actor, query.actor));
  if (query.targetType) filters.push(eq(auditLog.targetType, query.targetType));
  if (query.targetId) filters.push(eq(auditLog.targetId, query.targetId));
  if (query.from && query.to && Date.parse(query.from) > Date.parse(query.to)) {
    throw ApiError.badRequest("from must not be after to");
  }
  if (query.from) filters.push(gte(auditLog.at, query.from));
  if (query.to) filters.push(lte(auditLog.at, query.to));
  return filters;
}

/** Newest first, keyset-paginated on the insertion sequence. */
export async function listAudit(
  ctx: ServiceContext,
  query: AuditListQuery,
): Promise<{ items: AuditEntry[]; nextCursor: string | null }> {
  const filters: SQL[] = [];
  const after = decodeCursor(query.cursor);
  if (after !== null) filters.push(lt(auditLog.seq, after));
  filters.push(...auditFilters(query));
  const rows = await ctx.handle.db
    .select()
    .from(auditLog)
    .where(filters.length > 0 ? and(...filters) : undefined)
    .orderBy(desc(auditLog.seq))
    .limit(query.limit + 1);
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toAuditEntry),
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(JSON.stringify({ s: last.seq }), "utf8").toString("base64url")
        : null,
  };
}
