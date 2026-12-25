import type { Replay } from "@shadow/schemas";
import { relativeTime } from "./format";

/** The most recent replay of each branch, whatever order the replays come in. */
export function lastReplays(replays: readonly Replay[]): Map<string, Replay> {
  const last = new Map<string, Replay>();
  for (const replay of replays) {
    const known = last.get(replay.branchId);
    // Of two that started in the same instant, the one listed later wins.
    if (!known || Date.parse(replay.startedAt) >= Date.parse(known.startedAt))
      last.set(replay.branchId, replay);
  }
  return last;
}

/** One line on how a replay went: when it ran and what it produced, or why it failed. */
export function describeReplay(replay: Replay, now = Date.now()): string {
  const ended = relativeTime(replay.completedAt ?? replay.startedAt, now);
  if (replay.status === "completed") {
    return `replayed ${ended} · ${replay.eventCount} ${replay.eventCount === 1 ? "event" : "events"}`;
  }
  if (replay.status === "failed") {
    return `replay failed ${ended}: ${replay.error ?? "no reason was recorded"}`;
  }
  return `replay started ${relativeTime(replay.startedAt, now)}, not finished`;
}
