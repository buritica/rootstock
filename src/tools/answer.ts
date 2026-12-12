/** The envelope of the pack's own answers. */
import { type Citation, citationsFor } from "../graph/read.ts";
import { type Envelope, shapeCitations, UNTRUSTED_NOTICE, untrusted } from "./envelope.ts";
import type { PackDeps } from "./index.ts";
import { withSourceDates } from "./source-date.ts";

/** The envelope of a pack answer: citations shaped in `entityOrder`, their cut reported in `truncated.citations`. */
export const env = (
  d: PackDeps,
  citations: readonly Citation[],
  entityOrder: readonly string[],
  truncated: Record<string, boolean>,
  fields: string[],
  coverage: Envelope["coverage"] = null,
): Envelope => {
  const shaped = shapeCitations(citations, entityOrder, d.citations);
  return {
    citations: shaped.citations,
    coverage,
    truncated: { ...truncated, citations: shaped.cut },
    untrusted: untrusted(fields, d.notice ?? UNTRUSTED_NOTICE),
  };
};

/** The entities' citations, with their `sourceDate` when the app supplies one. */
export const citationsOf = async (d: PackDeps, ids: readonly string[]) =>
  withSourceDates(d, await citationsFor(d.sql, d.spec, ids));
