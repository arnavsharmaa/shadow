import type { Branch, Comparison } from "@shadow/schemas";

/** What deleting a branch takes with it. */
export interface DeletionExtent {
  /** The branches forked from it, directly or through another fork, in the order given. */
  forks: Branch[];
  /** How many of the given comparisons have it, or one of those forks, on either side. */
  comparisons: number;
}

/**
 * The API deletes a branch together with every branch forked from it and every comparison
 * made with any of them. This works out the same set from what the page already has, so that
 * the question "delete?" can say what the answer costs.
 */
export function deletionExtent(
  branch: Pick<Branch, "id">,
  branches: readonly Branch[],
  comparisons: readonly Pick<Comparison, "baseBranchId" | "targetBranchId">[],
): DeletionExtent {
  const going = new Set<string>([branch.id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const b of branches) {
      if (b.parentBranchId !== null && going.has(b.parentBranchId) && !going.has(b.id)) {
        going.add(b.id);
        grew = true;
      }
    }
  }
  return {
    forks: branches.filter((b) => b.id !== branch.id && going.has(b.id)),
    comparisons: comparisons.filter((c) => going.has(c.baseBranchId) || going.has(c.targetBranchId))
      .length,
  };
}

/**
 * The sentence about the comparisons that go with a branch. `counted` is `null` while they are
 * not known, and `more` says the list they were counted in was cut off, so there may be others.
 */
export function describeComparisonLoss(
  counted: number | null,
  more: boolean,
  withForks: boolean,
): string {
  const whose = withForks ? "these branches" : "it";
  if (counted === null || (counted === 0 && more)) {
    return `The comparisons made with ${whose} are deleted too.`;
  }
  if (counted === 0) return `No comparison was made with ${whose}.`;
  const what = counted === 1 ? "comparison" : "comparisons";
  return `${more ? "At least " : ""}${counted} ${what} made with ${whose} ${counted === 1 ? "is" : "are"} deleted too.`;
}
