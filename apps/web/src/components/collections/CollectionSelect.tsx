"use client";

import { api } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";

/** A labelled choice of one collection by name, or of all traces. */
export function CollectionSelect({
  value,
  onChange,
  testId,
}: {
  value: string | undefined;
  onChange: (name: string | undefined) => void;
  testId: string;
}) {
  const collections = useQuery({ queryKey: ["collections"], queryFn: () => api.collections() });
  const names = (collections.data?.items ?? []).map((c) => c.name);
  // A name from the address stays selected while the list loads, and once it is gone.
  if (value && !names.includes(value)) names.unshift(value);
  return (
    <label className="flex items-center gap-1 text-[11px] text-fg-muted">
      Collection
      <select
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || undefined)}
        className="h-7 max-w-48 rounded border border-border bg-bg px-1 text-[12px] text-fg"
        data-testid={testId}
      >
        <option value="">All traces</option>
        {names.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}
