// Small helpers every graph statement shares. Parameters are scalars only
// (strings, numbers, booleans, null), so the same text runs on every
// transactor kind; json, arrays and times travel as text and are cast.

/** A timestamptz column read back as an ISO-8601 UTC string, the same on every driver. */
export function iso(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

// Only plain objects get their keys sorted. Anything else with a prototype
// (a date most commonly) is left for JSON.stringify, so its own toJSON runs;
// walking into one would yield {} and make every two dates compare equal.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, inner]) => [key, sortDeep(inner)]),
    );
  }
  return value;
}

/**
 * Deterministic JSON: object keys sorted at every depth, so equal values
 * compare equal as text after a round trip through jsonb (which does not keep
 * key order). The one equality the write unit uses for "did this change".
 */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortDeep(value)) ?? "null";
}

/** A json column selected as `::text`, parsed. */
export function parseJson<T>(text: unknown): T {
  return (typeof text === "string" ? JSON.parse(text) : text) as T;
}
