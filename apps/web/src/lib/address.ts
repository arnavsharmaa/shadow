/** Changes to the address's query: a value sets its key, `undefined` or `""` removes it. */
export type AddressPatch = Partial<Record<string, string | undefined>>;

export interface AddressStep {
  /** The query to navigate to, without the leading `?`. */
  search: string;
  /** The queries the address is expected to pass through, the one just asked for last. */
  trail: string[];
}

/**
 * The query after `patch`. A navigation takes a moment to reach the address, so a second change
 * made meanwhile must start from the query the first one asked for, not from the address as it
 * still reads; `trail` remembers what was asked for. An address that is not on the trail was
 * changed some other way (a link, the back button) and wins.
 */
export function advanceAddress(
  trail: readonly string[],
  current: string,
  patch: AddressPatch,
): AddressStep {
  const at = trail.lastIndexOf(current);
  const inFlight = at !== -1 && at < trail.length - 1;
  const next = new URLSearchParams(inFlight ? trail[trail.length - 1] : current);
  for (const [key, value] of Object.entries(patch)) {
    if (!value) next.delete(key);
    else next.set(key, value);
  }
  const search = next.toString();
  return { search, trail: [...(inFlight ? trail : [current]), search] };
}

/** Whether the address has reached the last query that was asked for. */
export function hasLanded(trail: readonly string[], current: string): boolean {
  return trail.length > 0 && trail[trail.length - 1] === current;
}
