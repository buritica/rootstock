// Small helpers every graph statement shares. Parameters are scalars only
// (strings, numbers, booleans, null), so the same text runs on every
// transactor kind; json, arrays and times travel as text and are cast.

/** A timestamptz column read back as an ISO-8601 UTC string, the same on every driver. */
export function iso(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

/** Deterministic JSON: object keys sorted, so equal values compare equal as text. */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

/** A json column selected as `::text`, parsed. */
export function parseJson<T>(text: unknown): T {
  return (typeof text === "string" ? JSON.parse(text) : text) as T;
}
