/** U+0000, which PostgreSQL keeps in neither text nor JSON. */
const NUL = "\u0000";

/** One refused value of a request, in the shape of the schema validation issues. */
export interface InputIssue {
  path: string;
  message: string;
}

/**
 * An issue for each query or path parameter whose value carries a NUL character. Nothing stored
 * can contain one, so such a filter or id matches nothing, and the database refuses to compare
 * with it at all.
 */
export function nulIssues(values: unknown): InputIssue[] {
  if (typeof values !== "object" || values === null) return [];
  const issues: InputIssue[] = [];
  for (const [name, value] of Object.entries(values)) {
    const texts: unknown[] = Array.isArray(value) ? value : [value];
    if (texts.some((text) => typeof text === "string" && text.includes(NUL))) {
      issues.push({ path: `/${name}`, message: "must not contain the NUL character (U+0000)" });
    }
  }
  return issues;
}
