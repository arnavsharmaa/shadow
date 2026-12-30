import {
  comparisonListQuerySchema,
  createComparisonBodySchema,
  idSchema,
  type Comparison,
} from "@shadow/schemas";
import { comparisonReportMarkdown } from "@shadow/core";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  createComparison,
  deleteComparison,
  getComparison,
  listComparisons,
} from "../../services/comparisons.js";
import { audit } from "../audit.js";
import { csvLine } from "../csv.js";

/** Comparisons a CSV export may hold; the JSON listing pages beyond this with cursors. */
export const MAX_CSV_COMPARISONS = 5_000;
const CSV_COLUMNS = [
  "id",
  "createdAt",
  "traceId",
  "targetTraceId",
  "baseBranchId",
  "baseBranch",
  "targetBranchId",
  "targetBranch",
  "outcome",
  "baseOutcome",
  "targetOutcome",
  "policy",
  "divergenceSequence",
  "divergence",
  "costDelta",
  "tokensDelta",
  "durationMsDelta",
  "toolCallsDelta",
  "stale",
] as const;

/** One comparison as a spreadsheet row: who was compared, what changed and by how much. */
function csvRow(comparison: Comparison): unknown[] {
  const r = comparison.result;
  return [
    comparison.id,
    comparison.createdAt,
    comparison.traceId,
    comparison.targetTraceId,
    comparison.baseBranchId,
    r.base.name,
    comparison.targetBranchId,
    r.target.name,
    r.outcome.changed ? "changed" : "same",
    r.outcome.base?.label,
    r.outcome.target?.label,
    r.policy.changed ? "changed" : "same",
    r.firstDivergence?.sequence,
    r.firstDivergence?.summary,
    r.metrics.totalEstimatedCost.delta,
    r.metrics.totalTokens.delta,
    r.metrics.durationMs.delta,
    r.metrics.toolCalls.delta,
    comparison.stale === true,
  ];
}

export const comparisonRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/comparisons",
    { schema: { tags: ["comparisons"], querystring: comparisonListQuerySchema } },
    async (request, reply) => {
      const { format, ...query } = request.query;
      if (format !== "csv") return listComparisons(app.services, query);
      // Follow the cursors server-side so the caller gets one document, newest first.
      const lines = [csvLine(CSV_COLUMNS)];
      let cursor = query.cursor;
      let count = 0;
      let more = true;
      while (more && count < MAX_CSV_COMPARISONS) {
        const page = await listComparisons(app.services, {
          ...query,
          cursor,
          limit: Math.min(200, MAX_CSV_COMPARISONS - count),
        });
        for (const comparison of page.items) lines.push(csvLine(csvRow(comparison)));
        count += page.items.length;
        more = page.nextCursor !== null && page.items.length > 0;
        cursor = page.nextCursor ?? undefined;
      }
      reply.header("content-type", "text/csv; charset=utf-8");
      reply.header("content-disposition", 'attachment; filename="shadow-comparisons.csv"');
      reply.header("x-shadow-truncated", more ? "true" : "false");
      return reply.send(lines.join(""));
    },
  );

  app.post(
    "/comparisons",
    { schema: { tags: ["comparisons"], body: createComparisonBodySchema } },
    async (request, reply) => {
      const comparison = await createComparison(app.services, request.body);
      await audit(app, request, {
        action: "comparison.created",
        targetType: "comparison",
        targetId: comparison.id,
        traceId: comparison.traceId,
        details: {
          baseBranchId: comparison.baseBranchId,
          targetBranchId: comparison.targetBranchId,
        },
      });
      return reply.status(201).send(comparison);
    },
  );

  app.get(
    "/comparisons/:comparisonId",
    {
      schema: {
        tags: ["comparisons"],
        params: z.object({ comparisonId: idSchema }),
        querystring: z.object({ format: z.enum(["json", "markdown"]).default("json") }),
      },
    },
    async (request, reply) => {
      const comparison = await getComparison(app.services, request.params.comparisonId);
      if (request.query.format === "markdown") {
        reply.header("content-type", "text/markdown; charset=utf-8");
        reply.header("content-disposition", `attachment; filename="${comparison.id}.md"`);
        return reply.send(comparisonReportMarkdown(comparison));
      }
      return comparison;
    },
  );

  app.delete(
    "/comparisons/:comparisonId",
    { schema: { tags: ["comparisons"], params: z.object({ comparisonId: idSchema }) } },
    async (request, reply) => {
      const comparison = await deleteComparison(app.services, request.params.comparisonId);
      await audit(app, request, {
        action: "comparison.deleted",
        targetType: "comparison",
        targetId: comparison.id,
        traceId: comparison.traceId,
        // The names as they were compared: the entry outlives the comparison and the branches.
        details: {
          baseBranchId: comparison.baseBranchId,
          targetBranchId: comparison.targetBranchId,
          base: comparison.result.base.name,
          target: comparison.result.target.name,
          createdAt: comparison.createdAt,
        },
      });
      return reply.status(204).send();
    },
  );
};
