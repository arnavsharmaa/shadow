import type { ShareState, TraceShare } from "@shadow/schemas";

/** Whether a link still works at `now`, ran out, or was revoked (which wins over running out). */
export function shareState(
  share: Pick<TraceShare, "revokedAt" | "expiresAt">,
  now: number,
): ShareState {
  if (share.revokedAt) return "revoked";
  return Date.parse(share.expiresAt) <= now ? "expired" : "active";
}
