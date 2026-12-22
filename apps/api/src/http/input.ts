import { isJsonContainer } from "../services/storable.js";

/** U+0000, which PostgreSQL keeps in neither text nor JSON. */
const NUL = "\u0000";

/**
 * How deep a request body may nest arrays and objects. Recorded payloads stay far below this;
 * validation, redaction and the database all walk a body level by level and run out of stack
 * somewhere past a thousand levels.
 */
export const MAX_JSON_DEPTH = 256;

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

/** Whether a JSON value nests arrays and objects more than `limit` deep; a scalar is 0 deep. */
export function nestsDeeperThan(value: unknown, limit: number): boolean {
  if (!isJsonContainer(value)) return false;
  if (limit <= 0) return true;
  const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
  return children.some((child) => nestsDeeperThan(child, limit - 1));
}
