/** Parsed JSON, and reading one without trusting its shape. Internal: no subpath exports it. */
export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json | undefined;
}

/** `v` as an object to read fields from: an empty one when it is anything else. */
export function objectOf(v: Json | undefined): JsonObject {
  return typeof v === "object" && v !== null && !isList(v) ? v : {};
}

/** `Array.isArray` that narrows a readonly JSON value. */
export function isList(v: Json | undefined): v is readonly Json[] {
  return Array.isArray(v);
}
