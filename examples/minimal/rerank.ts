// examples/minimal, opt-in: search's page reordered by one scorer call.
// Not on the day-one checklist (docs/target.md §9), so it sits outside the
// app's size budget: an app adds it when a measurement says it helps.
import { type RerankOutcome, rerank, type Scorer } from "../../src/rerank/index.ts";
import type { Timers } from "../../src/serve/index.ts";
import type { SearchStrategies } from "../../src/tools/index.ts";

const timers: Timers = {
  set: (ms, fn) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

/**
 * Search's `rerank` strategy: register it as
 * `extend: { search: { strategies: rerankSearch(scorer, log) } }`, or pass it
 * to `searchTool` as its strategies. The scorer is `httpReranker` for a
 * locally served cross-encoder, or `jevScorer`. A failed or late scorer
 * keeps the fused order, and that fallback is silent to the caller, so
 * `log` gets every outcome: it is the only sign of a dead scorer. An empty
 * page logs `applied: true, scored: 0`; leave it out of a success rate. A
 * throwing `log` is ignored, so logging never fails a search. The strategy
 * gets no abort signal: `rerank`'s own `timeoutMs` (1,500 ms by default) is
 * what bounds a slow scorer.
 */
export const rerankSearch = (
  scorer: Scorer,
  log: (outcome: RerankOutcome) => void,
): SearchStrategies => ({
  async rerank(query, fused) {
    const r = await rerank(fused, {
      query,
      scorer,
      candidate: (hit) => ({ id: hit.slug, text: hit.passage?.text ?? hit.name }),
      timers,
    });
    try {
      log(r.outcome);
    } catch {
      // The outcome is advice; the reordered (or fused) page is the answer.
    }
    return r.items;
  },
});
