/**
 * Search as a pipeline of strategies (target §6): an app supplies its legs,
 * rootstock runs them, asks each for one row past the limit and cuts it back
 * with `cutLeg`, so every leg's `truncated` is a fact about the rows that leg
 * gave (`perDocument` and the graph's `vectorLeg` add `side.incomplete` for
 * what they left out: read it too). What each
 * leg ranks, how the lists are combined (or not: fusion is opt-in) and the
 * answer's shape stay with the caller.
 */
import { cutLeg } from "./leg.ts";

/**
 * A ranked list. `null` means the leg did not run: its key is absent from the
 * answer. `signal` is the run's (`RunLegsOptions.signal`), undefined without
 * one: pass it on to the statement or call the leg makes so an abort stops it.
 */
export interface LegStrategy<Ctx, Row, Side> {
  readonly run: (
    ctx: Ctx,
    take: number,
    signal?: AbortSignal,
  ) => Promise<{ readonly rows: readonly Row[]; readonly side: Side } | null>;
}

/**
 * A named stage between legs that ranks nothing (an embed call, a count);
 * serial order only. It returns nothing: a step hands its result on by
 * writing it to the ctx of this run (the object `prepare` returns fresh on
 * every call, or that the caller passes to `runLegs`), never to a variable
 * that outlives the call. A ctx or closure shared across calls races: one
 * request's value leaks into another's answer. `signal` is the run's, as for
 * a leg.
 */
export interface StepStrategy<Ctx> {
  readonly step: (ctx: Ctx, signal?: AbortSignal) => Promise<void>;
}

/**
 * What a leg may report beside its rows (a lexical leg's form, a vector leg's
 * embed outcome): any type. Each leg's own side type reaches `LegAnswers`.
 */
export type LegSide = unknown;

/** A leg with rows and a side of any type, or a step. */
export type Stage<Ctx> = LegStrategy<Ctx, unknown, LegSide> | StepStrategy<Ctx>;

/** One leg's answer: its rows cut to the limit, whether the cut dropped any, and its side. */
export interface LegAnswer<Row, Side> {
  readonly items: Row[];
  readonly truncated: boolean;
  readonly side: Side;
}

/** The legs' answers by name; steps have none, and a leg that did not run is absent. */
export type LegAnswers<L> = {
  readonly [K in keyof L as L[K] extends StepStrategy<infer _C>
    ? never
    : K]?: L[K] extends LegStrategy<infer _C, infer Row, infer Side> ? LegAnswer<Row, Side> : never;
};

/**
 * `serial` runs one stage at a time. `concurrent` (legs only) starts every
 * leg at once and waits for every leg to settle before it answers or throws;
 * when any failed it throws the first failure in declared order. On a pooled
 * Sql it can hold one connection per leg at once; inside a transaction (one
 * connection) it gains nothing over serial.
 */
export type LegOrder = "serial" | "concurrent";

export interface RunLegsOptions {
  /** Each leg is asked for `limit + 1` rows and cut back to `limit`. */
  readonly limit: number;
  /**
   * `serial` (default) runs the stages in declared order, one statement at a
   * time. `concurrent` waits for every leg, then throws the first failure in
   * declared order, if any (see `LegOrder`).
   */
  readonly order?: LegOrder;
  /**
   * Wraps every stage, leg or step, by its name: a tracing span, say
   * (`(stage, fn) => tracer.span("search." + stage, fn)`). It must call `fn`
   * once and return what `fn` resolves to; the cut happens inside `fn`.
   */
  readonly around?: StageWrapper;
  /**
   * Aborts the run. Already aborted: refused before any stage runs. Aborted
   * mid-run: no further stage starts, the stages already running get the
   * signal (as their last argument) and the run rejects with the signal's
   * reason once they settle. The run never answers while a stage it started
   * still runs on the caller's Sql.
   */
  readonly signal?: AbortSignal;
}

/** A per-stage wrapper (`RunLegsOptions.around`). */
export type StageWrapper = <T>(stage: string, fn: () => Promise<T>) => Promise<T>;

/** A name JavaScript would move ahead of the others in a record, losing declared order. */
export const INTEGER_KEY = /^(0|[1-9]\d*)$/;

const isStep = <Ctx>(s: Stage<Ctx>): s is StepStrategy<Ctx> => "step" in s;

type StageAnswer = LegAnswer<unknown, LegSide> | null;
type StageRun = () => Promise<StageAnswer>;

/** Every stage settles before this answers or throws: none still runs on the caller's Sql. */
async function runConcurrent(runs: readonly StageRun[], signal?: AbortSignal) {
  const settled = await Promise.allSettled(runs.map((run) => run()));
  signal?.throwIfAborted();
  return settled.map((r) => {
    if (r.status === "rejected") throw r.reason;
    return r.value;
  });
}

