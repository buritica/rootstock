// Vector checks and binding (contract §5.4): a wrong width or a non-finite
// element is refused before any statement is sent.

import { refusals } from "./errors.ts";
import type { VectorTable } from "./slice.ts";

/**
 * Refuses VECTOR unless `vector` holds exactly `dims` finite numbers; `row`
 * names it in the text. Not an array at all is INPUT on `field`.
 */
export function checkVector(
  call: string,
  field: string,
  t: VectorTable,
  row: number,
  vector: unknown,
): readonly number[] {
  if (!Array.isArray(vector)) {
    throw refusals.input(call, t.name, field, "an array of numbers", typeof vector);
  }
  if (vector.length !== t.vector.dims) {
    throw refusals.vectorLength(t.name, row, vector.length, t.vector.dims);
  }
  // A loop, not every(): every() skips the holes of a sparse array.
  for (let j = 0; j < vector.length; j += 1) {
    const x: unknown = vector[j];
    if (typeof x !== "number" || !Number.isFinite(x)) throw refusals.vectorElement(t.name, row, j);
  }
  return vector as readonly number[];
}

/**
 * The text a vector binds as, `[a,b,…]`. For finite numbers `join(",")` and
 * `JSON.stringify` give the same bytes.
 */
export function vectorText(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}
