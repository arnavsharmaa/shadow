"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";
import { advanceAddress, hasLanded, type AddressPatch } from "./address";

/**
 * Changes keys of the address's query and keeps the rest, replacing the history entry. Changes
 * made in quick succession add up, also while the address has not shown the earlier ones yet.
 */
export function useAddressPatch(): (patch: AddressPatch) => void {
  const router = useRouter();
  const pathname = usePathname();
  const current = useSearchParams().toString();
  const trail = useRef<string[]>([]);
  useEffect(() => {
    if (hasLanded(trail.current, current)) trail.current = [];
  }, [current]);
  return useCallback(
    (patch) => {
      const step = advanceAddress(trail.current, current, patch);
      trail.current = step.trail;
      router.replace(step.search ? `${pathname}?${step.search}` : pathname);
    },
    [current, pathname, router],
  );
}
