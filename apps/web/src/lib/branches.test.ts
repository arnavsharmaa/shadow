import type { Branch } from "@shadow/schemas";
import { describe, expect, it } from "vitest";
import { deletionExtent, describeComparisonLoss } from "./branches";

const branch = (id: string, parentBranchId: string | null): Branch =>
  ({ id, name: id, parentBranchId }) as Branch;

describe("deletionExtent", () => {
  // main ── a ── a1 ── a2
  //      └─ b
  const branches = [
    branch("main", null),
    branch("a", "main"),
    // Listed before its parent, as a list sorted by name or time may have it.
    branch("a2", "a1"),
    branch("b", "main"),
    branch("a1", "a"),
  ];
  const comparisons = [
    { baseBranchId: "main", targetBranchId: "a" },
    { baseBranchId: "main", targetBranchId: "b" },
    { baseBranchId: "a2", targetBranchId: "b" },
    { baseBranchId: "other_trace_main", targetBranchId: "a1" },
    { baseBranchId: "main", targetBranchId: "other_trace_main" },
  ];

  it("takes the forks of a branch, at any depth, and the comparisons with any of them", () => {
    const extent = deletionExtent({ id: "a" }, branches, comparisons);
    expect(extent.forks.map((b) => b.id)).toEqual(["a2", "a1"]);
    expect(extent.comparisons).toBe(3);
  });

  it("takes only the branch's own comparisons when nothing was forked from it", () => {
    expect(deletionExtent({ id: "b" }, branches, comparisons)).toEqual({
      forks: [],
      comparisons: 2,
    });
    expect(deletionExtent({ id: "a2" }, branches, comparisons)).toEqual({
      forks: [],
      comparisons: 1,
    });
    expect(deletionExtent({ id: "a2" }, branches, [])).toEqual({ forks: [], comparisons: 0 });
  });
});

describe("describeComparisonLoss", () => {
  it("counts the comparisons, and says so when there are none", () => {
    expect(describeComparisonLoss(0, false, false)).toBe("No comparison was made with it.");
    expect(describeComparisonLoss(1, false, false)).toBe(
      "1 comparison made with it is deleted too.",
    );
    expect(describeComparisonLoss(3, false, true)).toBe(
      "3 comparisons made with these branches are deleted too.",
    );
  });

  it("does not claim a count it does not have", () => {
    expect(describeComparisonLoss(null, false, false)).toBe(
      "The comparisons made with it are deleted too.",
    );
    // Counted in a list that was cut off: at least these, and none found is no answer.
    expect(describeComparisonLoss(4, true, false)).toBe(
      "At least 4 comparisons made with it are deleted too.",
    );
    expect(describeComparisonLoss(1, true, false)).toBe(
      "At least 1 comparison made with it is deleted too.",
    );
    expect(describeComparisonLoss(0, true, true)).toBe(
      "The comparisons made with these branches are deleted too.",
    );
  });
});
