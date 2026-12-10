/**
 * Search as a pipeline of strategies (target §6): an app supplies its legs,
 * rootstock runs them, asks each for one row past the limit and cuts it back
 * with `cutLeg`, so every leg's `truncated` is a fact. What each leg ranks,
 * how the lists are combined (or not: fusion is opt-in) and the answer's
 * shape stay with the caller.
 */
import { cutLeg } from "./leg.ts";

/** A ranked list. `null` means the leg did not run: its key is absent from the answer. */
export interface LegStrategy<Ctx, Row, Side> {
  readonly run: (
    ctx: Ctx,
    take: number,
  ) => Promise<{ readonly rows: readonly Row[]; readonly side: Side } | null>;
}

/** A named stage between legs that ranks nothing (an embed call, a count); serial order only. */
export interface StepStrategy<Ctx> {
  readonly step: (ctx: Ctx) => Promise<void>;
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

export type LegOrder = "serial" | "concurrent";

export interface RunLegsOptions {
  /** Each leg is asked for `limit + 1` rows and cut back to `limit`. */
  readonly limit: number;
  /** `serial` (default) runs the stages in declared order, one statement at a time. */
  readonly order?: LegOrder;
}

const INTEGER_KEY = /^(0|[1-9]\d*)$/;

const isStep = <Ctx>(s: Stage<Ctx>): s is StepStrategy<Ctx> => "step" in s;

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
  const runOne = async (stage: Stage<Ctx>) => {
    if (isStep(stage)) {
      await stage.step(ctx);
      return null;
    }
    const r = await stage.run(ctx, take);
    if (r === null) return null;
    const cut = cutLeg(r.rows, opts.limit);
    return { items: cut.items, truncated: cut.truncated, side: r.side };
  };
  const results: (LegAnswer<unknown, LegSide> | null)[] = [];
  if (order === "concurrent") {
    results.push(...(await Promise.all(entries.map(([, s]) => runOne(s)))));
  } else {
    for (const [, s] of entries) results.push(await runOne(s));
  }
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
   * query) is the caller's, before it calls the pipeline.
   */
  readonly prepare: (input: In) => Promise<Prepared<Ctx>>;
  readonly legs: L;
  readonly order?: LegOrder;
  /** Enrichment, coverage and the answer's own field names and order. */
  readonly finish: (ctx: Ctx, legs: LegAnswers<L>) => Promise<Out>;
}

export function searchPipeline<In, Ctx, L extends Readonly<Record<string, Stage<Ctx>>>, Out>(
  p: SearchPipeline<In, Ctx, L, Out>,
): (input: In) => Promise<Out> {
  return async (input) => {
    const prepared = await p.prepare(input);
    const legs = await runLegs(prepared.ctx, p.legs, {
      limit: prepared.limit,
      ...(p.order ? { order: p.order } : {}),
    });
    return p.finish(prepared.ctx, legs);
  };
}
