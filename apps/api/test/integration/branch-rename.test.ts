import type { Branch } from "@shadow/schemas";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
  findEvent,
  ingestRefundScenario,
  json,
  type ErrorEnvelope,
  type RefundScenario,
  type TestApp,
} from "../helpers.js";

let t: TestApp;
let scenario: RefundScenario;
let elsewhere: RefundScenario;

const fork = (target: RefundScenario, name?: string) =>
  t.app.inject({
    method: "POST",
    url: `/api/v1/traces/${target.traceId}/forks`,
    payload: {
      forkEventId: findEvent(target.rootEvents, "tool.request", "refund_order").id,
      name,
      overrides: [],
    },
  });
const forked = async (target: RefundScenario, name: string): Promise<Branch> => {
  const response = await fork(target, name);
  expect(response.statusCode, response.body).toBe(201);
  return json<{ branch: Branch }>(response).branch;
};
const rename = (branchId: string, name: string) =>
  t.app.inject({ method: "PATCH", url: `/api/v1/branches/${branchId}`, payload: { name } });
const nameOf = async (branchId: string): Promise<string> =>
  json<Branch>(await t.app.inject({ url: `/api/v1/branches/${branchId}` })).name;

beforeAll(async () => {
  t = await createTestApp();
  scenario = await ingestRefundScenario(t, "trc_branch_rename", {});
  elsewhere = await ingestRefundScenario(t, "trc_branch_rename_other", {
    seed: "trc_branch_rename_other",
  });
});

afterAll(async () => {
  await t.close();
});

describe("renaming a branch", () => {
  it("refuses a name that another branch of the trace has", async () => {
    const candidate = await forked(scenario, "candidate");
    const other = await forked(scenario, "other");

    const taken = await rename(other.id, "candidate");
    expect(taken.statusCode, taken.body).toBe(409);
    expect(json<ErrorEnvelope>(taken).error).toMatchObject({
      code: "conflict",
      message: "a branch named 'candidate' already exists",
      details: { name: "candidate", branchId: candidate.id },
    });
    // The root's name is taken like any other.
    const root = await rename(other.id, "main");
    expect(root.statusCode, root.body).toBe(409);
    expect(json<ErrorEnvelope>(root).error.details).toEqual({
      name: "main",
      branchId: scenario.rootBranchId,
    });
    expect(await nameOf(other.id)).toBe("other");
    expect(await nameOf(candidate.id)).toBe("candidate");

    // Its own name is not a clash, and a free name is taken as before.
    expect((await rename(other.id, "other")).statusCode).toBe(200);
    const free = await rename(other.id, "second");
    expect(free.statusCode, free.body).toBe(200);
    expect(json<Branch>(free).name).toBe("second");
    // The name it gave up can be used again.
    expect((await rename(candidate.id, "other")).statusCode).toBe(200);
  });

  it("does not take spaces around a name for a different name", async () => {
    const spaced = await forked(scenario, "spaced");
    const twin = await forked(scenario, "twin");

    const padded = await rename(twin.id, "  spaced ");
    expect(padded.statusCode, padded.body).toBe(409);
    expect(json<ErrorEnvelope>(padded).error.details).toEqual({
      name: "spaced",
      branchId: spaced.id,
    });
    const trimmed = await rename(twin.id, "  tidy  ");
    expect(trimmed.statusCode, trimmed.body).toBe(200);
    expect(json<Branch>(trimmed).name).toBe("tidy");
    const blank = await rename(twin.id, "   ");
    expect(blank.statusCode).toBe(400);
    expect(json<ErrorEnvelope>(blank).error.code).toBe("validation_error");
    expect(await nameOf(twin.id)).toBe("tidy");

    // A fork is named by the same rule.
    const again = await fork(scenario, " spaced ");
    expect(again.statusCode, again.body).toBe(409);
    const created = await fork(scenario, "  roomy ");
    expect(created.statusCode, created.body).toBe(201);
    expect(json<{ branch: Branch }>(created).branch.name).toBe("roomy");
  });

  it("leaves the names of other traces alone", async () => {
    const here = await forked(scenario, "shared");
    const there = await forked(elsewhere, "theirs");
    const renamed = await rename(there.id, "shared");
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(await nameOf(there.id)).toBe("shared");
    expect(await nameOf(here.id)).toBe("shared");
    // Metadata alone never clashes.
    const tagged = await t.app.inject({
      method: "PATCH",
      url: `/api/v1/branches/${here.id}`,
      payload: { metadata: { owner: "qa" } },
    });
    expect(tagged.statusCode, tagged.body).toBe(200);
    expect(json<Branch>(tagged)).toMatchObject({ name: "shared", metadata: { owner: "qa" } });
  });
});
