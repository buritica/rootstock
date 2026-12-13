# Document corpora: positions, languages, re-cuts and evals

A transcript, a PDF or a slide deck is an ordinary document: one entity, one
body, the same chunk and vector tables, search and tools. What differs is
opt-in. `examples/corpus` is a whole app built this way: talks in English,
Spanish and Portuguese, each paragraph with the second it starts at.

- **Positions.** Turn on `chunks: { anchors: true }` in the graph spec, and a
  mapping's `chunk` can carry `segments`: spans of the body
  (`charStart`, `charEnd`) with a position in your unit (`start`, `end`:
  seconds into a video, a page). `joinSegments(parts)` builds a body and its
  segments from timed parts. `segmentChunker({ maxChars, maxSpan })` packs
  whole segments into chunks of at most `maxChars` characters and `maxSpan`
  units, and every chunk stores the range its segments cover. Search hits
  carry `passage.anchor`, and `PackDeps.anchorLink` turns it into a deep link
  (`templateLink("{url}&t={start}s")`, `mediaFragmentLink`, `pageLink`).
  A source that resolves its own deep-link format per document can store it
  on the entity (say `attrs.deep_link = "https://…&t={start_s}s"`, or null)
  and set `PackDeps.anchorTemplate: { of: trusted("e.attrs->>'deep_link'"),
  tokens: { start: "start_s", end: "end_s" } }`: each hit is linked with its
  own document's template, and `anchorLink` is the fallback for a document
  without one. Unknown `{tokens}` are left as written.
- **Languages.** Declare each language with its Postgres configuration
  (`{ code: "es", config: "spanish" }`) and turn on `chunks: { language: true }`.
  A mapping's `chunk.lang` stores each chunk's language, and each
  `tsv_<code>` column stems only the chunks of its own language, so a Spanish
  chunk is never stemmed as English. A chunk without a language is stemmed
  in every language, as without the option. Set the language per document,
  not per show or source: mixed sources are common. A language the spec does
  not declare is refused (the record is quarantined): send null for it.
  Segments may carry their own `lang` too (a guest who switches language):
  `segmentChunker` then starts a new chunk where the tag changes, and each
  chunk takes its segments' language over the document's. An untagged segment
  is in the document's language, so tagging only the guest's is enough. A segment code
  the spec does not declare (`"und"`, a language you don't index) is not
  refused: its chunk stores null and is stemmed in every language. A chunk
  whose segments mix declared languages also stores null.
- **Re-cuts.** A chunker's `version` is stamped on its chunks. After a bump,
  `recutChunks(tx, spec, chunker, { limit, input })` re-cuts every live
  entity cut by another version; a chunk whose text did not move keeps its
  vectors, so the next embed pass re-embeds only what changed. Segments are
  not stored, so `input` re-reads them from your source; without it the pass
  refuses a set that was not cut from the stored body alone, rather than cut
  it blind. An entity `input` answers null for stays stale: pass the report's
  `last` back as `after` to go on past it. Run the embed pass right after: until
  then a chunk whose text changed is found by words only, not by its vector.
- **Turning options on later.** The template only makes new tables. In an
  existing graph, first migrate `chunks` to the columns `graphSchemaSql` gives
  for the new spec: `anchors` adds two, `language` adds `lang` and changes every
  `tsv_<code>` expression, so drop and re-add those columns and their indexes.
  Then change the chunker's version and re-cut with `input`: ingest skips
  unchanged records, so nothing else fills the new columns.
- **Evals.** `@buritica/rootstock/eval` reads a question set (each question
  names the records that answer it, `kind/slug` by default, optionally with an
  anchor range; `answerable: false` marks one the corpus should not answer),
  hashes it so the labels can be frozen, and runs tier-1 recall over any search
  function: hit@k, recall@k and MRR, overall and per language. `compareRecall`
  is the A/B between two searches (raw against graph, say); both runs need the
  same set, largest k and anchor tolerance. Read `errors` before a score: a
  search, answer or judge call that threw counts as a miss or a fail. `chatJudge` over
  `openAiChat` grades answers for an answer-level run; a paid judge run is the
  owner's call.

```json
{ "name": "my-set", "questions": [
  { "id": "q1", "lang": "es", "question": "¿Cuánto dura el compost en frío?",
    "expect": [{ "key": "artifact/abono-03", "anchor": { "start": 150, "end": 240 } }] },
  { "id": "q2", "question": "How do I season a cast-iron pan?", "expect": [], "answerable": false } ] }
```

## OpenAI-compatible models

**OpenAI-compatible endpoints are the default format.** `openAiEmbedder` and
`openAiChat` speak `/embeddings` and `/chat/completions`, which llama-server,
vLLM, Ollama's `/v1` and the hosted providers that copy OpenAI's API all
serve. rootstock picks no model: the app names the endpoint, the model and
the vector width, and the bench pins the ones it measures.

```ts
import { openAiEmbedder } from "@buritica/rootstock/llm";

// The graph's dims and the model's width must agree; a wrong-width answer fails the call.
const embedder = openAiEmbedder({
  baseUrl: "http://127.0.0.1:8081/v1", // llama-server --embeddings
  model: "my-embedding-model",
  dims: 1024,
  maxBatch: 64,
  // prefix: "search_document: ",  // for a model trained with task prefixes; a second embedder for queries
});
```

`openAiChat({ baseUrl, model, apiKey? })` answers one completion per call at
temperature 0 unless asked otherwise (`sendTemperature: false` for a model that
refuses one), with `format: "json"` for a JSON object.
Both retry 408, 429, 5xx and transport failures three times
(`OPENAI_DEFAULT_RETRY`, `Retry-After` honoured up to 30 s); pass `retry` to
change it, and every error is scrubbed of the API key.

## Extraction (opt-in, experimental)

`@buritica/rootstock/extract` runs generate, then verify, over due chunks.
`propose` (one model call per chunk) answers claims; each must quote the
chunk's text (spacing and case aside) or it is dropped; `verify` (optional,
a Jev question say) judges the rest; `toOps` says what an accepted claim
writes. Every edge it writes carries its evidence under
`attrs["evidence:<extractor>:<entity>:<idx>"]`: the quote, its offset in the
chunk, the chunk's anchor (a time, for a recording) and the extractor's
version, so a claim several chunks (or extractors) make keeps each one.

