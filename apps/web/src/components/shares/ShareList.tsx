"use client";

import { api } from "@/lib/api";
import { dateTime, relativeTime } from "@/lib/format";
import { shareState } from "@/lib/shares";
import { SHARE_STATES, type TraceShare } from "@shadow/schemas";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Badge, Button, EmptyState, ErrorState, Skeleton } from "../ui/primitives";

const USES = [
  { value: "", label: "opened or not" },
  { value: "true", label: "opened" },
  { value: "false", label: "never opened" },
] as const;

/**
 * Share links across traces, newest first: what people without an API token can read. Starts
 * with the links that still work; `state=all` in the address lists the rest too.
 */
export function ShareList() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const queryClient = useQueryClient();
  const asked = params.get("state");
  const state =
    asked === "all" ? undefined : (SHARE_STATES.find((s) => s === asked) ?? ("active" as const));
  const opened = USES.find((u) => u.value !== "" && u.value === params.get("opened"))?.value;
  const cursor = params.get("cursor") ?? undefined;
  const [confirm, setConfirm] = useState<string | null>(null);
  const shares = useQuery({
    queryKey: ["shares", "all", state, opened, cursor],
    queryFn: async () => {
      const page = await api.allShares({ state, opened, cursor, limit: 50 });
      // States are read off the clock of the moment the page was fetched.
      return { ...page, now: Date.now() };
    },
  });
  const revoke = useMutation({
    mutationFn: (share: TraceShare) => api.revokeShare(share.traceId, share.id),
    onSettled: async () => {
      setConfirm(null);
      await queryClient.invalidateQueries({ queryKey: ["shares"] });
    },
  });

  const setParams = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(patch)) {
      if (!value) next.delete(key);
      else next.set(key, value);
    }
    router.replace(next.size > 0 ? `${pathname}?${next.toString()}` : pathname);
  };

  return (
    <div className="flex h-full flex-col" data-testid="shares">
      <div className="flex flex-wrap items-center gap-3 border-b border-border bg-panel px-3 py-2 text-[12px]">
        <h1 className="text-[13px] font-semibold">Share links</h1>
        <label className="flex items-center gap-1 text-[11px] text-fg-muted">
          State
          <select
            value={state ?? "all"}
            onChange={(e) =>
              setParams({
                state: e.target.value === "active" ? undefined : e.target.value,
                cursor: undefined,
              })
            }
            className="h-7 rounded border border-border bg-bg px-1 text-[12px] text-fg"
            data-testid="shares-state"
          >
            <option value="all">all</option>
            {SHARE_STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1 text-[11px] text-fg-muted">
          Use
          <select
            value={opened ?? ""}
            onChange={(e) => setParams({ opened: e.target.value || undefined, cursor: undefined })}
            className="h-7 rounded border border-border bg-bg px-1 text-[12px] text-fg"
            data-testid="shares-opened"
          >
            {USES.map((u) => (
              <option key={u.value} value={u.value}>
                {u.label}
              </option>
            ))}
          </select>
        </label>
        <span className="ml-auto text-[11px] text-fg-faint">
          Whoever holds an active link can read its whole trace without an API token.
        </span>
      </div>
      {revoke.isError && (
        <div
          className="border-b border-err/40 bg-err-bg px-3 py-1.5 text-[12px] text-err"
          role="alert"
        >
          {revoke.error instanceof Error ? revoke.error.message : String(revoke.error)}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {shares.isError ? (
          <ErrorState error={shares.error} retry={() => shares.refetch()} />
        ) : !shares.data ? (
          <div className="space-y-1 p-3" aria-busy="true" aria-label="Loading share links">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        ) : shares.data.items.length === 0 ? (
          <EmptyState title="No share links here">
            {state === undefined && !opened
              ? "Create one with the Share button of a trace or with `shadow traces share`."
              : "Change the filters above to see other links."}
          </EmptyState>
        ) : (
          <table className="w-full border-collapse text-[12px]" data-testid="shares-table">
            <thead className="sticky top-0 bg-panel text-left text-[11px] uppercase tracking-wide text-fg-muted">
              <tr>
                <th className="px-3 py-1.5">Trace</th>
                <th className="px-3 py-1.5">Note</th>
                <th className="px-3 py-1.5">State</th>
                <th className="px-3 py-1.5">Created</th>
                <th className="px-3 py-1.5">Expires</th>
                <th className="px-3 py-1.5">Opened</th>
                <th className="px-3 py-1.5" />
              </tr>
            </thead>
            <tbody>
              {shares.data.items.map((share) => {
                const current = shareState(share, shares.data.now);
                return (
                  <tr
                    key={share.id}
                    className="border-t border-border"
                    data-testid="shares-row"
                    data-share-id={share.id}
                  >
                    <td className="px-3 py-1.5">
                      <Link
                        href={`/traces/${encodeURIComponent(share.traceId)}`}
                        className="mono text-accent hover:underline"
                      >
                        {share.traceId}
                      </Link>
                    </td>
                    <td className="px-3 py-1.5">
                      {share.note ?? <span className="text-fg-faint">–</span>}
                    </td>
                    <td className="px-3 py-1.5" data-testid="shares-row-state">
                      <Badge tone={current === "active" ? "ok" : "muted"}>{current}</Badge>
                    </td>
                    <td className="px-3 py-1.5" title={dateTime(share.createdAt)}>
                      {relativeTime(share.createdAt)}
                    </td>
                    <td className="px-3 py-1.5" title={dateTime(share.expiresAt)}>
                      {relativeTime(share.expiresAt)}
                    </td>
                    <td className="px-3 py-1.5">
                      {share.lastAccessedAt ? (
                        <>
                          {share.accessCount}×{" "}
                          <span className="text-fg-faint">
                            · last {relativeTime(share.lastAccessedAt)}
                          </span>
                        </>
                      ) : (
                        <span className="text-fg-faint">never</span>
                      )}
                    </td>
                    <td className="space-x-1 whitespace-nowrap px-3 py-1.5 text-right">
                      {current === "active" &&
                        (confirm === share.id ? (
                          <>
                            <Button
                              size="xs"
                              variant="danger"
                              disabled={revoke.isPending}
                              onClick={() => revoke.mutate(share)}
                              data-testid="shares-confirm-revoke"
                            >
                              Revoke link
                            </Button>
                            <Button size="xs" variant="ghost" onClick={() => setConfirm(null)}>
                              Cancel
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => setConfirm(share.id)}
                            data-testid="shares-revoke"
                          >
                            Revoke
                          </Button>
                        ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {shares.data && (shares.data.nextCursor || cursor) && (
        <div className="flex items-center justify-end gap-2 border-t border-border bg-panel px-3 py-1.5 text-[11px]">
          <Button size="xs" disabled={!cursor} onClick={() => setParams({ cursor: undefined })}>
            Newest
          </Button>
          <Button
            size="xs"
            disabled={!shares.data.nextCursor}
            onClick={() => setParams({ cursor: shares.data?.nextCursor ?? undefined })}
            data-testid="shares-older"
          >
            Older
          </Button>
        </div>
      )}
    </div>
  );
}
