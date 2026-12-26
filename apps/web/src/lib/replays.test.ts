import type { Replay } from "@shadow/schemas";
import { describe, expect, it } from "vitest";
import { describeReplay, lastReplays, replayBlockers } from "./replays";

const now = Date.parse("2026-10-01T10:00:00.000Z");

function replay(patch: Partial<Replay>): Replay {
  return {
    id: "rpl_1",
    traceId: "trc_1",
    branchId: "br_fork",
    forkId: "frk_1",
    mode: "deterministic",
    status: "completed",
    startedAt: "2026-10-01T09:57:00.000Z",
    completedAt: "2026-10-01T09:57:01.000Z",
    eventCount: 22,
    error: null,
    metadata: {},
    ...patch,
  };
}

describe("lastReplays", () => {
  it("keeps the replay of each branch that started last, in any order", () => {
    const first = replay({ id: "rpl_a", startedAt: "2026-10-01T09:00:00.000Z" });
    const second = replay({ id: "rpl_b", startedAt: "2026-10-01T09:30:00.000Z" });
    const other = replay({ id: "rpl_c", branchId: "br_other" });
    expect(lastReplays([first, second, other]).get("br_fork")?.id).toBe("rpl_b");
    expect(lastReplays([second, other, first]).get("br_fork")?.id).toBe("rpl_b");
    expect(lastReplays([first, second, other]).get("br_other")?.id).toBe("rpl_c");
    expect(lastReplays([first, second, other]).size).toBe(2);
  });

  it("takes the later of two listed for the same instant, and has nothing for no replays", () => {
    const a = replay({ id: "rpl_a" });
    const b = replay({ id: "rpl_b" });
    expect(lastReplays([a, b]).get("br_fork")?.id).toBe("rpl_b");
    expect(lastReplays([]).size).toBe(0);
  });
});

describe("replayBlockers", () => {
  const parent = { id: "br_parent", parentBranchId: "br_main", forkSequence: 34 };
  const fork = (id: string, parentBranchId: string, forkSequence: number | null) => ({
    id,
    parentBranchId,
    forkSequence,
  });

  it("names the forks that start from the branch's replayed events", () => {
    const late = fork("br_late", "br_parent", 47);
    const first = fork("br_first", "br_parent", 35);
    const branches = [parent, late, fork("br_early", "br_parent", 8), first];
    expect(replayBlockers(parent, branches)).toEqual([late, first]);
  });

  it("leaves out forks from inherited events, of other branches and of a fork", () => {
    const branches = [
      parent,
      // From an event the parent inherited, and from the event it was forked at itself.
      fork("br_early", "br_parent", 8),
      fork("br_same", "br_parent", 34),
      // A sibling, and a fork of a fork: neither starts from the parent directly.
      fork("br_sibling", "br_main", 40),
      fork("br_grandchild", "br_early", 50),
    ];
    expect(replayBlockers(parent, branches)).toEqual([]);
    expect(replayBlockers(parent, [])).toEqual([]);
  });
});

describe("describeReplay", () => {
  it("says when a replay completed and how many events it produced", () => {
    expect(describeReplay(replay({}), now)).toBe("replayed 3m ago · 22 events");
    expect(describeReplay(replay({ eventCount: 1 }), now)).toBe("replayed 3m ago · 1 event");
  });

  it("says why a replay failed", () => {
    const failed = replay({
      status: "failed",
      eventCount: 0,
      completedAt: "2026-10-01T09:00:00.000Z",
      error: "interrupted by an API restart",
    });
    expect(describeReplay(failed, now)).toBe("replay failed 1h ago: interrupted by an API restart");
    expect(describeReplay({ ...failed, error: null }, now)).toBe(
      "replay failed 1h ago: no reason was recorded",
    );
  });

  it("says that a replay has not finished", () => {
    const running = replay({ status: "running", completedAt: null, eventCount: 0 });
    expect(describeReplay(running, now)).toBe("replay started 3m ago, not finished");
    expect(describeReplay({ ...running, status: "pending" }, now)).toBe(
      "replay started 3m ago, not finished",
    );
  });
});
