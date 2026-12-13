/** What a claim rests on: finding its quote, and the evidence on the edges it writes. */
import type { Sql, TxSql } from "../db/index.ts";
import type { Anchor } from "../graph/chunkers.ts";
import { type GraphSpec, graphSpec, table } from "../graph/schema.ts";
import type { EntityKey, WriteOp, WriteUnit } from "../graph/write.ts";

/**
 * Where a claim rests: the chunk, its exact quote (and where the quote sits
 * in the chunk), the chunk's anchor, and who proposed and verified it.
 * Stored on every edge the claim writes, under `attrs["evidence:<entity>:<idx>"]`.
 */
export interface Evidence {
  readonly entityId: string;
  readonly idx: number;
  readonly quote: string;
  readonly quoteStart: number;
  readonly anchor: Anchor | null;
  readonly extractor: string;
  readonly verified: boolean;
}

/** Whitespace runs to one space, lowercased: how a quote is found in its chunk. */
function folded(s: string): { text: string; map: number[] } {
  const map: number[] = [];
  let text = "";
  let space = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (/\s/.test(ch)) {
      if (!space && text !== "") {
        text += " ";
        map.push(i);
      }
      space = true;
      continue;
    }
    space = false;
    text += ch.toLowerCase();
    map.push(i);
  }
  return { text: text.trimEnd(), map };
}

/** Where `quote` sits in `text` (spacing and case aside), as a UTF-16 offset, or -1. */
export function findQuote(text: string, quote: string): number {
  const q = folded(quote).text;
  if (q === "") return -1;
  const t = folded(text);
  const at = t.text.indexOf(q);
  return at < 0 ? -1 : (t.map[at] ?? -1);
}

const evidenceKey = (entityId: string, idx: number) => `evidence:${entityId}:${idx}`;

/** Adds the evidence to every relate op, under the chunk's own key, so claims from other chunks keep theirs. */
export function withEvidence(ops: readonly WriteOp[], e: Evidence): WriteOp[] {
  return ops.map((op) =>
    op.op === "relate"
      ? {
          ...op,
          attrsMode: "merge",
          attrs: { ...(op.attrs ?? {}), extracted: true, [evidenceKey(e.entityId, e.idx)]: e },
        }
      : op,
  );
}

/**
 * Takes this chunk's evidence off the edges the pass did not re-assert: a
 * claim the chunk no longer makes stops resting on it. An edge left with no
 * `evidence:` key at all is unsupported (`unsupportedClaimEdges` lists them).
 */
export async function unsetStale(
  tx: TxSql,
  spec: GraphSpec,
  unit: WriteUnit,
  actor: string,
  row: { readonly entity_id: string; readonly idx: number },
  results: readonly { readonly op: string; readonly id: string | null }[],
): Promise<void> {
  const kept = results.filter((r) => r.op === "relate" && r.id).map((r) => r.id as string);
  const key = evidenceKey(row.entity_id, row.idx);
  const E = table(spec, "entities");
  const stale = await tx.unsafe<{
    s_kind: string;
    s_slug: string;
    t_kind: string;
    t_slug: string;
    rel_type: string;
  }>(
    `SELECT s.kind AS s_kind, s.slug AS s_slug, t.kind AS t_kind, t.slug AS t_slug, r.rel_type
       FROM ${table(spec, "relationships")} r
       JOIN ${E} s ON s.id = r.source_id AND s.archived_at IS NULL
       JOIN ${E} t ON t.id = r.target_id AND t.archived_at IS NULL
      WHERE r.archived_at IS NULL AND r.attrs ? $1
        AND NOT (r.id = ANY (SELECT jsonb_array_elements_text($2::text::jsonb)::uuid))`,
    [key, JSON.stringify(kept)],
  );
  if (stale.length === 0) return;
  const ops: WriteOp[] = stale.map((s) => ({
    op: "relate",
    source: { kind: s.s_kind, slug: s.s_slug } satisfies EntityKey,
    target: { kind: s.t_kind, slug: s.t_slug } satisfies EntityKey,
    relType: s.rel_type,
    attrsUnset: [key],
  }));
  await unit.apply(tx, actor, ops);
}

/** Active edges written by extraction that no chunk supports any more. */
export async function unsupportedClaimEdges(
  sql: Sql,
  input: GraphSpec,
  limit = 100,
): Promise<{ id: string; relType: string; sourceId: string; targetId: string }[]> {
  const spec = graphSpec(input);
  const rows = await sql.unsafe<{
    id: string;
    rel_type: string;
    source_id: string;
    target_id: string;
  }>(
    `SELECT id, rel_type, source_id, target_id FROM ${table(spec, "relationships")}
      WHERE archived_at IS NULL AND attrs->>'extracted' = 'true'
        AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(attrs) k WHERE k LIKE 'evidence:%')
      ORDER BY id LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    id: r.id,
    relType: r.rel_type,
    sourceId: r.source_id,
    targetId: r.target_id,
  }));
}
