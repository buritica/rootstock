export { type Ceiling, type CeilingPlan, rewriteCeiling } from "./ceiling.ts";
export { type Census, type CensusOptions, census } from "./census.ts";
export { type EmbedErrorCode, embedErrorCode, RootstockEmbedError } from "./errors.ts";
export type { EmbedEvent } from "./events.ts";
export { assertHashFunction, assertVectorColumn } from "./guards.ts";
export { type StaleReason, type StaleSql, stalePredicate } from "./predicate.ts";
export {
  assertEmbedSlice,
  type ColumnType,
  type EmbedInput,
  type EmbedSlice,
  embedSlice,
  type Scalar,
  type VectorTable,
  type VectorTableInput,
} from "./slice.ts";
export {
  guardedReplaceSet,
  guardedUpsertRow,
  type ReplaceSetInput,
  type SetRow,
  type UpsertRowInput,
  type WriteGuard,
  type WriteResult,
} from "./write.ts";
