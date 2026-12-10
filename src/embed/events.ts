import { safeHook } from "../internal/slice.ts";
import type { Census } from "./census.ts";
import type { WriteGuard } from "./write.ts";

/**
 * What `embed` reports (contract §9), discriminated on `name`. No event
 * carries a vector value, source text or a bound value.
 */
export type EmbedEvent =
  | ({ name: "embed.census" } & Census)
  | { name: "embed.guard_refused"; table: string; guard: WriteGuard["kind"]; conflict: boolean }
  | {
      name: "embed.ceiling_engaged";
      table: string;
      cap: number;
      wouldDelete: number;
      planned: number;
      taken: number;
      deferred: number;
    }
  | { name: "embed.ceiling_refused"; table: string; index: number; storedRows: number; cap: number }
  | { name: "embed.ceiling_overridden"; table: string; flag: string }
  | {
      name: "embed.column_mismatch";
      table: string;
      column: string;
      /** The column's type in the database, or null when the table or column is missing. */
      database: string | null;
      expected: string;
    }
  | {
      name: "embed.function_mismatch";
      table: string;
      signature: string;
      hasModel: boolean;
      hasDims: boolean;
      databaseModel: string | null;
    };

export type Emit = (e: EmbedEvent) => void;

/** The hook, made safe: one that throws or rejects is ignored, so it can never change what embed does. */
export function emitter(onEvent: ((e: EmbedEvent) => void) | undefined): Emit {
  return (e) => safeHook(onEvent, e);
}
