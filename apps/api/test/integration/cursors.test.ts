import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestApp,
  ingestRefundScenario,
  json,
  type ErrorEnvelope,
  type TestApp,
} from "../helpers.js";

const encode = (text: string) => Buffer.from(text, "utf8").toString("base64url");
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
  await ingestRefundScenario(t, "trc_cursors", {});
});

afterAll(async () => {
  await t.close();
});

/** Well-formed cursors whose values no page could have ended on. */
const CRAFTED: [url: string, cursor: string][] = [
  ["/api/v1/comparisons", encode('{"createdAt":"yesterday","id":"cmp_1"}')],
  ["/api/v1/audit", encode('{"s":9007199254740991}')],
  ["/api/v1/audit", encode('{"s":-9007199254740991}')],
  ["/api/v1/traces/trc_cursors/events", encode('{"s":9007199254740991}')],
  ["/api/v1/traces", encode("99999999999999999999999")],
];

describe("crafted cursors", () => {
  it.each(CRAFTED)("%s answers 400 instead of failing in the database", async (url, cursor) => {
    expect((await t.app.inject({ url })).statusCode).toBe(200);
    const response = await t.app.inject({ url: `${url}?cursor=${cursor}` });
    expect(response.statusCode, response.body).toBe(400);
    expect(json<ErrorEnvelope>(response).error).toMatchObject({
      code: "bad_request",
      message: "invalid cursor",
    });
  });

  it("finds no events after a sequence beyond the largest one", async () => {
    const response = await t.app.inject({
      url: "/api/v1/traces/trc_cursors/events?afterSequence=9007199254740991",
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(json(response)).toEqual({ items: [], nextCursor: null });
  });
});
