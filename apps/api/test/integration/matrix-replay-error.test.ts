import type { AgentDefinition } from "@shadow/core";
import type { Branch } from "@shadow/schemas";
import { refundAgentDefinition } from "@shadow/testkit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentRegistry } from "../../src/replay/registry.js";
import type { BatchResult } from "../../src/services/batch.js";
import type { MatrixResult } from "../../src/services/matrix.js";
import { createTestApp, findEvent, ingestRefundScenario, json, type TestApp } from "../helpers.js";

let t: TestApp;

/** Whether the next replays can start, in order; a replay past the end of the list can. */
const starts: boolean[] = [];

beforeAll(async () => {
  // The refund agent as a deployment would register it, with adapters that sometimes cannot
  // start.
  const base = refundAgentDefinition as unknown as AgentDefinition;
  const registry = new AgentRegistry();
  registry.register({
    ...base,
    createAdapters: (options) => {
      if (starts.shift() === false) throw new Error("REFUND_SERVICE_URL is not set");
      return base.createAdapters(options);
    },
  });
  t = await createTestApp({ registry });
});

afterAll(async () => {
  await t.close();
});

describe("a replay that cannot be run, among several", () => {
  it("is a failed variant of a scenario matrix, and the other variants still run", async () => {
    const scenario = await ingestRefundScenario(t, "trc_matrix_unrunnable", {
      startAt: "2026-09-01T09:00:00.000Z",
    });
    const forkEventId = findEvent(scenario.rootEvents, "tool.request", "refund_order").id;
    const variant = (value: number) => ({
      name: `limit-${value}`,
      overrides: [{ kind: "context", op: "set", key: "refundLimit", value }],
    });

    starts.push(true, false, true);
    const response = await t.app.inject({
      method: "POST",
      url: `/api/v1/traces/${scenario.traceId}/forks/matrix`,
      payload: { forkEventId, variants: [variant(50), variant(100), variant(500)] },
    });
    expect(response.statusCode, response.body).toBe(201);
    const { variants } = json<MatrixResult>(response);
    expect(variants.map((v) => [v.name, v.replay.status])).toEqual([
      ["limit-50", "completed"],
      ["limit-100", "failed"],
      ["limit-500", "completed"],
    ]);
    const unrunnable = variants[1];
    expect(unrunnable?.replay.error).toBe(
      "the replay could not be run: REFUND_SERVICE_URL is not set",
    );
    expect(unrunnable?.replay.branchId).toBe(unrunnable?.branch.id);
    expect(unrunnable?.branch.status).toBe("failed");
    // Compared like the others: the fork as far as it got, against its parent.
    for (const v of variants) expect(v.comparisonId).toMatch(/^cmp_/);

    // What the answer says is what is stored.
    const branches = json<{ items: Branch[] }>(
      await t.app.inject({ url: `/api/v1/traces/${scenario.traceId}/branches` }),
    ).items;
    expect(
      branches.filter((b) => b.parentBranchId !== null).map((b) => [b.name, b.status]),
    ).toEqual([
      ["limit-50", variants[0]?.branch.status],
      ["limit-100", "failed"],
      ["limit-500", variants[2]?.branch.status],
    ]);
  });

  it("is a failed result of a batch counterfactual, and the other traces still run", async () => {
    await ingestRefundScenario(t, "trc_batch_unrunnable", {
      seed: "trc_batch_unrunnable",
      startAt: "2026-09-02T09:00:00.000Z",
    });

    // Newest trace first, and its replay is the one that cannot start.
    starts.length = 0;
    starts.push(false, true);
    const response = await t.app.inject({
      method: "POST",
      url: "/api/v1/batch/counterfactuals",
      payload: {
        agent: "refund-agent",
        at: { name: "refund_order" },
        overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 100 }],
        branchName: "policy-fix",
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    const result = json<BatchResult>(response);
    expect(result.results.map((r) => [r.traceId, r.status])).toEqual([
      ["trc_batch_unrunnable", "failed"],
      ["trc_matrix_unrunnable", "ok"],
    ]);
    const failed = result.results[0];
    expect(failed?.status === "failed" ? failed.reason : "").toBe(
      "replay_failed: the replay could not be run: REFUND_SERVICE_URL is not set",
    );
    expect(result.summary).toMatchObject({ failed: 1, skipped: 0 });
    expect(result.summary.changed + result.summary.unchanged).toBe(1);
  });
});
