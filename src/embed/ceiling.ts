// The rewrite ceiling (contract §7, G5): a run never rewrites more stored
// vectors than the table's cap; it takes up to the cap and defers the rest,
// which stay candidates, unless an override is recorded on the run.

import { refusals } from "./errors.ts";
import { type EmbedEvent, type Emit, emitter } from "./events.ts";
import { type EmbedSlice, type VectorTable, vectorTable } from "./slice.ts";

export interface CeilingPlan<T> {
  taken: T[];
  deferred: T[];
  /** Stored rows the taken candidates hold. */
  planned: number;
  /** Stored rows every candidate holds. */
  wouldDelete: number;
  /** True when anything was deferred. */
  engaged: boolean;
}

type CeilingOpts = { override: boolean; onEvent?: (e: EmbedEvent) => void };

export interface Ceiling {
  cap: number;
  overrideFlag: string | null;
  /** Upfront: plans the whole candidate list at once. */
  take<T>(
    candidates: readonly T[],
    storedRows: (c: T) => number,
    opts: CeilingOpts,
  ): CeilingPlan<T>;
  /** Running: one admission per write, for passes that learn which candidates rewrite only as they go. */
  admitter(opts: CeilingOpts): { admit(storedRows: number): boolean; used(): number };
}

function checkOverride(call: string, t: VectorTable, opts: unknown): boolean {
  const override = (opts as { override?: unknown } | null)?.override;
  if (typeof override !== "boolean") {
    throw refusals.input(call, t.name, "opts.override", "true or false", override);
  }
  if (override && t.ceiling.overrideFlag === null) {
    throw refusals.input(
      call,
      t.name,
      "opts.override",
      "false on a table without an override flag",
      override,
    );
  }
  return override;
}

function checkRows(call: string, t: VectorTable, field: string, n: unknown): number {
  if (!Number.isSafeInteger(n) || (n as number) < 0) {
    throw refusals.input(call, t.name, field, "a non-negative safe integer", n);
  }
  return n as number;
}

function refuse(emit: Emit, t: VectorTable, index: number, storedRows: number): never {
  const cap = t.ceiling.cap;
  emit({ name: "embed.ceiling_refused", table: t.name, index, storedRows, cap });
  throw refusals.ceiling(t.name, index, storedRows, cap, t.ceiling.overrideFlag);
}

/**
 * The ceiling of table `name`. `storedRows` counts what the guarded delete
 * would remove (the census's unit). A candidate holding no rows is always
 * taken; one holding more than the cap refuses CEILING unless overridden;
 * the rest are taken in order while they fit, and once one does not, it and
 * every later candidate holding rows are deferred. `override: true` takes
 * everything and emits `embed.ceiling_overridden` once (an admitter on its
 * first admit, so an override that admits nothing reports none); the caller records
 * the override with `run.recordOverride(flag)` before acting. Refusing an
 * override on a table without a flag is INPUT.
 */
export function rewriteCeiling(slice: EmbedSlice, name: string): Ceiling {
  const t = vectorTable("rewriteCeiling", slice, name);
  const { cap, overrideFlag } = t.ceiling;
  const overridden = (emit: Emit) =>
    emit({ name: "embed.ceiling_overridden", table: t.name, flag: overrideFlag as string });
  return Object.freeze({
    cap,
    overrideFlag,
    take<T>(candidates: readonly T[], storedRows: (c: T) => number, opts: CeilingOpts) {
      const call = "rewriteCeiling.take";
      const override = checkOverride(call, t, opts);
      if (!Array.isArray(candidates)) {
        throw refusals.input(call, t.name, "candidates", "an array", typeof candidates);
      }
      if (typeof storedRows !== "function") {
        throw refusals.input(call, t.name, "storedRows", "a function", typeof storedRows);
      }
      const emit = emitter(opts.onEvent);
      const sizes = candidates.map((c, i) =>
        checkRows(call, t, `storedRows(candidates[${i}])`, storedRows(c)),
      );
      const plan: CeilingPlan<T> = {
        taken: [],
        deferred: [],
        planned: 0,
        wouldDelete: 0,
        engaged: false,
      };
      let full = false;
      candidates.forEach((c, i) => {
        const n = sizes[i] as number;
        plan.wouldDelete += n;
        if (override || n === 0) {
          plan.taken.push(c);
          plan.planned += n;
          return;
        }
        if (n > cap) refuse(emit, t, i, n);
        if (!full && plan.planned + n <= cap) {
          plan.taken.push(c);
          plan.planned += n;
          return;
        }
        full = true;
        plan.deferred.push(c);
      });
      if (override) overridden(emit);
      plan.engaged = plan.deferred.length > 0;
      if (plan.engaged) {
        emit({
          name: "embed.ceiling_engaged",
          table: t.name,
          cap,
          wouldDelete: plan.wouldDelete,
          planned: plan.planned,
          taken: plan.taken.length,
          deferred: plan.deferred.length,
        });
      }
      return plan;
    },
    admitter(opts: CeilingOpts) {
      const call = "rewriteCeiling.admitter";
      const override = checkOverride(call, t, opts);
      const emit = emitter(opts.onEvent);
      let used = 0;
      let admitted = 0;
      let index = 0;
      let closed = false;
      return Object.freeze({
        admit(storedRows: number): boolean {
          const n = checkRows(call, t, "storedRows", storedRows);
          const i = index;
          index += 1;
          if (!override && n > cap) refuse(emit, t, i, n);
          if (override && i === 0) overridden(emit);
          if (override || n === 0) {
            used += n;
            admitted += 1;
            return true;
          }
          if (!closed && used + n <= cap) {
            used += n;
            admitted += 1;
            return true;
          }
          // ponytail: engaged fires once with deferred: 1; count later deferrals if a consumer alerts on how many writes a pass held back
          if (!closed) {
            closed = true;
            emit({
              name: "embed.ceiling_engaged",
              table: t.name,
              cap,
              wouldDelete: used + n,
              planned: used,
              taken: admitted,
              deferred: 1,
            });
          }
          return false;
        },
        used: () => used,
      });
    },
  });
}