An extractor has a `name` and a `version`. The name says what it extracts and
stays the same (`techniques`); two extractors over one graph need two names.
A new prompt or model is a new version: every chunk is due again, and its
claims replace the old version's. Run passes under the app's run lock, since
two at once pay for the same chunks, and give `propose` and `verify` their own
timeouts.

Save `extractionSchemaSql(spec)` as a migration for the per-chunk state. A
chunk is due until it is done for the extractor's version and its current
text; a failure waits `backoffMs` and is tried again, and after
`maxAttempts` the chunk is dead until `redriveExtractions`. Usage of both
models goes onto the run you pass (`meter`, plus `extract_*` counts). When a
chunk's text changes it is due again, and the evidence it no longer gives
comes off its edges; evidence from a chunk that is gone comes off at the start
of the next pass (`lost` in the report). `unsupportedClaimEdges` lists edges
extraction created that are left with none; an edge something else made gets
evidence but is never listed. Archiving a document leaves its evidence where it is.
`extractionCensus` says where a version stands. Turn it on only after an
eval shows the graph beats raw search on your questions.

Before you run it for real:

- **An outage spends attempts.** Every chunk a pass reads while the model is
  down fails once. Keep `limit` small and `backoffMs` long enough to outlast
  one, or stop the run early; `redriveExtractions` brings dead chunks back.
- **State is by position.** A paragraph added at the top, or a chunker bump,
  moves the text of the chunks after it, and each is read (and paid for) again.
- **To retire an extractor**, run one last version whose `propose` answers no
  claims: that takes its evidence back. Deleting or renaming it does not. Do it
  before its edge types leave the vocabulary; after, those edges are left alone.
- **Edges carry their quotes.** `neighborhood` and `contextPack` return edge
  attrs whole, so an edge many chunks support is a long answer.
- **On Bun 1.3**, concurrent queries on one `Bun.SQL` client have stalled a CI
  run. There, use postgres.js or pass `concurrency: 1` (to `runRecall` too).
