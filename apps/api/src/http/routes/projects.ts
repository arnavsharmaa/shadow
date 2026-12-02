import { createProjectBodySchema, traceStatusSchema } from "@shadow/schemas";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { createProject, listAgents, listProjects } from "../../services/projects.js";
import {
  agentStats,
  agentTrend,
  modelStats,
  overview,
  toolStats,
  type AgentStats,
  type AgentTrendPoint,
  type ModelStats,
  type ToolStats,
} from "../../services/stats.js";
import { csvLine } from "../csv.js";
import { projectOf } from "../project-scope.js";

const agentStatsQuerySchema = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  project: z.string().max(64).optional(),
});
const agentListQuerySchema = agentStatsQuerySchema.extend({
  /** Only traces in the collection with this name. */
  collection: z.string().max(64).optional(),
  /** `csv` answers the rows as a spreadsheet instead of JSON. */
  format: z.enum(["json", "csv"]).default("json"),
});

const usageQuerySchema = agentStatsQuerySchema.extend({
  agent: z.string().max(64).optional(),
  /** Only traces in the collection with this name. */
  collection: z.string().max(64).optional(),
  /** Only traces in this state. */
  status: traceStatusSchema.optional(),
  /** Only traces that ended with this outcome kind; `none` for traces without an outcome. */
  outcome: z.string().min(1).max(64).optional(),
  /** `csv` answers the rows as a spreadsheet instead of JSON. */
  format: z.enum(["json", "csv"]).default("json"),
});

/** The columns of the usage CSVs: the fields of a row, in the order the JSON documents them. */
const AGENT_CSV_COLUMNS = [
  "agentSlug",
  "agentName",
  "projectSlug",
  "projectName",
  "traces",
  "completed",
  "failed",
  "running",
  "policyViolations",
  "toolErrors",
  "avgDurationMs",
  "p95DurationMs",
  "totalEstimatedCost",
  "avgEstimatedCost",
  "totalTokens",
  "lastStartedAt",
] as const satisfies readonly (keyof AgentStats)[];
const MODEL_CSV_COLUMNS = [
  "provider",
  "model",
  "calls",
  "traces",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "estimatedCost",
  "pricedCalls",
  "lastUsedAt",
] as const satisfies readonly (keyof ModelStats)[];
const TOOL_CSV_COLUMNS = [
  "tool",
  "calls",
  "traces",
  "errors",
  "blocked",
  "errorRate",
  "avgDurationMs",
  "p95DurationMs",
  "estimatedCost",
  "lastUsedAt",
] as const satisfies readonly (keyof ToolStats)[];

/** Usage rows as a CSV document: the column names, then one line per row in the given order. */
function usageCsv<Row>(columns: readonly (keyof Row & string)[], rows: readonly Row[]): string {
  return [csvLine(columns), ...rows.map((row) => csvLine(columns.map((c) => row[c])))].join("");
}

const agentTrendQuerySchema = agentStatsQuerySchema.extend({
  bucket: z.enum(["hour", "day"]).default("day"),
  /** Only traces in the collection with this name. */
  collection: z.string().max(64).optional(),
  /** `csv` answers the buckets as a spreadsheet instead of JSON. */
  format: z.enum(["json", "csv"]).default("json"),
});
/** The columns of a trend CSV: the fields of a bucket, in the order the JSON documents them. */
const TREND_CSV_COLUMNS = [
  "start",
  "traces",
  "completed",
  "failed",
  "policyViolations",
  "avgDurationMs",
  "p95DurationMs",
  "totalEstimatedCost",
  "totalTokens",
] as const satisfies readonly (keyof AgentTrendPoint)[];
const agentParams = z.object({ agentSlug: z.string().min(1).max(64) });
const overviewQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(14),
  to: z.iso.datetime({ offset: true }).optional(),
  project: z.string().max(64).optional(),
  /** Only traces in the collection with this name. */
  collection: z.string().max(64).optional(),
});

