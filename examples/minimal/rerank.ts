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
 * `log` gets every outcome: it is the only sign of a dead scorer.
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
    log(r.outcome);
    return r.items;
  },
});
