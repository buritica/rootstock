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
 * Search's `rerank` strategy. An app copies this file (it is not a package
 * export) and registers it as
 * `extend: { search: { strategies: { ...own, ...rerankSearch(scorer, log) } } }`,
 * spreading in any strategies of its own, or passes it to `searchTool`. The
 * scorer is `httpReranker` for a locally served cross-encoder, or
 * `jevScorer`.
 *
 * A failed or late scorer keeps the fused order, silently to the caller, so
 * `log` gets every outcome with the search it came from: it is the only sign
 * of a dead scorer. Log `applied: false` at warn, and put `outcome.error`
 * under your logger's error key (pino: `err`) so its message survives. An
 * empty page logs `applied: true, scored: 0`; leave it out of a success rate.
 *
 * Logging never fails a search: a `log` that throws or rejects is handed to
 * `onLogError`, and dropped when there is none. A `candidate` that throws
 * does fail the search, with no outcome, so keep it total if you edit it. The
 * strategy gets no abort signal: `rerank`'s own `timeoutMs` (1,500 ms by
 * default) is what bounds a slow scorer.
 */
export const rerankSearch = (
  scorer: Scorer,
  log: (outcome: RerankOutcome, search: { query: string; size: number }) => void,
  onLogError?: (error: unknown) => void,
): SearchStrategies => {
  const dropped = (error: unknown) => {
    try {
      onLogError?.(error);
    } catch {
      // Nowhere left to report it; the page still goes back.
    }
  };
  return {
    async rerank(query, fused) {
      const r = await rerank(fused, {
        query,
        scorer,
        candidate: (hit) => ({ id: hit.slug, text: hit.passage?.text || hit.name }),
        timers,
      });
      try {
        // Promise.resolve catches an async log's rejection too.
        Promise.resolve(log(r.outcome, { query, size: fused.length })).catch(dropped);
      } catch (error) {
        dropped(error);
      }
      return r.items;
    },
  };
};
