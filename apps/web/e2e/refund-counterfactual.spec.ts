import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const REFUND_TRACE_ID = "trc_demo_refund_violation";

async function openRefundTrace(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("trace-explorer")).toBeVisible();
  const row = page.locator('[data-testid="trace-row"][data-trace-id="trc_demo_refund_violation"]');
  await expect(row).toBeVisible();
  await row.getByTestId("trace-link").click();
  await expect(page.getByTestId("trace-detail")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/traces/${REFUND_TRACE_ID}`));
}

test.describe("Refund agent: rewind, fork, replay, compare", () => {
  test("the canonical counterfactual workflow works end to end", async ({
    page,
    request,
    context,
  }) => {
    // 1. Trace Explorer lists the seeded traces with their key columns.
    await page.goto("/");
    await expect(page.getByTestId("trace-table")).toBeVisible();
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(7);
    const refundRow = page.locator(
      '[data-testid="trace-row"][data-trace-id="trc_demo_refund_violation"]',
    );
    await expect(refundRow).toContainText("Policy violation");
    await expect(refundRow).toContainText("failed");

    // 2. Open the refund trace.
    await refundRow.getByTestId("trace-link").click();
    await expect(page.getByTestId("trace-detail")).toBeVisible();
    await expect(page.getByTestId("trace-header")).toContainText(
      "Refund Agent".length > 0 ? "refund-agent" : "",
    );
    // Metadata shows as chips that lead to the explorer filtered to the same entry.
    const chip = page.locator('[data-testid="metadata-chip"][data-key="customerId"]');
    await expect(chip).toContainText("cus_1001");
    await expect(chip).toHaveAttribute("href", "/?meta=customerId%3Dcus_1001");
    // The header offers the selected branch's events as CSV, served by the API.
    const csvLink = page.getByTestId("export-events-csv");
    await expect(csvLink).toHaveAttribute("href", /\/events\?branchId=br_.*format=csv$/);
    const csv = await request.get((await csvLink.getAttribute("href")) ?? "");
    expect(csv.status()).toBe(200);
    expect(csv.headers()["content-type"]).toContain("text/csv");
    expect((await csv.text()).split("\r\n")[0]).toMatch(/^sequence,timestamp,eventType/);

    // 3. Select the refund step (the refund_order tool request) in the execution tree.
    const refundNode = page.locator(
      '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="refund_order"]',
    );
    await expect(refundNode).toBeVisible();
    await refundNode.click();
    await expect(page.getByTestId("event-name")).toHaveText("refund_order");
    await expect(page.getByTestId("event-input")).toContainText("480");

    // The email the agent sent is stored as an artifact linked to the send_email response.
    await page
      .locator(
        '[data-testid="event-node"][data-event-type="tool.response"][data-event-name="send_email"]',
      )
      .click();
    await expect(page.getByTestId("event-artifacts")).toContainText(
      "email to jordan.blake@example.com",
    );
    await expect(page.getByTestId("event-artifacts")).toContainText("Your refund has been issued");
    await refundNode.click();

    // 4. Inspect the state: the agent believed the autonomous limit was 500.
    const inspector = page.getByTestId("state-inspector");
    await expect(inspector).toBeVisible();
    await expect(page.getByTestId("context-value-refundLimit")).toHaveText("500");
    await page.getByTestId("inspector-tab-state").click();
    await expect(page.getByTestId("state-json")).toContainText("selectedOrderId");
    await page.getByTestId("inspector-tab-context").click();

    // 5. Fork from here.
    await page.getByTestId("fork-from-here").click();
    const dialog = page.getByTestId("fork-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("refund_order");

    // 6. Change the refund limit from 500 to 100 via a context override.
    await dialog.getByTestId("context-chip-refundLimit").click();
    const row = dialog.getByTestId("override-row").first();
    await expect(row.getByTestId("override-field")).toHaveValue("refundLimit");
    await expect(row.getByTestId("override-value")).toHaveValue("500");
    await row.getByTestId("override-value").fill("100");
    await dialog.getByTestId("fork-name").fill("fork-limit-100");

    // 7. Start the deterministic replay; 8/9. Shadow navigates to the comparison.
    await dialog.getByTestId("run-counterfactual").click();
    await expect(page).toHaveURL(/\/compare\?comparison=cmp_/, { timeout: 60_000 });
    const comparison = page.getByTestId("comparison-view");
    await expect(comparison).toBeVisible();
    await expect(page.getByTestId("base-branch-name")).toHaveText("main");
    await expect(page.getByTestId("target-branch-name")).toHaveText("fork-limit-100");

    // 10. The policy outcome changed: violation -> approval requested.
    await expect(page.getByTestId("metric-outcome-base")).toHaveText("Policy violation");
    await expect(page.getByTestId("metric-outcome-target")).toHaveText("Approval requested");
    await expect(page.getByTestId("metric-policy")).toContainText("changed");
    await expect(page.getByTestId("metric-cost-delta")).toContainText("-");

    // 11. The first divergence is the refund policy evaluation.
    const divergence = page.getByTestId("first-divergence");
    await expect(divergence).toBeVisible();
    await expect(page.getByTestId("first-divergence-summary")).toContainText(
      "refund.autonomous_limit",
    );
    await expect(page.getByTestId("first-divergence-summary")).toContainText("approval_required");
    await expect(page.getByTestId("first-divergence-fields")).toContainText("output.decision");
    await expect(page.getByTestId("applied-overrides")).toContainText("refundLimit = 100");
    await expect(page.getByTestId("context-diff")).toContainText("refundLimit");

    // The report that the copy button and the API share.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByTestId("copy-markdown").click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("# main vs fork-limit-100");
    const comparisonId = new URL(page.url()).searchParams.get("comparison") ?? "";
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const report = await request.get(
      `${apiUrl}/api/v1/comparisons/${comparisonId}?format=markdown`,
    );
    expect(report.headers()["content-type"]).toContain("text/markdown");
    expect(await report.text()).toContain("# main vs fork-limit-100");

    // The new branch is visible in the trace detail and its lineage shows the override.
    await page.getByTestId("target-branch-name").click();
    await expect(page.getByTestId("trace-detail")).toBeVisible();
    await expect(page.getByTestId("branch-select")).toContainText("fork-limit-100");
    await expect(page.getByTestId("branch-outcome")).toHaveText("Approval requested");
    await expect(
      page.locator('[data-testid="event-node"][data-event-type="human.approval_requested"]'),
    ).toBeVisible();
  });

  test("branch graph supports renaming and deleting forks", async ({ page }) => {
    await openRefundTrace(page);
    await page.getByTestId("tab-branches").click();
    const graph = page.getByTestId("branch-graph");
    await expect(graph).toBeVisible();
    const nodes = graph.locator('[data-testid="branch-node"]');
    await expect(nodes.first()).toBeVisible();
    const initial = await nodes.count();
    expect(initial).toBeGreaterThanOrEqual(2);

    // Rename the seeded fork.
    await graph.getByRole("button", { name: "Rename fork-1" }).click();
    const rename = page.getByTestId("rename-dialog");
    await rename.getByLabel("New name").fill("limit-100-seeded");
    await rename.getByRole("button", { name: "Save" }).click();
    await expect(graph).toContainText("limit-100-seeded");

    // Create a temporary fork with a tool-result override, then delete it.
    await page.getByTestId("tab-events").click();
    await page
      .locator(
        '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="send_email"]',
      )
      .click();
    await page.getByTestId("fork-from-here").click();
    const dialog = page.getByTestId("fork-dialog");
    await dialog.getByTestId("fork-name").fill("fork-temporary");
    await dialog.getByTestId("add-tool-result-override").click();
    await dialog.getByTestId("override-value").fill('{"status":"queued","messageId":"msg_test"}');
    await dialog.getByTestId("run-counterfactual").click();
    await expect(page).toHaveURL(/\/compare\?comparison=/, { timeout: 60_000 });
    await expect(page.getByTestId("first-divergence-summary")).toContainText("send_email");
    await expect(page.getByTestId("target-branch-name")).toHaveText("fork-temporary");

    await page.goto(`/traces/${REFUND_TRACE_ID}`);
    await page.getByTestId("tab-branches").click();
    const after = page.getByTestId("branch-graph").locator('[data-testid="branch-node"]');
    await expect(after).toHaveCount(initial + 1);

    // A name that another branch has is refused in the dialog, and the branch keeps its name.
    await page.getByRole("button", { name: "Rename fork-temporary" }).click();
    await rename.getByLabel("New name").fill("main");
    await rename.getByRole("button", { name: "Save" }).click();
    await expect(rename.getByRole("alert")).toHaveText("a branch named 'main' already exists");
    await rename.getByRole("button", { name: "Cancel" }).click();
    await expect(rename).toBeHidden();
    await expect(page.getByRole("button", { name: "Rename fork-temporary" })).toBeVisible();
    // The refusal was about that attempt: neither dialog shows it when opened next.
    await page.getByRole("button", { name: "Rename fork-temporary" }).click();
    await expect(rename.getByLabel("New name")).toHaveValue("fork-temporary");
    await expect(rename.getByRole("alert")).toHaveCount(0);
    await rename.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Delete fork-temporary" }).click();
    await expect(page.getByTestId("delete-dialog")).toBeVisible();
    await expect(page.getByTestId("delete-dialog").getByRole("alert")).toHaveCount(0);
    await page.getByTestId("confirm-delete").click();
    await expect(after).toHaveCount(initial);
  });

  test("deleting a branch says what is deleted with it", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const trace = (await (
      await request.get(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}`)
    ).json()) as { branches: { id: string; parentBranchId: string | null }[] };
    const root = trace.branches.find((b) => b.parentBranchId === null);
    if (!root) throw new Error("the refund trace has no root branch");
    const listed = await request.get(
      `${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/events?eventType=tool.request&limit=200`,
    );
    const requests = ((await listed.json()) as { items: { id: string; name: string }[] }).items;
    const fork = async (name: string, forkEventId: string, parentBranchId?: string) => {
      const forked = await request.post(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/forks`, {
        data: {
          forkEventId,
          name,
          ...(parentBranchId ? { parentBranchId } : {}),
          overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 100 }],
        },
      });
      expect(forked.status(), await forked.text()).toBe(201);
      return ((await forked.json()) as { branch: { id: string } }).branch.id;
    };
    const compare = async (baseBranchId: string, targetBranchId: string) => {
      const made = await request.post(`${apiUrl}/api/v1/comparisons`, {
        data: { baseBranchId, targetBranchId },
      });
      expect(made.status(), await made.text()).toBe(201);
    };
    const stamp = Date.now();
    // A fork with a fork of its own, from a step they both inherit, and three comparisons
    // between them and the original.
    const parent = await fork(
      `fork-extent-${stamp}`,
      requests.find((e) => e.name === "refund_order")?.id ?? "",
    );
    try {
      const child = await fork(
        `fork-extent-child-${stamp}`,
        requests.find((e) => e.name === "read_customer")?.id ?? "",
        parent,
      );
      await compare(root.id, parent);
      await compare(root.id, child);
      await compare(parent, child);

      await page.goto(`/traces/${REFUND_TRACE_ID}`);
      await page.getByTestId("tab-branches").click();
      const dialog = page.getByTestId("delete-dialog");

      // The fork of the fork: nothing was forked from it, and two comparisons are its own.
      await page.getByRole("button", { name: `Delete fork-extent-child-${stamp}` }).click();
      await expect(dialog.getByTestId("delete-extent")).toHaveText(
        "2 comparisons made with it are deleted too.",
      );
      await dialog.getByRole("button", { name: "Cancel" }).click();

      // The fork itself takes its own fork and all three comparisons.
      await page.getByRole("button", { name: `Delete fork-extent-${stamp}` }).click();
      const extent = dialog.getByTestId("delete-extent");
      await expect(extent).toContainText(
        `The branch forked from it is deleted with it: fork-extent-child-${stamp}.`,
      );
      await expect(extent).toContainText("3 comparisons made with these branches are deleted too.");
      await dialog.getByTestId("confirm-delete").click();
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("button", { name: `Delete fork-extent-${stamp}` })).toHaveCount(
        0,
      );
      await expect(
        page.getByRole("button", { name: `Delete fork-extent-child-${stamp}` }),
      ).toHaveCount(0);
      const left = await request.get(`${apiUrl}/api/v1/comparisons?branchId=${parent}`);
      expect(((await left.json()) as { items: unknown[] }).items).toEqual([]);
    } finally {
      // Gone already when the test got that far.
      await request.delete(`${apiUrl}/api/v1/branches/${parent}`);
    }
  });

  test("the execution tree can be filtered by name or type", async ({ page }) => {
    await openRefundTrace(page);
    const nodes = page.locator('[data-testid="event-node"]');
    await expect(nodes.first()).toBeVisible();
    const total = await nodes.count();

    await page.getByTestId("event-filter").fill("refund_order");
    await expect(page.getByTestId("event-filter-count")).toContainText("match");
    const matching = await nodes.count();
    expect(matching).toBeGreaterThan(0);
    expect(matching).toBeLessThan(total);
    for (const name of await nodes.evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-event-name")),
    )) {
      expect(name).toBe("refund_order");
    }
    await nodes.first().click();
    await expect(page.getByTestId("event-name")).toHaveText("refund_order");

    await page.getByTestId("event-filter").fill("policy.");
    for (const type of await nodes.evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-event-type")),
    )) {
      expect(type?.startsWith("policy.")).toBe(true);
    }

    await page.getByTestId("event-filter").fill("");
    await expect(nodes).toHaveCount(total);
  });

  test("tags can be added and removed from the trace header", async ({ page }) => {
    await openRefundTrace(page);
    const editor = page.getByTestId("tag-editor");
    await expect(editor).toBeVisible();
    const before = await editor.locator('[data-testid="trace-tag"]').count();

    await editor.getByTestId("tag-input").fill("triaged, e2e-check");
    await editor.getByTestId("tag-input").press("Enter");
    await expect(editor.locator('[data-testid="trace-tag"][data-tag="triaged"]')).toBeVisible();
    await expect(editor.locator('[data-testid="trace-tag"][data-tag="e2e-check"]')).toBeVisible();

    // The change is persisted: it survives a reload and reaches the explorer's tag filter.
    await page.reload();
    await expect(
      page.getByTestId("tag-editor").locator('[data-testid="trace-tag"][data-tag="triaged"]'),
    ).toBeVisible();
    await page.goto("/?tag=e2e-check");
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(1);
    await expect(
      page.locator('[data-testid="trace-row"][data-trace-id="trc_demo_refund_violation"]'),
    ).toBeVisible();

    await openRefundTrace(page);
    await page.getByRole("button", { name: "Remove tag triaged" }).click();
    await expect(
      page.getByTestId("tag-editor").locator('[data-testid="trace-tag"][data-tag="triaged"]'),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Remove tag e2e-check" }).click();
    await expect(page.getByTestId("tag-editor").locator('[data-testid="trace-tag"]')).toHaveCount(
      before,
    );
  });

  test("a share link opens a read-only view of the trace", async ({ page }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    // Create the link from the trace page's share dialog.
    await page.goto("/traces/trc_demo_refund_violation");
    await page.getByTestId("share-trace").click();
    const dialog = page.getByTestId("share-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("share-expires").selectOption("1");
    await dialog.getByTestId("share-note").fill("e2e");
    await dialog.getByTestId("create-share").click();
    const viewer = await dialog.getByTestId("share-viewer-link").textContent();
    const token = (viewer ?? "").split("/shared/")[1] ?? "";
    expect(token).toMatch(/^shs_/);
    await expect(dialog.getByTestId("share-bundle-link")).toHaveText(
      `${apiUrl}/api/v1/shared/${token}`,
    );
    const row = dialog.locator('[data-testid="share-row"]').first();
    await expect(row).toContainText("e2e");
    await expect(row.getByTestId("share-state")).toHaveText("active");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await page.goto(`/shared/${token}`);
    await expect(page.getByTestId("shared-trace-name")).toHaveText(
      "refund-request: defective headphones",
    );
    await expect(page.getByTestId("shared-import-command")).toContainText(
      `shadow traces import ${apiUrl}/api/v1/shared/${token}`,
    );
    const refund = page.locator(
      '[data-testid="shared-event"][data-event-type="tool.request"][data-event-name="refund_order"]',
    );
    await refund.click();
    await expect(page.getByTestId("shared-event-detail")).toContainText("refund_order");
    // Fork branches show their inherited prefix plus their own events.
    const branch = page.getByTestId("shared-branch");
    const options = await branch.locator("option").allTextContents();
    expect(options.length).toBeGreaterThan(1);
    await branch.selectOption({ index: 1 });
    await expect(page.locator('[data-testid="shared-event"]').first()).toBeVisible();
    await expect(page.getByRole("button", { name: /fork/i })).toHaveCount(0);

    // Revoking from the dialog makes the link unavailable.
    await page.goto("/traces/trc_demo_refund_violation");
    await page.getByTestId("share-trace").click();
    const active = page
      .getByTestId("share-dialog")
      .locator('[data-testid="share-row"]', { hasText: "e2e" })
      .first();
    await active.getByTestId("revoke-share").click();
    await expect(active.getByTestId("share-state")).toHaveText("revoked");
    await page.goto(`/shared/${token}`);
    await expect(page.getByTestId("shared-unavailable")).toBeVisible();

    // Several open links are closed together, after a confirmation.
    await page.goto("/traces/trc_demo_refund_violation");
    await page.getByTestId("share-trace").click();
    const again = page.getByTestId("share-dialog");
    await expect(again.getByTestId("share-table")).toBeVisible();
    for (const note of ["e2e-first", "e2e-second"]) {
      await again.getByTestId("share-note").fill(note);
      await again.getByTestId("create-share").click();
      await expect(
        again.locator('[data-testid="share-row"]', { hasText: note }).first(),
      ).toBeVisible();
    }
    const second = await again.getByTestId("share-viewer-link").textContent();
    const secondToken = (second ?? "").split("/shared/")[1] ?? "";
    await expect(again.getByTestId("share-summary")).toContainText(/\d+ links are open\./);
    // Cancelling leaves the links alone.
    await again.getByTestId("revoke-all-shares").click();
    await again.getByRole("button", { name: "Cancel" }).click();
    await expect(again.getByTestId("share-summary")).toContainText(/\d+ links are open\./);
    await again.getByTestId("revoke-all-shares").click();
    await again.getByTestId("confirm-revoke-all").click();
    await expect(again.getByTestId("share-summary")).toHaveCount(0);
    await expect(again.locator('[data-testid="share-state"]', { hasText: "active" })).toHaveCount(
      0,
    );
    await expect(again.getByTestId("share-created")).toHaveCount(0);
    await page.goto(`/shared/${secondToken}`);
    await expect(page.getByTestId("shared-unavailable")).toBeVisible();
  });

  test("the shares page lists links across traces and revokes them", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const stamp = `e2e-shares-${Date.now()}`;
    const traceId = "trc_demo_refund_violation";
    const create = async (note: string) => {
      const response = await request.post(`${apiUrl}/api/v1/traces/${traceId}/shares`, {
        data: { expiresInHours: 1, note },
      });
      expect(response.status()).toBe(201);
      return (await response.json()) as { path: string };
    };
    const used = await create(`${stamp}-used`);
    await create(`${stamp}-unused`);
    expect((await request.get(`${apiUrl}${used.path}`)).status()).toBe(200);
    try {
      await page.goto("/");
      await page.getByTestId("nav-shares").click();
      await expect(page).toHaveURL(/\/shares$/);
      const row = (note: string) =>
        page.locator('[data-testid="shares-row"]', { hasText: `${stamp}-${note}` });
      await expect(row("used")).toContainText("1×");
      await expect(row("unused")).toContainText("never");
      await expect(row("used").getByRole("link")).toHaveAttribute("href", `/traces/${traceId}`);

      await page.getByTestId("shares-opened").selectOption("false");
      await expect(page).toHaveURL(/opened=false/);
      await expect(row("used")).toHaveCount(0);
      await expect(row("unused")).toBeVisible();

      // Revoking asks first; a revoked link leaves the list of active ones.
      await row("unused").getByTestId("shares-revoke").click();
      await row("unused").getByRole("button", { name: "Cancel" }).click();
      await expect(row("unused").getByTestId("shares-row-state")).toHaveText("active");
      await row("unused").getByTestId("shares-revoke").click();
      await row("unused").getByTestId("shares-confirm-revoke").click();
      await expect(row("unused")).toHaveCount(0);
      await page.getByTestId("shares-state").selectOption("revoked");
      await expect(page).toHaveURL(/state=revoked/);
      await expect(row("unused").getByTestId("shares-row-state")).toHaveText("revoked");
      await expect(row("unused").getByTestId("shares-revoke")).toHaveCount(0);
      // Two filters changed one right after the other both take effect.
      await page.getByTestId("shares-opened").selectOption("");
      await page.getByTestId("shares-state").selectOption("all");
      await expect(page).toHaveURL(/\/shares\?state=all$/);
      await expect(row("used").getByTestId("shares-row-state")).toHaveText("active");
      await expect(row("unused").getByTestId("shares-row-state")).toHaveText("revoked");
    } finally {
      await request.delete(`${apiUrl}/api/v1/traces/${traceId}/shares`);
    }
    expect((await request.get(`${apiUrl}${used.path}`)).status()).toBe(404);
  });

  test("OTLP-imported traces fork without replay", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const traceId = "e2e0000000000000000000000000abcd";
    const ns = (offsetMs: number) =>
      String(1_788_253_924_000_000_000n + BigInt(offsetMs) * 1_000_000n);
    const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
    const imported = await request.post(`${apiUrl}/api/v1/otlp/v1/traces`, {
      data: {
        resourceSpans: [
          {
            resource: {
              attributes: [str("service.name", "otel-bot"), str("service.namespace", "e2e")],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: "e2e0000000000001",
                    name: "handle ticket",
                    kind: 2,
                    startTimeUnixNano: ns(0),
                    endTimeUnixNano: ns(500),
                  },
                  {
                    traceId,
                    spanId: "e2e0000000000002",
                    parentSpanId: "e2e0000000000001",
                    name: "execute_tool lookup",
                    kind: 1,
                    startTimeUnixNano: ns(100),
                    endTimeUnixNano: ns(200),
                    attributes: [
                      str("gen_ai.operation.name", "execute_tool"),
                      str("gen_ai.tool.name", "lookup"),
                      str("gen_ai.tool.call.result", '{"found":true}'),
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(imported.ok()).toBeTruthy();

    await page.goto(`/traces/trc_otel_${traceId}`);
    await expect(page.getByTestId("trace-detail")).toBeVisible();
    await expect(page.getByTestId("replay-unavailable-badge")).toBeVisible();
    await page
      .locator(
        '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="lookup"]',
      )
      .click();
    await page.getByTestId("fork-from-here").click();
    const dialog = page.getByTestId("fork-dialog");
    await expect(dialog.getByTestId("replay-unavailable")).toContainText("otel-bot");
    await expect(dialog.getByTestId("run-counterfactual")).toHaveText("Create branch");
    await dialog.getByTestId("fork-name").fill("inspect-only");
    await dialog.getByTestId("add-context-override").click();
    await dialog.getByTestId("override-field").fill("region");
    await dialog.getByTestId("override-value").fill("eu");
    await dialog.getByTestId("run-counterfactual").click();

    // The branch is created and selected; no comparison page is opened.
    await expect(page).toHaveURL(/branch=/);
    await expect(page).not.toHaveURL(/compare/);
    await expect(page.getByTestId("branch-select")).toContainText("inspect-only");
    const forkNode = page.locator('[data-testid="event-node"][data-event-type="fork.created"]');
    await expect(forkNode).toBeVisible();
    await forkNode.click();
    await expect(page.getByTestId("event-name")).toHaveText("inspect-only");
    const forks = await (
      await request.get(`${apiUrl}/api/v1/traces/trc_otel_${traceId}/forks`)
    ).json();
    expect(forks.items).toHaveLength(1);
    expect(forks.items[0].overrides).toHaveLength(1);
    expect(forks.items[0].overrides[0]).toMatchObject({
      kind: "context",
      op: "set",
      key: "region",
      value: "eu",
    });

    // The refund demo agent is replayable, so it keeps the normal wording.
    await openRefundTrace(page);
    await expect(page.getByTestId("replay-unavailable-badge")).toHaveCount(0);
  });

  test("saved comparisons are listed on the trace", async ({ page, request }) => {
    await openRefundTrace(page);
    await page.getByTestId("tab-comparisons").click();
    const rows = page.locator('[data-testid="comparison-row"]');
    await expect(rows.first()).toBeVisible();
    await expect(page.getByTestId("tab-comparisons")).toContainText(/\(\d+\)/);

    // The list narrows to the comparisons whose outcome changed or stayed, and so does the CSV.
    const csv = page.getByTestId("comparison-csv");
    await expect(csv).toHaveAttribute("href", /\/comparisons\?traceId=trc_[a-z_]+&format=csv$/);
    await page.getByTestId("comparison-outcome").selectOption("same");
    await expect(csv).toHaveAttribute("href", /outcome=same&format=csv$/);
    await expect(rows.and(page.locator('[data-outcome="changed"]'))).toHaveCount(0);
    await page.getByTestId("comparison-outcome").selectOption("changed");
    await expect(rows.first()).toHaveAttribute("data-outcome", "changed");
    await expect(rows.and(page.locator('[data-outcome="same"]'))).toHaveCount(0);
    const shown = await rows.evaluateAll((els) =>
      els.map((e) => e.getAttribute("data-comparison-id")),
    );
    const downloaded = await request.get((await csv.getAttribute("href")) ?? "");
    expect(downloaded.headers()["content-type"]).toContain("text/csv");
    const lines = (await downloaded.text()).trim().split(/\r?\n/);
    expect(lines[0]).toMatch(/^id,createdAt,traceId,/);
    expect(lines.slice(1).map((line) => line.split(",")[0])).toEqual(shown);
    await page.getByTestId("comparison-outcome").selectOption("");
    await expect(csv).not.toHaveAttribute("href", /outcome=/);
    await expect(rows.first().getByTestId("comparison-divergence")).toContainText("diverges");
    await rows.first().getByTestId("comparison-link").click();
    await expect(page.getByTestId("comparison-view")).toBeVisible();
    await expect(page).toHaveURL(/compare\?comparison=cmp_/);
  });

  test("a saved comparison can be deleted from the trace", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    // A comparison of its own, so that the seeded ones stay for the other tests.
    const trace = (await (
      await request.get(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}`)
    ).json()) as { branches: { id: string; name: string; parentBranchId: string | null }[] };
    const root = trace.branches.find((b) => b.parentBranchId === null);
    const fork = trace.branches.find((b) => b.parentBranchId !== null);
    if (!root || !fork) throw new Error("the refund trace has no fork to compare");
    const created = await request.post(`${apiUrl}/api/v1/comparisons`, {
      data: { baseBranchId: fork.id, targetBranchId: root.id },
    });
    expect(created.status()).toBe(201);
    const comparison = (await created.json()) as { id: string };

    await openRefundTrace(page);
    await page.getByTestId("tab-comparisons").click();
    const rows = page.locator('[data-testid="comparison-row"]');
    const row = page.locator(
      `[data-testid="comparison-row"][data-comparison-id="${comparison.id}"]`,
    );
    await expect(row).toBeVisible();
    const before = await rows.count();
    await expect(page.getByTestId("tab-comparisons")).toContainText(`(${before})`);

    // Cancelling keeps it.
    const dialog = page.getByTestId("delete-comparison-dialog");
    await row.getByTestId("comparison-delete").click();
    await expect(dialog).toContainText(`Delete the comparison of ${fork.name} with ${root.name}`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(row).toBeVisible();

    await row.getByTestId("comparison-delete").click();
    await dialog.getByTestId("confirm-delete-comparison").click();
    await expect(dialog).toBeHidden();
    await expect(row).toHaveCount(0);
    await expect(rows).toHaveCount(before - 1);
    await expect(page.getByTestId("tab-comparisons")).toContainText(`(${before - 1})`);
    expect((await request.get(`${apiUrl}/api/v1/comparisons/${comparison.id}`)).status()).toBe(404);
    // The two branches are still there.
    for (const branch of [root, fork]) {
      expect((await request.get(`${apiUrl}/api/v1/branches/${branch.id}`)).status()).toBe(200);
    }

    // The Activity tab says what was deleted, and by whom.
    await page.getByTestId("tab-activity").click();
    const activity = page.locator('[data-testid="activity-row"]').first();
    await expect(activity).toContainText(
      `deleted the comparison of ${fork.name} with ${root.name}`,
    );
    await expect(activity).toContainText("web");
  });

  test("a comparison made before its branch was replayed again reads as outdated", async ({
    page,
    request,
  }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const trace = (await (
      await request.get(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}`)
    ).json()) as { branches: { id: string; parentBranchId: string | null }[] };
    const root = trace.branches.find((b) => b.parentBranchId === null);
    if (!root) throw new Error("the refund trace has no root branch");
    const listed = await request.get(
      `${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/events?eventType=tool.request&limit=200`,
    );
    const requests = ((await listed.json()) as { items: { id: string; name: string }[] }).items;
    // A fork of its own, replayed and compared, so that the seeded ones are left alone.
    const name = `fork-outdated-${Date.now()}`;
    const forked = await request.post(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/forks`, {
      data: {
        forkEventId: requests.find((e) => e.name === "refund_order")?.id ?? "",
        name,
        overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 100 }],
      },
    });
    expect(forked.status(), await forked.text()).toBe(201);
    const branch = ((await forked.json()) as { branch: { id: string } }).branch;
    const replay = () => request.post(`${apiUrl}/api/v1/branches/${branch.id}/replay`);
    try {
      expect((await replay()).status()).toBe(201);
      const made = await request.post(`${apiUrl}/api/v1/comparisons`, {
        data: { baseBranchId: root.id, targetBranchId: branch.id },
      });
      expect(made.status()).toBe(201);
      const comparison = (await made.json()) as { id: string; stale: boolean };
      expect(comparison.stale).toBe(false);

      await page.goto(`/traces/${REFUND_TRACE_ID}`);
      await page.getByTestId("tab-comparisons").click();
      const row = page.locator(
        `[data-testid="comparison-row"][data-comparison-id="${comparison.id}"]`,
      );
      await expect(row).toHaveAttribute("data-stale", "false");
      await expect(row.getByTestId("comparison-stale")).toHaveCount(0);

      // Replaying the fork again replaces the events the comparison was made from.
      expect((await replay()).status()).toBe(201);
      await page.reload();
      await page.getByTestId("tab-comparisons").click();
      await expect(row).toHaveAttribute("data-stale", "true");
      await expect(row.getByTestId("comparison-stale")).toHaveText("outdated");

      // The list narrows to the outdated comparisons, or to the others, and so does the CSV.
      const rows = page.locator('[data-testid="comparison-row"]');
      const filter = page.getByTestId("comparison-stale-filter");
      const csv = page.getByTestId("comparison-csv");
      await filter.selectOption("true");
      await expect(csv).toHaveAttribute("href", /stale=true&format=csv$/);
      await expect(rows.and(page.locator('[data-stale="false"]'))).toHaveCount(0);
      await expect(row).toBeVisible();
      const downloaded = await request.get((await csv.getAttribute("href")) ?? "");
      const lines = (await downloaded.text()).trim().split(/\r?\n/);
      expect(lines.slice(1).map((line) => line.split(",")[0])).toContain(comparison.id);
      expect(lines.slice(1).every((line) => line.endsWith(",true"))).toBe(true);
      await filter.selectOption("false");
      await expect(csv).toHaveAttribute("href", /stale=false&format=csv$/);
      // Once the narrowed list is there, or the line that says nothing is left.
      await expect(
        page.getByTestId("comparison-list").or(page.getByTestId("comparison-none")),
      ).toBeVisible();
      await expect(row).toHaveCount(0);
      await expect(rows.and(page.locator('[data-stale="true"]'))).toHaveCount(0);
      // Together with the outcome filter, and the line for when nothing is left says both.
      await page.getByTestId("comparison-outcome").selectOption("changed");
      await expect(csv).toHaveAttribute("href", /outcome=changed&stale=false&format=csv$/);
      await expect(rows.and(page.locator('[data-outcome="same"]'))).toHaveCount(0);
      await page.getByTestId("comparison-outcome").selectOption("");
      await filter.selectOption("");
      await expect(csv).not.toHaveAttribute("href", /stale=/);
      await expect(row).toBeVisible();

      // Opened, it says why and offers a comparison of the events as they are now.
      await row.getByTestId("comparison-link").click();
      await expect(page.getByTestId("comparison-view")).toBeVisible();
      const notice = page.getByTestId("comparison-stale-notice");
      await expect(notice).toContainText("replayed after this comparison was made");
      await notice.getByRole("link", { name: "Compare again" }).click();
      // The new comparison, under its own id.
      await expect(page).toHaveURL((url) => {
        const id = url.searchParams.get("comparison");
        return id !== null && id !== comparison.id;
      });
      await expect(page.getByTestId("target-branch-name")).toHaveText(name);
      await expect(page.getByTestId("comparison-stale-notice")).toHaveCount(0);
    } finally {
      // Takes the comparisons made here with it.
      await request.delete(`${apiUrl}/api/v1/branches/${branch.id}`);
    }
  });

  test("a comparison opened by its two branches is saved once", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const trace = (await (
      await request.get(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}`)
    ).json()) as { branches: { id: string; parentBranchId: string | null }[] };
    const root = trace.branches.find((b) => b.parentBranchId === null);
    if (!root) throw new Error("the refund trace has no root branch");
    const listed = await request.get(
      `${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/events?eventType=tool.request&limit=200`,
    );
    const requests = ((await listed.json()) as { items: { id: string; name: string }[] }).items;
    const name = `fork-once-${Date.now()}`;
    const forked = await request.post(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/forks`, {
      data: {
        forkEventId: requests.find((e) => e.name === "refund_order")?.id ?? "",
        name,
        overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 100 }],
      },
    });
    expect(forked.status(), await forked.text()).toBe(201);
    const branch = ((await forked.json()) as { branch: { id: string } }).branch;
    const saved = async () => {
      const response = await request.get(`${apiUrl}/api/v1/comparisons?branchId=${branch.id}`);
      return ((await response.json()) as { items: { id: string }[] }).items.map((c) => c.id);
    };
    try {
      expect((await request.post(`${apiUrl}/api/v1/branches/${branch.id}/replay`)).status()).toBe(
        201,
      );
      expect(await saved()).toEqual([]);

      // The address the Compare links of the header, the Branches tab and the explorer open.
      await page.goto(`/traces/${REFUND_TRACE_ID}/compare?base=${root.id}&target=${branch.id}`);
      await expect(page.getByTestId("comparison-view")).toBeVisible();
      await expect(page.getByTestId("target-branch-name")).toHaveText(name);
      // It was saved, and the address names what was saved.
      await expect(page).toHaveURL(/compare\?comparison=cmp_[^&]+$/);
      const made = await saved();
      expect(made).toHaveLength(1);
      expect(new URL(page.url()).searchParams.get("comparison")).toBe(made[0]);

      // So a reload shows that comparison again and does not save another.
      await page.reload();
      await expect(page.getByTestId("comparison-view")).toBeVisible();
      await expect(page.getByTestId("target-branch-name")).toHaveText(name);
      expect(await saved()).toEqual(made);
    } finally {
      // Takes the comparison made here with it.
      await request.delete(`${apiUrl}/api/v1/branches/${branch.id}`);
    }
  });

  test("the branches tab says how each fork's last replay went", async ({ page }) => {
    await openRefundTrace(page);
    await page.getByTestId("tab-branches").click();
    const rows = page.locator('[data-testid="branch-row"]');
    const replayed = rows.filter({ has: page.locator('[data-replay-status="completed"]') });
    await expect(replayed.first()).toBeVisible();
    await expect(replayed.first().getByTestId("branch-replay")).toHaveText(
      /^replayed \d+[smhd] ago · \d+ events$/,
    );
    // The recorded execution is not a replay, so its row says nothing about one.
    await expect(rows.filter({ hasNot: page.getByTestId("branch-replay") })).toHaveCount(1);

    // A replay that failed says why, here as the API reports one a restart interrupted.
    const branchId = (await replayed.first().getAttribute("data-branch-id")) ?? "";
    expect(branchId).toMatch(/^br_/);
    await page.route(`**/api/v1/traces/${REFUND_TRACE_ID}/replays`, (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          items: [
            {
              id: "rpl_e2e_interrupted",
              traceId: REFUND_TRACE_ID,
              branchId,
              forkId: null,
              mode: "deterministic",
              status: "failed",
              startedAt: new Date(Date.now() - 180_000).toISOString(),
              completedAt: new Date(Date.now() - 120_000).toISOString(),
              eventCount: 0,
              error: "interrupted by an API restart",
              metadata: {},
            },
          ],
        },
      }),
    );
    await page.reload();
    await page.getByTestId("tab-branches").click();
    const failed = page
      .locator(`[data-testid="branch-row"][data-branch-id="${branchId}"]`)
      .getByTestId("branch-replay");
    await expect(failed).toHaveAttribute("data-replay-status", "failed");
    await expect(failed).toHaveText(/^replay failed \d+m ago: interrupted by an API restart$/);
  });

  test("a fork can be replayed again from the branches tab", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const listed = await request.get(
      `${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/events?eventType=tool.request&limit=200`,
    );
    const requests = ((await listed.json()) as { items: { id: string; name: string }[] }).items;
    const eventId = (tool: string) => requests.find((e) => e.name === tool)?.id ?? "";
    const fork = async (name: string, forkEventId: string, parentBranchId?: string) => {
      const forked = await request.post(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/forks`, {
        data: {
          forkEventId,
          name,
          ...(parentBranchId ? { parentBranchId } : {}),
          overrides: [{ kind: "context", op: "set", key: "refundLimit", value: 100 }],
        },
      });
      expect(forked.status(), await forked.text()).toBe(201);
      return ((await forked.json()) as { branch: { id: string } }).branch;
    };
    // A fork that exists but was never replayed, as when its replay could not be started.
    const name = `fork-replay-again-${Date.now()}`;
    const branch = await fork(name, eventId("refund_order"));
    const replaysOfBranch = async () =>
      (
        (await (
          await request.get(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/replays`)
        ).json()) as { items: { branchId: string }[] }
      ).items.filter((r) => r.branchId === branch.id).length;
    try {
      await page.goto(`/traces/${REFUND_TRACE_ID}`);
      await page.getByTestId("tab-branches").click();
      const row = page.locator(`[data-testid="branch-row"][data-branch-id="${branch.id}"]`);
      const line = row.getByTestId("branch-replay");
      const button = row.getByRole("button", { name: `Replay ${name}` });
      await expect(line).toHaveText("not replayed");
      // The recorded execution has nothing to replay.
      await expect(page.getByRole("button", { name: "Replay main" })).toHaveCount(0);

      await button.click();
      await expect(line).toHaveAttribute("data-replay-status", "completed");
      await expect(line).toHaveText(/^replayed \d+s ago · \d+ events$/);
      expect(await replaysOfBranch()).toBe(1);

      // A replay the API refuses, here because another one is running, is reported on the row.
      const replayUrl = `**/api/v1/branches/${branch.id}/replay`;
      await page.route(replayUrl, (route) =>
        route.fulfill({
          status: 409,
          headers: { "access-control-allow-origin": "*" },
          json: {
            error: { code: "conflict", message: `branch ${branch.id} is already being replayed` },
          },
        }),
      );
      await button.click();
      await expect(row.getByTestId("branch-replay-error")).toHaveText(
        `Could not replay: branch ${branch.id} is already being replayed`,
      );
      await page.unroute(replayUrl);
      await button.click();
      await expect(row.getByTestId("branch-replay-error")).toHaveCount(0);
      await expect.poll(replaysOfBranch).toBe(2);

      // A fork that starts from an event this branch inherited does not stand in the way.
      await fork(`${name}-early`, eventId("read_customer"), branch.id);
      await page.reload();
      await page.getByTestId("tab-branches").click();
      await expect(row.getByTestId("branch-replay")).toBeVisible();
      await expect(button).toBeEnabled();

      // One that starts from an event the replay produced does: a new replay would delete that
      // event. The button is off and names the fork, and the API refuses by the same rule.
      const own = await request.get(
        `${apiUrl}/api/v1/branches/${branch.id}/events?eventType=tool.request&name=send_email`,
      );
      const produced = ((await own.json()) as { items: { id: string; branchId: string }[] }).items;
      const replayedEvent = produced.find((e) => e.branchId === branch.id)?.id ?? "";
      await fork(`${name}-late`, replayedEvent, branch.id);
      await page.reload();
      await page.getByTestId("tab-branches").click();
      await expect(button).toBeDisabled();
      await expect(button).toHaveAttribute(
        "title",
        new RegExp(`^Forked from this branch's replayed events: ${name}-late\\.`),
      );
      const refused = await request.post(`${apiUrl}/api/v1/branches/${branch.id}/replay`);
      expect(refused.status()).toBe(409);
    } finally {
      await request.delete(`${apiUrl}/api/v1/branches/${branch.id}`);
    }
  });

  test("a fork whose replay cannot be run is kept and reported", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const name = `fork-stranded-${Date.now()}`;
    await openRefundTrace(page);
    await page.getByTestId("tab-branches").click();
    const nodes = page.getByTestId("branch-graph").locator('[data-testid="branch-node"]');
    await expect(nodes.first()).toBeVisible();
    const initial = await nodes.count();
    try {
      await page.getByTestId("tab-events").click();
      await page
        .locator(
          '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="send_email"]',
        )
        .click();
      await page.getByTestId("fork-from-here").click();
      const dialog = page.getByTestId("fork-dialog");
      await dialog.getByTestId("fork-name").fill(name);
      await dialog.getByTestId("add-tool-result-override").click();
      await dialog.getByTestId("override-value").fill('{"status":"queued"}');
      // The API cannot run the replay, as when the agent's adapters fail to start.
      const replayUrl = "**/api/v1/branches/*/replay";
      await page.route(replayUrl, (route) =>
        route.fulfill({
          status: 500,
          headers: { "access-control-allow-origin": "*" },
          json: { error: { code: "internal_error", message: "internal server error" } },
        }),
      );
      await dialog.getByTestId("run-counterfactual").click();

      // The dialog hands the new branch over instead of staying open on the error.
      const problem = page.getByTestId("fork-problem");
      await expect(problem).toContainText(
        `Branch ${name} was created, but its replay could not be run: internal server error.`,
      );
      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(/branch=br_/);
      await page.unroute(replayUrl);

      // It is listed once, not replayed, and can be replayed from there.
      await page.getByTestId("tab-branches").click();
      await expect(nodes).toHaveCount(initial + 1);
      const row = page.locator('[data-testid="branch-row"]').filter({ hasText: name });
      await expect(row.getByTestId("branch-replay")).toHaveText("not replayed");
      await row.getByRole("button", { name: `Replay ${name}` }).click();
      await expect(row.getByTestId("branch-replay")).toHaveAttribute(
        "data-replay-status",
        "completed",
      );
      await problem.getByRole("button", { name: "Dismiss" }).click();
      await expect(problem).toHaveCount(0);
    } finally {
      const listed = await request.get(`${apiUrl}/api/v1/traces/${REFUND_TRACE_ID}/branches`);
      const left = ((await listed.json()) as { items: { id: string; name: string }[] }).items;
      for (const branch of left.filter((b) => b.name === name))
        await request.delete(`${apiUrl}/api/v1/branches/${branch.id}`);
    }
  });

  test("two traces can be compared from the explorer", async ({ page }) => {
    await page.goto("/");
    const rows = page.locator('[data-testid="trace-row"]');
    await expect(rows.first()).toBeVisible();
    await expect(page.getByTestId("compare-bar")).toHaveCount(0);
    await rows.nth(0).getByTestId("trace-select").check();
    await expect(page.getByTestId("compare-selected")).toBeDisabled();
    await rows.nth(1).getByTestId("trace-select").check();
    await expect(page.getByTestId("picked-count")).toContainText("2 selected");
    await expect(page.getByTestId("compare-selected")).toBeEnabled();
    const baseId = await rows.nth(0).getAttribute("data-trace-id");
    const targetId = await rows.nth(1).getAttribute("data-trace-id");
    await page.getByTestId("compare-selected").click();
    await expect(page.getByTestId("comparison-view")).toBeVisible({ timeout: 30_000 });
    await expect(page).toHaveURL(new RegExp(`/traces/${baseId}/compare`));
    await expect(page.getByTestId("cross-trace-badge")).toContainText(targetId ?? "");
    await expect(page.getByTestId("target-branch-name")).toHaveAttribute(
      "href",
      new RegExp(`/traces/${targetId}\\?branch=`),
    );
    await expect(page.getByTestId("comparison-metrics")).toBeVisible();
  });

  test("a scenario matrix replays one step with several values", async ({ page }) => {
    await openRefundTrace(page);
    await page
      .locator(
        '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="refund_order"]',
      )
      .click();
    await page.getByTestId("open-matrix").click();
    const dialog = page.getByTestId("matrix-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("run-matrix")).toBeDisabled();
    // a tool event defaults to varying its result; switch to a context value
    await expect(dialog.getByTestId("matrix-axis")).toHaveValue("tool_result");
    await expect(dialog.getByTestId("matrix-key")).toHaveValue("refund_order");
    await dialog.getByTestId("matrix-axis").selectOption("context");
    await dialog.getByTestId("matrix-key").fill("refundLimit");
    await expect(dialog).toContainText("Current value: 500");
    await dialog.getByTestId("matrix-values").fill("100, 500");
    await expect(dialog.getByTestId("run-matrix")).toHaveText(/Run 2 variants/);
    await dialog.getByTestId("run-matrix").click();
    const rows = dialog.locator('[data-testid="matrix-row"]');
    await expect(rows).toHaveCount(2, { timeout: 60_000 });
    await expect(rows.nth(0)).toContainText("refundLimit=100");
    await expect(rows.nth(0)).toContainText("Approval");
    await expect(rows.nth(0)).toContainText("changed");
    await expect(rows.nth(1)).toContainText("identical");
    await rows.nth(0).getByRole("link", { name: "Compare" }).click();
    await expect(page.getByTestId("comparison-view")).toBeVisible();
    await expect(page.getByTestId("target-branch-name")).toHaveText("refundLimit=100");
  });

  test("a scenario matrix says why a variant's replay failed", async ({ page }) => {
    // The dialog has no field for a replay budget, so one is added to what it sends: every
    // replay of this matrix then stops after two events, as it would over a real budget.
    await page.route("**/forks/matrix", async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      await route.continue({ postData: JSON.stringify({ ...body, budget: { maxEvents: 2 } }) });
    });
    await openRefundTrace(page);
    await page
      .locator(
        '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="refund_order"]',
      )
      .click();
    await page.getByTestId("open-matrix").click();
    const dialog = page.getByTestId("matrix-dialog");
    await dialog.getByTestId("matrix-axis").selectOption("context");
    await dialog.getByTestId("matrix-key").fill("refundLimit");
    await dialog.getByTestId("matrix-values").fill("75");
    await dialog.getByTestId("run-matrix").click();
    const row = dialog.locator('[data-testid="matrix-row"]');
    await expect(row).toHaveCount(1, { timeout: 60_000 });
    await expect(row).toHaveAttribute("data-replay-status", "failed");
    await expect(row).toContainText("refundLimit=75");
    await expect(row).toContainText("replay failed");
    await expect(row.getByTestId("matrix-replay-error")).toContainText(
      "replay budget exceeded: maxEvents 2",
    );
    // A fork without an outcome is not one whose outcome changed.
    await expect(row).not.toContainText("changed");
    await expect(row).not.toContainText("identical");
    // What it did until then can still be compared.
    await row.getByRole("link", { name: "Compare" }).click();
    await expect(page.getByTestId("comparison-view")).toBeVisible();
    await expect(page.getByTestId("target-branch-name")).toHaveText("refundLimit=75");
  });

  test("every tab of the trace page can be reached in a narrow window", async ({ page }) => {
    // The left panel is at its narrowest from here down; its tabs used to be cut off there.
    for (const width of [1280, 1024]) {
      await page.setViewportSize({ width, height: 720 });
      await page.goto(`/traces/${REFUND_TRACE_ID}`);
      await expect(page.getByTestId("trace-detail")).toBeVisible();
      await expect(page.getByTestId("tab-comparisons")).toContainText(/\(\d+\)/);
      for (const tab of ["tab-events", "tab-branches", "tab-comparisons", "tab-activity"]) {
        // Shown in full, without scrolling anything: not clipped by the panel's header.
        await expect(page.getByTestId(tab), `${tab} at ${width}px`).toBeInViewport({ ratio: 1 });
      }
      await page.getByTestId("tab-activity").click();
      await expect(page.getByTestId("tab-activity")).toHaveAttribute("aria-pressed", "true");
    }
  });

  test("the activity tab lists who changed the trace", async ({ page }) => {
    await openRefundTrace(page);
    const editor = page.getByTestId("tag-editor");
    await editor.getByTestId("tag-input").fill("activity-check");
    await editor.getByTestId("tag-input").press("Enter");
    await expect(
      editor.locator('[data-testid="trace-tag"][data-tag="activity-check"]'),
    ).toBeVisible();
    await page.getByRole("button", { name: "Remove tag activity-check" }).click();
    await expect(
      editor.locator('[data-testid="trace-tag"][data-tag="activity-check"]'),
    ).toHaveCount(0);

    await page.getByTestId("tab-activity").click();
    const rows = page.locator('[data-testid="activity-row"]');
    await expect(rows.first()).toContainText("updated the trace");
    await expect(rows.first()).toContainText("web");
    await expect(rows.first()).toContainText("trace.updated");
  });

  test("a scenario matrix can vary a policy configuration", async ({ page }) => {
    await openRefundTrace(page);
    await page
      .locator(
        '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="refund_order"]',
      )
      .click();
    await page.getByTestId("open-matrix").click();
    const dialog = page.getByTestId("matrix-dialog");
    await dialog.getByTestId("matrix-axis").selectOption("policy");
    await dialog.getByTestId("matrix-key").fill("refund.autonomous_limit");
    await dialog.getByTestId("matrix-values").fill("100");
    await expect(dialog.getByTestId("matrix-problem")).toHaveText(
      "policy configurations must be JSON objects",
    );
    await expect(dialog.getByTestId("run-matrix")).toBeDisabled();
    await dialog.getByTestId("matrix-values").fill('{"limit": 100}\n{"limit": 1000}');
    await expect(dialog.getByTestId("matrix-problem")).toHaveCount(0);
    await expect(dialog.getByTestId("run-matrix")).toHaveText(/Run 2 variants/);
    await dialog.getByTestId("run-matrix").click();
    const rows = dialog.locator('[data-testid="matrix-row"]');
    await expect(rows).toHaveCount(2, { timeout: 60_000 });
    await expect(rows.nth(0)).toContainText('refund.autonomous_limit={"limit":100}');
    await expect(rows.nth(0)).toContainText("Approval");
    await expect(rows.nth(0)).toContainText("changed");
    await expect(rows.nth(1)).toContainText("same");
  });

  test("keyboard shortcuts are listed and the note box can be focused", async ({ page }) => {
    await openRefundTrace(page);
    await page.keyboard.press("?");
    const dialog = page.getByTestId("shortcuts-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Fork from the selected event");
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await page.getByTestId("show-shortcuts").click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();

    await page
      .locator(
        '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="refund_order"]',
      )
      .click();
    await page.keyboard.press("n");
    await expect(page.getByTestId("note-input")).toBeFocused();
    // Shortcuts stay inert while typing.
    await page.keyboard.type("j k ?");
    await expect(page.getByTestId("note-input")).toHaveValue("j k ?");
    await expect(page.getByTestId("shortcuts-dialog")).not.toBeVisible();
    await expect(page.getByTestId("event-name")).toHaveText("refund_order");
  });

  test("notes can be attached to an event", async ({ page }) => {
    await openRefundTrace(page);
    const node = page.locator(
      '[data-testid="event-node"][data-event-type="tool.request"][data-event-name="refund_order"]',
    );
    await node.click();
    await expect(page.getByTestId("event-name")).toHaveText("refund_order");
    await expect(page.getByTestId("note-submit")).toBeDisabled();
    await page.getByTestId("note-input").fill("Limit came from a stale policy document.");
    await page.getByTestId("note-submit").click();
    const notes = page.locator('[data-testid="event-note"]');
    await expect(notes.first()).toContainText("stale policy document");
    await expect(page.getByTestId("note-input")).toHaveValue("");
    const before = await notes.count();

    await page.getByTestId("note-input").fill("Second note via keyboard");
    await page.getByTestId("note-input").press("Control+Enter");
    await expect(notes).toHaveCount(before + 1);

    await page.reload();
    await node.click();
    await expect(page.locator('[data-testid="event-note"]')).toHaveCount(before + 1);

    // Notes carry their author (the web app's actor) and can be deleted again.
    const last = page.locator('[data-testid="event-note"]').last();
    await expect(last.getByTestId("note-author")).toHaveText("web");
    await last.getByTestId("delete-note").click();
    await expect(page.locator('[data-testid="event-note"]')).toHaveCount(before);
    await page.reload();
    await node.click();
    await expect(page.locator('[data-testid="event-note"]')).toHaveCount(before);
  });

  test("the agents page summarises traces per agent", async ({ page, request }) => {
    await page.goto("/");
    await page.getByTestId("nav-agents").click();
    await expect(page).toHaveURL(/\/agents/);
    const rows = page.locator('[data-testid="agent-row"]');
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThanOrEqual(3);
    const refund = page.locator('[data-testid="agent-row"][data-agent-slug="refund-agent"]');
    await expect(refund).toBeVisible();
    await expect(refund.getByTestId("agent-policy-violations")).not.toHaveText("0");
    // The download answers the rows on screen as a spreadsheet.
    const csv = page.getByTestId("agent-csv");
    await expect(csv).toHaveAttribute("href", /\/api\/v1\/stats\/agents\?format=csv$/);
    const sheet = await request.get((await csv.getAttribute("href")) ?? "");
    expect(sheet.status()).toBe(200);
    expect(sheet.headers()["content-type"]).toContain("text/csv");
    const lines = (await sheet.text()).trim().split("\r\n");
    expect(lines[0]).toMatch(/^agentSlug,/);
    expect(lines.length - 1).toBe(await rows.count());
    expect(lines.some((line) => line.startsWith("refund-agent,"))).toBe(true);
    await page.getByTestId("agent-range").selectOption("24h");
    await expect(page).toHaveURL(/range=24h/);
    await expect(page.getByTestId("agent-stats")).toContainText("No traces in this range");
    // A narrower range goes into the link as the instant the rows start at.
    await expect(csv).toHaveAttribute("href", /[?&]from=\d{4}-\d{2}-\d{2}T/);
    await page.getByTestId("agent-range").selectOption("all");
    await expect(refund).toBeVisible();
    await refund.getByTestId("agent-link").click();
    await expect(page).toHaveURL(/agent=refund-agent/);
    await expect(page.locator('[data-testid="trace-row"]').first()).toBeVisible();
    for (const text of await page.locator('[data-testid="trace-row"]').allInnerTexts()) {
      expect(text).toContain("Refund Agent");
    }
  });

  test("the overview page summarises a period with tiles, charts and lists", async ({
    page,
    request,
  }) => {
    await page.goto("/overview?days=7&to=2026-09-03T00:00:00.000Z");
    const tile = (metric: string) =>
      page.locator(`[data-testid="stat-tile"][data-metric="${metric}"]`);
    await expect(page.locator('[data-testid="stat-tile"]')).toHaveCount(6);
    // The seeded demo has seven traces in this window; earlier tests may import more.
    const total = Number(await tile("traces").getByTestId("tile-value").innerText());
    expect(total).toBeGreaterThanOrEqual(7);
    await expect(tile("failureRate")).toContainText("%");
    await expect(tile("totalEstimatedCost")).toContainText("$");
    // The period before has no traces, so no delta can be shown.
    await expect(tile("traces")).toContainText("no previous period");
    await expect(page.getByTestId("overview-traces-chart")).toBeVisible();
    await expect(page.getByTestId("overview-failed-max-label")).toHaveText(/^\d+$/);
    await expect(page.getByTestId("top-agents").locator("tbody tr").first()).toContainText(/Agent/);
    const modelRow = page.getByTestId("overview-models").locator("tbody tr").first();
    await expect(modelRow).toContainText("sim-support");
    await expect(modelRow).toContainText("$");
    const toolRow = page.getByTestId("overview-tools").locator("tbody tr").first();
    await expect(toolRow.locator("td").first()).toContainText(/^[a-z_.]+/);
    await expect(toolRow.locator("td").nth(3)).toContainText(/\d/);
    // Both usage tables download as spreadsheets with the rows on screen.
    for (const [section, column] of [
      ["overview-models", "provider"],
      ["overview-tools", "tool"],
    ] as const) {
      const href = await page.getByTestId(`${section}-csv`).getAttribute("href");
      expect(href).toMatch(/[?&]from=2026-08-27T/);
      const sheet = await request.get(href ?? "");
      expect(sheet.status()).toBe(200);
      expect(sheet.headers()["content-type"]).toContain("text/csv");
      const lines = (await sheet.text()).trim().split("\r\n");
      expect(lines[0]?.split(",")[0]).toBe(column);
      expect(lines.length - 1).toBe(await page.getByTestId(section).locator("tbody tr").count());
    }
    const failures = page.getByTestId("recent-failures");
    await expect(failures).toContainText("refund-request: defective headphones");
    await failures.getByRole("link", { name: "refund-request: defective headphones" }).click();
    await expect(page.getByTestId("trace-header")).toBeVisible();
    await page.goto("/overview?days=7&to=2026-09-03T00:00:00.000Z&project=support-agent");
    await expect(page.getByTestId("overview-project")).toHaveValue("support-agent");
    await expect(page.getByTestId("overview-tools-csv")).toHaveAttribute(
      "href",
      /project=support-agent/,
    );
    await expect(tile("traces").getByTestId("tile-value")).not.toHaveText(String(total));
    await page.getByTestId("nav-overview").click();
    await expect(page.getByTestId("overview")).toBeVisible();
  });

  test("the audit log page lists and filters recorded changes", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const name = `audit-view-${Date.now()}`;
    const saved = await request.post(`${apiUrl}/api/v1/views`, {
      headers: { "x-shadow-actor": "auditor" },
      data: { name, query: "status=failed" },
    });
    expect(saved.status()).toBe(201);
    const { id } = (await saved.json()) as { id: string };
    try {
      await page.goto("/audit");
      const rows = page.locator('[data-testid="audit-row"]');
      await expect(rows.first()).toBeVisible();
      await expect(rows.first()).toContainText(`saved a shared view: ${name}`);
      await expect(rows.first()).toContainText("auditor");
      await rows.first().getByTestId("audit-details").click();
      await expect(page.getByText("status=failed").first()).toBeVisible();

      // History narrows the log to one target: the view saved above and nothing else.
      await rows.first().getByTestId("audit-target").click();
      await expect(page).toHaveURL(new RegExp(`targetType=view&targetId=${id}`));
      await expect(page.getByTestId("audit-target-filter")).toContainText(`shared view ${id}`);
      await expect(rows).toHaveCount(1);
      await expect(rows.first().getByTestId("audit-target")).toHaveCount(0);
      await expect(page.getByTestId("audit-csv")).toHaveAttribute(
        "href",
        new RegExp(`targetType=view&targetId=${id}`),
      );
      await page.getByTestId("audit-target-clear").click();
      await expect(page).not.toHaveURL(/targetId=/);
      await expect(page.getByTestId("audit-target-filter")).toHaveCount(0);
      await expect(rows.first().getByTestId("audit-target")).toBeVisible();

      // The summary counts what the filters match; a name in it narrows the log.
      await page.getByTestId("audit-summary-toggle").click();
      const summary = page.getByTestId("audit-summary");
      await expect(summary.getByTestId("audit-summary-total")).toHaveText(/^\d+ entr(y|ies) from /);
      const counted = summary.locator('[data-testid="audit-summary-action"]');
      await expect(counted.and(page.locator('[data-name="view.saved"]'))).toHaveCount(1);
      await summary
        .locator('[data-testid="audit-summary-actor"][data-name="auditor"]')
        .getByRole("button")
        .click();
      await expect(page).toHaveURL(/actor=auditor/);
      await expect(page.getByTestId("audit-actor")).toHaveValue("auditor");
      // The auditor of this test only ever saved views.
      await expect(counted).toHaveCount(1);
      await expect(counted.first()).toHaveAttribute("data-name", "view.saved");
      await expect(summary.getByTestId("audit-summary-total")).toHaveText(/^\d+ entr(y|ies) from /);
      await expect(rows.first()).toContainText("auditor");
      await page.getByTestId("audit-actor").fill("");
      await page.getByTestId("audit-actor").press("Enter");
      await expect(page).not.toHaveURL(/actor=/);
      await page.getByTestId("audit-summary-toggle").click();
      await expect(summary).toHaveCount(0);

      await page.getByTestId("audit-action").selectOption("view.saved");
      await expect(page).toHaveURL(/action=view\.saved/);
      for (const action of await rows.evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-action")),
      )) {
        expect(action).toBe("view.saved");
      }
      // A group covers every action of a kind, in the list and in the download.
      await page.getByTestId("audit-action").selectOption("view.*");
      await expect(page).toHaveURL(/action=view\.\*/);
      await expect(page.getByTestId("audit-csv")).toHaveAttribute("href", /action=view\.\*/);
      await expect(rows.first()).toContainText(name);
      for (const action of await rows.evaluateAll((els) =>
        els.map((e) => e.getAttribute("data-action")),
      )) {
        expect(action).toMatch(/^view\./);
      }
      // A day range keeps today's entries, and drops them when it ends yesterday.
      const { today, yesterday } = await page.evaluate(() => {
        const day = (offset: number) => {
          const d = new Date(Date.now() + offset * 86_400_000);
          const two = (n: number) => String(n).padStart(2, "0");
          return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
        };
        return { today: day(0), yesterday: day(-1) };
      });
      await page.getByTestId("audit-from").fill(today);
      await page.getByTestId("audit-filter").click();
      await expect(page).toHaveURL(new RegExp(`from=${today}`));
      await expect(rows.first()).toContainText(name);
      // The download keeps the range, as the instants the days span.
      await expect(page.getByTestId("audit-csv")).toHaveAttribute(
        "href",
        /from=\d{4}-\d{2}-\d{2}T/,
      );
      await page.getByTestId("audit-to").fill(yesterday);
      await page.getByTestId("audit-filter").click();
      await expect(page.getByTestId("audit-range-error")).toHaveText("From must not be after To.");
      await expect(page).not.toHaveURL(/[?&]to=/);
      await page.getByTestId("audit-from").fill("");
      await page.getByTestId("audit-filter").click();
      await expect(page).toHaveURL(new RegExp(`to=${yesterday}`));
      await expect(page.getByText("Nothing recorded")).toBeVisible();
      await page.getByTestId("audit-to").fill("");
      await page.getByTestId("audit-filter").click();
      await expect(page).not.toHaveURL(/[?&]to=/);
      await expect(rows.first()).toContainText(name);
      await page.getByTestId("audit-actor").fill("nobody-here");
      await page.getByTestId("audit-actor").press("Enter");
      await expect(page.getByText("Nothing recorded")).toBeVisible();
    } finally {
      await request.delete(`${apiUrl}/api/v1/views/${id}`);
    }
    await page.getByTestId("nav-audit").click();
    await expect(page.getByTestId("audit-log")).toBeVisible();
  });

  test("API keys can be issued and revoked from settings", async ({ page, request }) => {
    const name = `e2e-key-${Date.now()}`;
    await page.goto("/settings");
    await expect(page.getByTestId("auth-state")).toContainText("SHADOW_API_TOKEN is not set");
    await page.getByTestId("key-name").fill(name);
    // Ingest and read keys can be pinned to a project; admin keys cannot.
    await page.getByTestId("key-scope").selectOption("admin");
    await expect(page.getByTestId("key-project")).toHaveCount(0);
    await page.getByTestId("key-scope").selectOption("read");
    await expect(page.getByTestId("key-project")).toBeVisible();
    await page.getByTestId("key-scope").selectOption("ingest");
    await page.getByTestId("key-project").fill("support-agent");
    await page.getByTestId("key-expires").fill("30");
    await page.getByTestId("create-key").click();
    const issued = page.getByTestId("issued-key");
    await expect(issued).toContainText(`Key ${name} created`);
    await expect(page.getByTestId("issued-secret")).toHaveText(/^shk_[A-Za-z0-9_-]{43}$/);
    const row = page.locator(`[data-testid="key-row"][data-key-name="${name}"]`);
    await expect(row).toContainText("ingest");
    await expect(row).toContainText("support-agent");
    await expect(row).toContainText("never");
    await expect(row.getByTestId("key-expiry")).not.toHaveText("never");
    await expect(row.getByTestId("key-expiring")).toHaveCount(0);
    // Rotation issues a new secret under the same name and retires the old key.
    const firstSecret = await page.getByTestId("issued-secret").textContent();
    await row.getByTestId("rotate-key").click();
    await expect(issued).toContainText(`Key ${name} rotated`);
    await expect(page.getByTestId("issued-secret")).not.toHaveText(firstSecret ?? "");
    const retired = page.locator(`[data-testid="key-row"][data-key-name^="${name}:rotated:"]`);
    await expect(retired).toContainText("revoked");
    await expect(row).not.toContainText("revoked");
    await row.getByTestId("revoke-key").click();
    await expect(row).toContainText("revoked");
    await page.reload();
    await expect(page.locator(`[data-testid="key-row"][data-key-name="${name}"]`)).toContainText(
      "revoked",
    );
    // The list narrows to one state: rotation and revocation leave keys behind that Active hides.
    const mine = page.locator(`[data-testid="key-row"][data-key-name^="${name}"]`);
    await expect(mine).toHaveCount(2);
    await page.getByTestId("key-state-filter").selectOption("active");
    await expect(mine).toHaveCount(0);
    await page.getByTestId("key-state-filter").selectOption("revoked");
    await expect(mine).toHaveCount(2);
    const shown = await page.locator('[data-testid="key-row"]').count();
    await expect(page.getByTestId("key-count")).toHaveText(shown === 1 ? "1 key" : `${shown} keys`);
    // Keys issued a moment ago have not been idle for a week.
    await page.getByTestId("key-idle-filter").selectOption("7");
    await expect(mine).toHaveCount(0);
    await page.getByTestId("key-state-filter").selectOption("");
    await page.getByTestId("key-idle-filter").selectOption("");
    await expect(mine).toHaveCount(2);
    // A key that expires within a week carries a warning badge.
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const soonName = `${name}-soon`;
    const soon = await request.post(`${apiUrl}/api/v1/keys`, {
      data: { name: soonName, scope: "read", expiresInDays: 3 },
    });
    expect(soon.status()).toBe(201);
    await page.reload();
    const soonRow = page.locator(`[data-testid="key-row"][data-key-name="${soonName}"]`);
    await expect(soonRow.getByTestId("key-expiring")).toHaveText("expires in 3d");
    // Expiring within a week keeps that key and hides the ones with more time, none or no use.
    const revoked = page.locator(`[data-testid="key-row"][data-key-name="${name}"]`);
    await expect(revoked).toHaveCount(1);
    await page.getByTestId("key-expiry-filter").selectOption("7");
    await expect(revoked).toHaveCount(0);
    await expect(soonRow).toBeVisible();
    await expect(page.locator('[data-testid="key-expiry"]', { hasText: "never" })).toHaveCount(0);
    await page.getByTestId("key-expiry-filter").selectOption("");
    await expect(revoked).toHaveCount(1);
    await request.delete(`${apiUrl}/api/v1/keys/${encodeURIComponent(soonName)}`);
    await page.getByTestId("nav-settings").click();
    await expect(page.getByTestId("settings")).toBeVisible();
    await expect(page.getByTestId("deployment-features")).toBeVisible();
    await expect(page.getByTestId("feature-auth")).toContainText("off");
    await expect(page.getByTestId("feature-webhook")).toHaveText("off");
    await expect(page.getByTestId("feature-otlp")).toContainText("/api/v1/otlp/v1/traces");
    // The price table lists the catalog and narrows by provider and model.
    await expect(page.getByTestId("pricing-version")).toContainText("catalog builtin");
    const prices = page.locator('[data-testid="pricing-row"]');
    await expect(prices.first()).toBeVisible();
    await page.getByTestId("pricing-search").fill("gpt-4o");
    await expect(prices).toHaveCount(2);
    await page.getByTestId("pricing-provider").selectOption("anthropic");
    await expect(page.getByText("No prices match")).toBeVisible();
    await page.getByTestId("pricing-search").fill("");
    await expect(prices.first()).toContainText("anthropic");
    await expect(
      page.locator('[data-testid="pricing-row"][data-model="claude-opus-5-5"]'),
    ).toContainText("$4.00");
  });

  test("firing alert rules are shown on the agents page", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const created = await request.post(`${apiUrl}/api/v1/traces`, {
      data: { project: "e2e", agent: "alert-bot", name: "alert e2e run" },
    });
    const { id } = (await created.json()) as { id: string };
    await request.post(`${apiUrl}/api/v1/traces/${id}/events`, {
      data: {
        events: [
          { eventType: "trace.started", name: "trace.started" },
          {
            eventType: "trace.failed",
            name: "trace.failed",
            severity: "error",
            output: { error: { message: "boom" } },
          },
        ],
      },
    });
    const name = `alert-bot failures ${Date.now()}`;
    const rule = await request.post(`${apiUrl}/api/v1/alerts/rules`, {
      data: { name, agent: "alert-bot", metric: "failure_rate", threshold: 0.5, windowMinutes: 60 },
    });
    expect(rule.status()).toBe(201);
    const { id: ruleId } = (await rule.json()) as { id: string };
    try {
      await request.post(`${apiUrl}/api/v1/alerts/evaluate`, { data: {} });
      await page.goto("/agents");
      const row = page.locator('[data-testid="alert-row"]', { hasText: name });
      await expect(row).toContainText("failure rate 100% (threshold 50%) over the last 1h");
      await expect(row).toContainText("for alert-bot");
      // The top bar counts firing rules on every page and links to the Agents page.
      const indicator = page.getByTestId("nav-alerts");
      await expect(indicator).toContainText("firing");
      await expect(indicator).toHaveAttribute("title", new RegExp(name));
      // The transition is kept in the Alert rules dialog's history.
      await page.getByTestId("manage-alerts").click();
      const transition = page
        .getByTestId("alert-history")
        .locator('[data-testid="alert-history-row"]', { hasText: name })
        .first();
      await expect(transition).toContainText("fired");
      await expect(transition).toContainText("failure rate 100% (threshold 50%)");
      await expect(transition).toContainText("alert-bot");
      await page.keyboard.press("Escape");
    } finally {
      await request.delete(`${apiUrl}/api/v1/alerts/rules/${ruleId}`);
      await request.delete(`${apiUrl}/api/v1/traces/${id}`);
    }
    await page.reload();
    await expect(page.locator('[data-testid="alert-row"]', { hasText: name })).toHaveCount(0);
    await expect(page.getByTestId("nav-alerts")).toHaveCount(0);
  });

  test("alert rules can be added, paused and deleted from the agents page", async ({ page }) => {
    const name = `e2e cost rule ${Date.now()}`;
    await page.goto("/agents");
    await page.getByTestId("manage-alerts").click();
    const dialog = page.getByTestId("alert-rules");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("rule-name").fill(name);
    await dialog.getByTestId("rule-metric").selectOption("total_cost");
    await dialog.getByTestId("rule-agent").fill("refund-agent");
    await dialog.getByTestId("rule-tag").fill("prod");
    await dialog.getByTestId("rule-tool").fill("refund_order");
    await dialog.getByTestId("rule-threshold").fill("12.5");
    await dialog.getByTestId("rule-window").selectOption("1440");
    await dialog.getByTestId("rule-min-traces").fill("3");
    await dialog.getByTestId("rule-keep-firing").selectOption("30");
    // Preview measures the rule as typed without creating it.
    await dialog.getByTestId("preview-rule").click();
    await expect(dialog.getByTestId("rule-preview")).toContainText("would stay ok");
    await expect(dialog.getByTestId("rule-preview")).toContainText("0 traces");
    await dialog.getByTestId("create-rule").click();
    const row = dialog.locator(`[data-testid="rule-row"][data-rule-name="${name}"]`);
    await expect(row).toContainText("estimated cost ≥ $12.50 over 1d, 3+ traces, held 30m");
    await expect(row).toContainText("refund-agent tagged prod calling refund_order");
    await expect(row.getByTestId("rule-state")).toHaveText("ok");
    await row.getByTestId("toggle-rule").click();
    await expect(row.getByTestId("rule-state")).toHaveText("paused");
    await row.getByTestId("toggle-rule").click();
    await expect(row.getByTestId("rule-state")).toHaveText("ok");
    await row.getByTestId("delete-rule").click();
    await expect(row).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("an agent's trend is charted with hover details and a table", async ({ page }) => {
    await page.goto("/agents");
    const refund = page.locator('[data-testid="agent-row"][data-agent-slug="refund-agent"]');
    await refund.getByTestId("show-trend").click();
    const trend = page.getByTestId("agent-trend");
    await expect(trend.getByTestId("trend-chart")).toBeVisible();
    const bars = trend.getByTestId("trend-bar");
    await expect(bars).toHaveCount(31);
    await expect(trend.getByTestId("trend-max-label")).toHaveText(/^\d+$/);
    const tools = trend.getByTestId("agent-tools");
    await expect(tools).toContainText("read_customer");
    await expect(tools.locator('[data-tool="refund_order"] td').nth(3)).not.toHaveText("0");
    await bars.last().hover();
    await expect(trend.getByTestId("trend-tooltip")).toContainText("Traces:");
    await trend.getByTestId("trend-metric").selectOption("totalEstimatedCost");
    await expect(trend.getByTestId("trend-max-label")).toHaveText(/^\$/);
    await trend.getByText("Show as a table").click();
    await expect(trend.getByTestId("trend-table").locator("tbody tr").first()).toBeVisible();
    await trend.getByTestId("trend-bucket").selectOption("hour");
    await expect(bars).toHaveCount(49);
  });

  test("a what-if runs across an agent's recorded traces", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    await page.goto("/agents");
    const refund = page.locator('[data-testid="agent-row"][data-agent-slug="refund-agent"]');
    await expect(refund).toBeVisible();
    await refund.getByTestId("what-if").click();
    const dialog = page.getByTestId("batch-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("run-batch")).toBeDisabled();
    await dialog.getByTestId("batch-tool").fill("refund_order");
    await dialog.getByTestId("batch-key").fill("refundLimit");
    await dialog.getByTestId("batch-value").fill("100");
    await dialog.getByTestId("batch-max-events").fill("2");
    await dialog.getByTestId("run-batch").click();
    // Two events is never enough for a refund run: every replay is over budget.
    await expect(dialog.getByTestId("batch-summary")).toContainText("failed", { timeout: 60_000 });
    await expect(dialog.getByTestId("batch-summary")).not.toContainText(/[1-9]\d* changed/);
    await dialog.getByTestId("batch-max-events").fill("");
    await dialog.getByTestId("run-batch").click();
    await expect(dialog.getByTestId("batch-summary")).toContainText("changed", { timeout: 60_000 });
    const rows = dialog.locator('[data-testid="batch-row"]');
    expect(await rows.count()).toBeGreaterThanOrEqual(2);
    await expect(dialog.getByTestId("batch-results")).toContainText("Approval");
    // The batch can be narrowed to the runs that ended a given way: here the policy violations.
    const violations = (await (
      await request.get(`${apiUrl}/api/v1/traces?agent=refund-agent&outcome=policy_violation`)
    ).json()) as { total: number };
    expect(violations.total).toBeGreaterThan(0);
    await dialog.getByTestId("batch-outcome").selectOption("policy_violation");
    await dialog.getByTestId("run-batch").click();
    await expect(dialog.getByTestId("batch-summary")).toContainText(
      `(${violations.total} matching)`,
      { timeout: 60_000 },
    );
    await expect(rows).toHaveCount(Math.min(violations.total, 10));
    await expect(rows.filter({ hasText: "Policy violation" }).first()).toBeVisible();
    await rows
      .filter({ hasText: "changed" })
      .first()
      .getByRole("link", { name: "Compare" })
      .click();
    await expect(page.getByTestId("comparison-view")).toBeVisible();
  });

  test("a what-if can run as a background job with progress", async ({ page }) => {
    await page.goto("/agents");
    const refund = page.locator('[data-testid="agent-row"][data-agent-slug="refund-agent"]');
    await refund.getByTestId("what-if").click();
    const dialog = page.getByTestId("batch-dialog");
    await dialog.getByTestId("batch-tool").fill("refund_order");
    await dialog.getByTestId("batch-key").fill("refundLimit");
    await dialog.getByTestId("batch-value").fill("250");
    await dialog.getByTestId("batch-background").check();
    await dialog.getByTestId("batch-limit").fill("200");
    await expect(dialog.getByTestId("run-batch")).toHaveText("Run across 200 traces");
    await dialog.getByTestId("run-batch").click();
    const job = dialog.getByTestId("batch-job");
    await expect(job).toContainText(/job_/);
    await expect(job).toContainText("completed", { timeout: 60_000 });
    await expect(dialog.getByTestId("batch-job-progress")).toHaveText(/^(\d+)\/\1$/);
    await expect(dialog.getByTestId("cancel-batch-job")).toHaveCount(0);
    await expect(dialog.getByTestId("batch-summary")).toContainText("changed");
    expect(await dialog.locator('[data-testid="batch-row"]').count()).toBeGreaterThanOrEqual(2);
  });

  test("ticked traces can be tagged and deleted together", async ({ page, request }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const stamp = Date.now();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const created = await request.post(`${apiUrl}/api/v1/traces`, {
        data: { project: "e2e-bulk", agent: "bulk-bot", name: `bulk ${stamp} ${n}` },
      });
      ids.push(((await created.json()) as { id: string }).id);
    }
    try {
      await page.goto("/?project=e2e-bulk");
      const rows = page.locator('[data-testid="trace-row"]');
      await expect(rows).toHaveCount(3);
      // Everything the filters match leaves as bundles in one file, with nothing ticked.
      const [matching] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("traces-export-matching").click(),
      ]);
      expect(matching.suggestedFilename()).toBe("shadow-traces.shadow.ndjson");
      const matched = (await readFile(await matching.path(), "utf8"))
        .split("\n")
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as { format: string; trace: { id: string } });
      expect(matched.map((b) => b.trace.id).sort()).toEqual([...ids].sort());
      expect(matched.every((b) => b.format === "shadow.trace")).toBe(true);
      await expect(page.getByTestId("traces-export-message")).toHaveText("Exported 3 traces");
      for (const i of [0, 1, 2]) await rows.nth(i).getByTestId("trace-select").check();
      await expect(page.getByTestId("picked-count")).toContainText("3 selected");
      await expect(page.getByTestId("compare-selected")).toBeDisabled();
      await page.getByTestId("bulk-tag").fill(`reviewed-${stamp}`);
      await page.getByTestId("bulk-add-tag").click();
      await expect(page.getByTestId("bulk-message")).toHaveText("Tagged 3 traces");
      for (const i of [0, 1, 2]) await expect(rows.nth(i)).toContainText(`reviewed-${stamp}`);
      // A tag can go on everything the filters match, whatever is ticked.
      await rows.nth(2).getByTestId("trace-select").uncheck();
      await rows.nth(1).getByTestId("trace-select").uncheck();
      await page.getByTestId("bulk-tag").fill(`all-${stamp}`);
      await expect(page.getByTestId("bulk-tag-matching")).toHaveText("Tag all 3 matching");
      await page.getByTestId("bulk-tag-matching").click();
      await expect(page.getByTestId("bulk-message")).toHaveText(
        "Tagged 3 traces matching the filters",
      );
      for (const i of [0, 1, 2]) await expect(rows.nth(i)).toContainText(`all-${stamp}`);
      for (const i of [1, 2]) await rows.nth(i).getByTestId("trace-select").check();
      // Export downloads the ticked traces as one bundle per line.
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("bulk-export").click(),
      ]);
      expect(download.suggestedFilename()).toBe("shadow-traces.shadow.ndjson");
      const exported = (await readFile(await download.path(), "utf8"))
        .split("\n")
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as { format: string; trace: { id: string } });
      expect(exported.map((b) => b.format)).toEqual([
        "shadow.trace",
        "shadow.trace",
        "shadow.trace",
      ]);
      expect(exported.map((b) => b.trace.id).sort()).toEqual([...ids].sort());
      await expect(page.getByTestId("bulk-message")).toHaveText("Exported 3 traces");
      await page.getByTestId("bulk-delete").click();
      await page.getByTestId("bulk-delete-confirm").click();
      await expect(page.getByTestId("bulk-message")).toHaveText("Deleted 3 traces");
      await expect(rows).toHaveCount(0);
      await expect(page.getByTestId("compare-bar")).toHaveCount(0);
      await expect(page.getByTestId("bulk-notice")).toBeVisible();
    } finally {
      for (const id of ids) await request.delete(`${apiUrl}/api/v1/traces/${id}`);
    }
  });

  test("ticked traces can be grouped into a collection and filtered by it", async ({
    page,
    request,
  }) => {
    const apiUrl = `http://127.0.0.1:${process.env.SHADOW_E2E_API_PORT ?? 4100}`;
    const name = `e2e-collection-${Date.now()}`;
    await page.goto("/?agent=refund-agent");
    const rows = page.locator('[data-testid="trace-row"]');
    await expect(rows.first()).toBeVisible();
    await rows.nth(0).getByRole("checkbox").check();
    await rows.nth(1).getByRole("checkbox").check();
    await page.getByTestId("collection-name").fill(name);
    await page.getByTestId("add-to-collection").click();
    await expect(page.getByTestId("collection-message")).toHaveText(`Created ${name} (2 traces)`);
    // Every trace the filters match can be collected too, not only the ticked ones.
    const matching = (await (
      await request.get(`${apiUrl}/api/v1/traces?agent=refund-agent&limit=1`)
    ).json()) as { total: number };
    await page.getByTestId("collection-name").fill(`${name}-all`);
    await page.getByTestId("add-matching-to-collection").click();
    await expect(page.getByTestId("collection-message")).toHaveText(
      `Added ${matching.total} traces matching the filters to ${name}-all (now ${matching.total} traces)`,
    );
    try {
      await page.goto("/");
      await page.locator("#filter-collection").selectOption(name);
      await expect(page).toHaveURL(/collection=e2e-collection-/);
      await expect(rows).toHaveCount(2);
      for (const text of await rows.allInnerTexts()) expect(text).toContain("refund");
      // The trace page says which collections the trace is in.
      const traceId = await rows.first().getAttribute("data-trace-id");
      await page.goto(`/traces/${traceId}`);
      const chip = page.locator(`[data-testid="collection-chip"][data-collection="${name}"]`);
      await expect(chip).toBeVisible();
      await expect(chip).toContainText("2");
      // The trace can be put in another collection from its page, created when new.
      await page.getByTestId("trace-collect").click();
      await page.getByTestId("trace-collect-name").fill(`${name}-page`);
      await page.getByTestId("trace-collect-submit").click();
      await expect(
        page.locator(`[data-testid="collection-chip"][data-collection="${name}-page"]`),
      ).toContainText("1");
      await chip.click();
      await expect(page).toHaveURL(/collection=e2e-collection-/);

      // The Agents and Overview pages narrow to the collection too, and so do their links.
      await page.goto("/agents");
      const agents = page.locator('[data-testid="agent-row"]');
      await expect(agents.nth(1)).toBeVisible();
      await page.getByTestId("agent-collection").selectOption(name);
      await expect(page).toHaveURL(/collection=e2e-collection-/);
      await expect(agents).toHaveCount(1);
      await expect(agents.first()).toHaveAttribute("data-agent-slug", "refund-agent");
      await expect(agents.first().locator("td").nth(2)).toHaveText("2");
      await expect(page.getByTestId("agent-csv")).toHaveAttribute(
        "href",
        new RegExp(`collection=${name}`),
      );
      await agents.first().getByTestId("agent-link").click();
      await expect(rows).toHaveCount(2);
      await page.goto("/overview?days=7&to=2026-09-03T00:00:00.000Z");
      const busiest = page.getByTestId("top-agents").locator("tbody tr");
      await expect(busiest.nth(1)).toBeVisible();
      await page.getByTestId("overview-collection").selectOption(`${name}-all`);
      await expect(busiest).toHaveCount(1);
      await expect(busiest.first()).toContainText("Refund Agent");
      await expect(
        page.getByTestId("overview-tools").locator("tbody tr").first().getByRole("link").first(),
      ).toHaveAttribute("href", new RegExp(`collection=${name}-all`));

      // The Collections page lists it, shows its traces and manages it.
      await page.getByTestId("nav-collections").click();
      await expect(page.getByTestId("collections")).toBeVisible();
      const item = page.locator(`[data-testid="collection-item"][data-collection-name="${name}"]`);
      await expect(item).toContainText("2 traces");
      await expect(item.getByTestId("collection-stats")).toContainText("$");
      await item.click();
      const detail = page.getByTestId("collection-detail");
      await expect(detail.getByTestId("collection-title")).toHaveText(name);
      // Another collection can be put next to it, the change being relative to that one.
      const baseline = await request.post(`${apiUrl}/api/v1/collections`, {
        data: { name: `${name}-baseline`, traceIds: [traceId] },
      });
      expect(baseline.status()).toBe(201);
      await page.reload();
      await item.click();
      await detail.getByTestId("collection-compare").selectOption(`${name}-baseline`);
      const comparison = detail.getByTestId("collection-comparison");
      await expect(comparison.locator('[data-metric="traces"]')).toContainText("+100.0%");
      await expect(comparison.locator('[data-metric="cost"]')).toContainText("$");
      await expect(detail.locator('[data-testid="collection-trace"]')).toHaveCount(2);
      // What the collection's traces called and spent.
      await expect(detail.getByTestId("collection-tools")).toContainText("read_customer");
      await expect(detail.getByTestId("collection-models")).toContainText("sim-");
      // The Export link serves every trace of the collection as one bundle per line.
      const exportHref = await detail.getByTestId("collection-export").getAttribute("href");
      expect(exportHref).toMatch(/\/api\/v1\/collections\/col_[^/]+\/export$/);
      const exported = await request.get(exportHref ?? "");
      expect(exported.status()).toBe(200);
      expect(exported.headers()["content-type"]).toContain("application/x-ndjson");
      const bundles = (await exported.text())
        .split("\n")
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as { format: string; trace: { id: string } });
      expect(bundles.map((b) => b.format)).toEqual(["shadow.trace", "shadow.trace"]);
      await detail
        .locator('[data-testid="collection-trace"]')
        .first()
        .getByTestId("collection-remove-trace")
        .click();
      await expect(detail.locator('[data-testid="collection-trace"]')).toHaveCount(1);
      await expect(item).toContainText("1 trace");
      await detail.getByTestId("collection-edit").click();
      await detail.getByTestId("collection-edit-description").fill("incident 4471");
      await detail.getByTestId("collection-save").click();
      await expect(detail.getByTestId("collection-description")).toHaveText("incident 4471");
      await detail.getByTestId("collection-delete").click();
      await detail.getByTestId("collection-delete-confirm").click();
      await expect(item).toHaveCount(0);
      await expect(page.getByTestId("collection-detail")).toHaveCount(0);
    } finally {
      await request.delete(`${apiUrl}/api/v1/collections/${encodeURIComponent(name)}`);
      await request.delete(
        `${apiUrl}/api/v1/collections/${encodeURIComponent(`${name}-baseline`)}`,
      );
      await request.delete(`${apiUrl}/api/v1/collections/${encodeURIComponent(`${name}-page`)}`);
      await request.delete(`${apiUrl}/api/v1/collections/${encodeURIComponent(`${name}-all`)}`);
    }
  });

  test("explorer filters can be saved as named views", async ({ page }) => {
    await page.goto("/?status=failed&sort=totalEstimatedCost&order=desc");
    await expect(page.locator('[data-testid="trace-row"]').first()).toBeVisible();
    await expect(page.getByTestId("saved-view-select")).toHaveCount(0);
    await page.getByTestId("save-view").click();
    await page.getByTestId("view-name").fill("costly failures");
    await page.getByTestId("confirm-save-view").click();
    await expect(page.getByTestId("saved-view-select").locator("option:checked")).toHaveText(
      "costly failures",
    );

    await page.goto("/");
    await expect(page.getByTestId("saved-view-select")).toHaveValue("");
    await page.getByTestId("saved-view-select").selectOption({ label: "costly failures" });
    await expect(page).toHaveURL(/status=failed/);
    await expect(page).toHaveURL(/sort=totalEstimatedCost/);
    for (const text of await page.locator('[data-testid="trace-row"]').allInnerTexts()) {
      expect(text).toContain("failed");
    }

    await page.reload();
    await expect(page.getByTestId("saved-view-select").locator("option:checked")).toHaveText(
      "costly failures",
    );
    await page.getByTestId("delete-view").click();
    await expect(page.getByTestId("saved-view-select")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("saved-view-select")).toHaveCount(0);
  });

  test("shared views are stored by the API and survive a fresh browser", async ({
    page,
    context,
  }) => {
    await page.goto("/?status=failed&agent=refund-agent");
    await expect(page.locator('[data-testid="trace-row"]').first()).toBeVisible();
    await page.getByTestId("save-view").click();
    await page.getByTestId("view-name").fill("refund failures (team)");
    await page.getByTestId("share-view").check();
    await page.getByTestId("confirm-save-view").click();
    const select = page.getByTestId("saved-view-select");
    await expect(select.locator("option:checked")).toHaveText("refund failures (team)");
    await expect(page.getByTestId("shared-view-badge")).toBeVisible();

    // A browser without any local views still sees the shared one.
    await context.clearCookies();
    await page.evaluate(() => localStorage.clear());
    await page.goto("/");
    await expect(select.locator('optgroup[label="Shared with the team"] option')).toHaveText([
      "refund failures (team)",
    ]);
    await select.selectOption({ label: "refund failures (team)" });
    await expect(page).toHaveURL(/agent=refund-agent/);
    await expect(page).toHaveURL(/status=failed/);

    await page.getByTestId("delete-view").click();
    await expect(page.getByTestId("shared-view-badge")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("saved-view-select")).toHaveCount(0);
  });

  test("explorer filters and keyboard navigation", async ({ page, request }) => {
    await page.goto("/?status=failed");
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(1);
    // The totals strip sums up every trace the filters match.
    const totals = page.getByTestId("trace-totals");
    await expect(totals).toContainText("1 failed (100.0%)");
    await expect(totals).toContainText("estimated");
    await expect(totals).toContainText("tokens");
    await expect(totals).toContainText("p95");
    // The totals can be broken down; a group's name narrows the list to that group.
    await page.goto("/");
    await page.getByTestId("totals-group-by").selectOption("status");
    const breakdown = page.getByTestId("trace-breakdown");
    const failedGroup = breakdown.locator('[data-testid="breakdown-row"][data-group="failed"]');
    await expect(failedGroup).toContainText("100.0%");
    await expect(breakdown.locator('[data-testid="breakdown-row"]')).not.toHaveCount(1);
    await expect(breakdown.getByTestId("breakdown-csv")).toHaveAttribute(
      "href",
      /\/api\/v1\/traces\/summary\?groupBy=status&format=csv$/,
    );
    await failedGroup.getByRole("button").click();
    await expect(page).toHaveURL(/status=failed/);
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(1);
    await expect(breakdown.locator('[data-testid="breakdown-row"]')).toHaveCount(1);
    await expect(breakdown.getByTestId("breakdown-csv")).toHaveAttribute(
      "href",
      /summary\?status=failed&groupBy=status&format=csv$/,
    );
    // By tag, a trace counts under each tag it carries; a tag's name sets the Tag filter.
    await page.getByTestId("totals-group-by").selectOption("tag");
    await expect(breakdown.locator("thead th").first()).toHaveText("Tag");
    await expect(breakdown.getByTestId("breakdown-note")).toContainText("can overlap");
    const tagRow = breakdown.locator('[data-testid="breakdown-row"]').first();
    await expect(tagRow).toContainText("100.0%");
    const tagName = (await tagRow.getAttribute("data-group")) ?? "";
    expect(tagName).not.toBe("");
    await tagRow.getByRole("button").click();
    await expect(page.locator("#filter-tag")).toHaveValue(tagName);
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(1);
    await page.locator("#filter-tag").selectOption("");
    await expect(page.locator("#filter-tag")).toHaveValue("");
    await page.getByTestId("totals-group-by").selectOption("");
    await expect(breakdown).toHaveCount(0);
    // The strip's policy violations narrow the list to that outcome; the Outcome menu follows.
    await expect(totals.getByTestId("totals-violations")).toHaveText("1 policy violation");
    await totals.getByTestId("totals-violations").click();
    await expect(page).toHaveURL(/outcome=policy_violation/);
    await expect(page.locator("#filter-outcome")).toHaveValue("policy_violation");
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="trace-row"]').first()).toContainText(
      "Policy violation",
    );
    // No failed trace is without an outcome.
    await page.locator("#filter-outcome").selectOption("none");
    await expect(page).toHaveURL(/outcome=none/);
    await expect(page.getByText("No traces match these filters")).toBeVisible();
    await page.goto("/?q=cus_1001");
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(1);
    await page.goto("/?tool=inventory.lookup");
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="trace-row"]').first()).toContainText("reserve-stock");
    // A metadata filter typed into the bar lands in the URL and narrows the list.
    await page.goto("/");
    await page.locator("#filter-metadata").fill("customerId=cus_4410");
    await page.locator("#filter-metadata").press("Enter");
    await expect(page).toHaveURL(/meta=customerId%3Dcus_4410/);
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(2);
    await page.goto("/?meta=ticketId");
    await expect(page.locator('[data-testid="trace-row"]')).toHaveCount(4);
    // The CSV link carries the current filters and serves the same rows as a spreadsheet.
    const csvHref = await page.getByTestId("traces-csv").getAttribute("href");
    expect(csvHref).toMatch(/\/api\/v1\/traces\?.*meta=ticketId.*format=csv/);
    const csv = await request.get(csvHref ?? "");
    expect(csv.status()).toBe(200);
    expect(csv.headers()["content-type"]).toContain("text/csv");
    const csvLines = (await csv.text()).split("\r\n").filter((l) => l.length > 0);
    expect(csvLines[0]).toMatch(/^id,name,project,agent,status/);
    expect(csvLines).toHaveLength(5);

    await openRefundTrace(page);
    // Default selection is the first error; "e" and "p" jump, j/k move. The keys act on the
    // events, so wait for the selection that shows they have loaded.
    await expect(page.getByTestId("event-name")).toHaveText("trace.failed");
    await page.keyboard.press("p");
    await expect(page.getByTestId("event-name")).toHaveText("compliance.refund_limit");
    await page.keyboard.press("j");
    await expect(page.getByTestId("event-name")).toHaveText("compliance.refund_limit");
    await expect(page.locator('[data-testid="event-node"][aria-selected="true"]')).toHaveAttribute(
      "data-event-type",
      "policy.denied",
    );
    await expect(page.getByTestId("timeline")).toBeVisible();
  });
});