async function runSerial(runs: readonly StageRun[], signal?: AbortSignal) {
  const results: StageAnswer[] = [];
  for (const run of runs) {
    try {
      results.push(await run());
    } catch (e) {
      // A stage that failed because of the abort: the run rejects with its reason.
      // ponytail: a stage's own failure after the abort is dropped too; log it here if an aborted run ever hides one that mattered
      signal?.throwIfAborted();
      throw e;
    }
    signal?.throwIfAborted();
  }
  return results;
}

/**
 * Runs `stages` in their declared order (`serial`) or all at once
 * (`concurrent`, legs only). Stage names must not look like integers: the
 * record's key order is the run order, and JavaScript moves integer keys first.
 */
export async function runLegs<Ctx, L extends Readonly<Record<string, Stage<Ctx>>>>(
  ctx: Ctx,
  stages: L,
  opts: RunLegsOptions,
): Promise<LegAnswers<L>> {
  const order = opts.order ?? "serial";
  const take = opts.limit + 1;
  // cutLeg's own check, before any statement runs.
  cutLeg([], opts.limit);
  const entries = Object.entries(stages);
  for (const [name, stage] of entries) {
    if (INTEGER_KEY.test(name)) {
      throw new Error(`rootstock runLegs: stage name "${name}" looks like an integer`);
    }
    if (order === "concurrent" && isStep(stage)) {
      throw new Error(`rootstock runLegs: step "${name}" needs serial order`);
    }
  }
  const { around, signal } = opts;
  signal?.throwIfAborted();
  const runStage = async (stage: Stage<Ctx>): Promise<StageAnswer> => {
    // Checked here, not only between stages: a wrapper may await before it calls `fn`.
    signal?.throwIfAborted();
    if (isStep(stage)) {
      await stage.step(ctx, signal);
      return null;
    }
    const r = await stage.run(ctx, take, signal);
    if (r === null) return null;
    const cut = cutLeg(r.rows, opts.limit);
    return { items: cut.items, truncated: cut.truncated, side: r.side };
  };
  // Async, so a wrapper that throws at once rejects its stage and never skips the settle.
  const runs = entries.map(
    ([name, stage]): StageRun =>
      around ? async () => around(name, () => runStage(stage)) : () => runStage(stage),
  );
  const results = await (order === "concurrent" ? runConcurrent : runSerial)(runs, signal);
  const answers: Record<string, LegAnswer<unknown, LegSide>> = {};
  entries.forEach(([name], i) => {
    const a = results[i];
    if (a) answers[name] = a;
  });
  return answers as LegAnswers<L>;
}

/** What `prepare` hands the legs: the context and the limit each leg is cut to. */
export interface Prepared<Ctx> {
  readonly ctx: Ctx;
  readonly limit: number;
}

/** A search built from strategies: `prepare` makes the context, `finish` shapes the legs. */
export interface SearchPipeline<In, Ctx, L, Out> {
  /**
   * Guards, filters and shared inputs. An answer that needs no leg (an empty
   * query) is the caller's, before it calls the pipeline. Returns a fresh ctx
   * on every call: a step writes its result there for `finish` to read, so a
   * pipeline built once serves concurrent calls without sharing state.
   */
  readonly prepare: (input: In, signal?: AbortSignal) => Promise<Prepared<Ctx>>;
  readonly legs: L;
  readonly order?: LegOrder;
  /** Wraps every leg and step (see `RunLegsOptions.around`); `prepare` and `finish` are not wrapped. */
  readonly around?: StageWrapper;
  /** Enrichment, coverage and the answer's own field names and order. */
  readonly finish: (ctx: Ctx, legs: LegAnswers<L>, signal?: AbortSignal) => Promise<Out>;
}

/** Per call: `signal` aborts this call (see `RunLegsOptions.signal`); it also reaches `prepare` and `finish`. */
export interface PipelineCall {
  readonly signal?: AbortSignal;
}

export function searchPipeline<In, Ctx, L extends Readonly<Record<string, Stage<Ctx>>>, Out>(
  p: SearchPipeline<In, Ctx, L, Out>,
): (input: In, call?: PipelineCall) => Promise<Out> {
  return async (input, call) => {
    const signal = call?.signal;
    // Refused before prepare, whose statements count as the call's.
    signal?.throwIfAborted();
    const prepared = await p.prepare(input, signal);
    const legs = await runLegs(prepared.ctx, p.legs, {
      limit: prepared.limit,
      ...(p.order ? { order: p.order } : {}),
      ...(p.around ? { around: p.around } : {}),
      ...(signal ? { signal } : {}),
    });
    return p.finish(prepared.ctx, legs, signal);
  };
}