export const projectRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get("/projects", { schema: { tags: ["projects"] } }, async (request) => {
    // A pinned key sees its own project only.
    const pinned = projectOf(request);
    const items = await listProjects(app.services);
    return { items: pinned ? items.filter((p) => p.slug === pinned) : items };
  });

  app.post(
    "/projects",
    { schema: { tags: ["projects"], body: createProjectBodySchema } },
    async (request, reply) => {
      const project = await createProject(app.services, request.body);
      return reply.status(201).send(project);
    },
  );

  app.get(
    "/agents",
    { schema: { tags: ["projects"], querystring: z.object({ projectId: z.string().optional() }) } },
    async (request) => ({
      items: await listAgents(app.services, {
        projectId: request.query.projectId,
        project: projectOf(request) ?? undefined,
      }),
      replayable: app.services.registry
        .list()
        .map((d) => ({ slug: d.slug, name: d.name, description: d.description ?? null })),
    }),
  );

  /** Per-agent volume, failure, policy-violation, latency, cost and token aggregates. */
  app.get(
    "/stats/agents",
    { schema: { tags: ["projects"], querystring: agentListQuerySchema } },
    async (request, reply) => {
      const items = await agentStats(app.services, request.query);
      if (request.query.format === "csv") {
        reply.header("content-type", "text/csv; charset=utf-8");
        reply.header("content-disposition", 'attachment; filename="shadow-agent-stats.csv"');
        return reply.send(usageCsv(AGENT_CSV_COLUMNS, items));
      }
      return { from: request.query.from ?? null, to: request.query.to ?? null, items };
    },
  );

  /** Model requests grouped by provider and model, with tokens and estimated cost. */
  app.get(
    "/stats/models",
    {
      schema: {
        tags: ["projects"],
        querystring: usageQuerySchema,
      },
    },
    async (request, reply) => {
      const items = await modelStats(app.services, request.query);
      if (request.query.format === "csv") {
        reply.header("content-type", "text/csv; charset=utf-8");
        reply.header("content-disposition", 'attachment; filename="shadow-model-usage.csv"');
        return reply.send(usageCsv(MODEL_CSV_COLUMNS, items));
      }
      return { from: request.query.from ?? null, to: request.query.to ?? null, items };
    },
  );

  /** Tool calls grouped by tool, with error counts, latency and cost; busiest first. */
  app.get(
    "/stats/tools",
    { schema: { tags: ["projects"], querystring: usageQuerySchema } },
    async (request, reply) => {
      const items = await toolStats(app.services, request.query);
      if (request.query.format === "csv") {
        reply.header("content-type", "text/csv; charset=utf-8");
        reply.header("content-disposition", 'attachment; filename="shadow-tool-usage.csv"');
        return reply.send(usageCsv(TOOL_CSV_COLUMNS, items));
      }
      return { from: request.query.from ?? null, to: request.query.to ?? null, items };
    },
  );

  /** Totals, deltas, a daily series and the busiest agents for the overview page. */
  app.get(
    "/stats/overview",
    { schema: { tags: ["projects"], querystring: overviewQuerySchema } },
    async (request) => overview(app.services, request.query),
  );

  /** The price table used to estimate costs for events that arrive without one. */
  app.get("/pricing", { schema: { tags: ["projects"] } }, async () => ({
    version: app.services.pricing.version,
    items: app.services.pricing.list(),
  }));

  /** One agent's traces bucketed by hour or day (UTC), empty buckets included. */
  app.get(
    "/stats/agents/:agentSlug/timeseries",
    {
      schema: { tags: ["projects"], params: agentParams, querystring: agentTrendQuerySchema },
    },
    async (request, reply) => {
      const trend = await agentTrend(app.services, request.params.agentSlug, request.query);
      if (request.query.format === "csv") {
        reply.header("content-type", "text/csv; charset=utf-8");
        reply.header("content-disposition", 'attachment; filename="shadow-agent-trend.csv"');
        return reply.send(usageCsv(TREND_CSV_COLUMNS, trend.points));
      }
      return trend;
    },
  );
};
