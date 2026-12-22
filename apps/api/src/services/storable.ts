/** U+0000, which PostgreSQL keeps in neither text nor JSON. */
const NUL = "\u0000";
/** U+FFFD, the character that stands in for text that could not be kept. */
const REPLACEMENT = "\uFFFD";
/** Half of a surrogate pair without the other, as text cut inside an emoji ends. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** An array, or an object as `JSON.parse` makes them (not a `Buffer` or another class). */
export function isJsonContainer(value: unknown): value is unknown[] | Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return true;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** `text` as the database can keep it: NUL characters and unpaired surrogates become U+FFFD. */
export function storableText(text: string): string {
  const formed = text.replace(LONE_SURROGATE, REPLACEMENT);
  return formed.includes(NUL) ? formed.replaceAll(NUL, REPLACEMENT) : formed;
}

/**
 * A JSON value as the database can keep it: `storableText` for every string and every key. The
 * value itself comes back when nothing had to change. The caller bounds the depth.
 */
export function storableJson<T>(value: T): T {
  return storable(value) as T;
}

function storable(value: unknown): unknown {
  if (typeof value === "string") return storableText(value);
  if (!isJsonContainer(value)) return value;
  if (Array.isArray(value)) {
    let kept: unknown[] | undefined;
    for (let index = 0; index < value.length; index++) {
      const item: unknown = value[index];
      const stored = storable(item);
      if (stored === item) continue;
      kept ??= [...value];
      kept[index] = stored;
    }
    return kept ?? value;
  }
  const keys = Object.keys(value);
  let kept: [string, unknown][] | undefined;
  for (const key of keys) {
    const item = value[key];
    const name = storableText(key);
    const stored = storable(item);
    if (kept) {
      kept.push([name, stored]);
    } else if (name !== key || stored !== item) {
      kept = keys.slice(0, keys.indexOf(key)).map((earlier) => [earlier, value[earlier]]);
      kept.push([name, stored]);
    }
  }
  // `fromEntries` defines each key, so one named `__proto__` stays an ordinary key.
  return kept ? Object.fromEntries(kept) : value;
}
