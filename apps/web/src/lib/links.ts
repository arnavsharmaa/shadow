/**
 * The trace explorer narrowed by the given filters (`agent`, `tool`, `status`, `project`,
 * `collection` and so on, as its address names them); empty ones are left out.
 */
export function explorerHref(filters: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) search.set(key, value);
  }
  return search.size > 0 ? `/?${search.toString()}` : "/";
}
