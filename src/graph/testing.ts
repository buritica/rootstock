/**
 * A deterministic stand-in embedder for tests and examples: each lowercase
 * word (stop words dropped, a crude plural fold) is hashed into one of
 * `dims` buckets, and the counts are L2-normalized. Texts that share words
 * get high cosine similarity; no model, no network, no cost.
 */
import { sha256Hex } from "../hash/index.ts";
import type { Embedder } from "./chunks.ts";

const STOP = new Set(
  "a an and are at be by for from has in is it of on or the to who what when where which with does do".split(
    " ",
  ),
);

export function hashEmbedder(dims: number): Embedder {
  return Object.freeze({
    model: `hash-${dims}`,
    dims,
    async embed(texts: readonly string[]) {
      return texts.map((t) => {
        const v = new Array<number>(dims).fill(0);
        for (const raw of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
          if (STOP.has(raw)) continue;
          const w = raw.length > 3 && raw.endsWith("s") ? raw.slice(0, -1) : raw;
          const b = Number.parseInt(sha256Hex(w).slice(0, 8), 16) % dims;
          v[b] = (v[b] ?? 0) + 1;
        }
        const norm = Math.hypot(...v) || 1;
        return v.map((x) => x / norm);
      });
    },
  });
}
