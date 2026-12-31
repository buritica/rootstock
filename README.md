# rootstock

Shared capabilities for Bun + Postgres knowledge systems: source adapters,
ingestion, chunking, embeddings, retrieval and versioned judgments. Several
systems graft onto one tested root.

Plain TypeScript with no build step. Bun (1.4.4 or later) runs the source directly.

## Install

Pin an exact version from npm:

```sh
bun add --exact @buritica/rootstock
```

The office-document extractor needs its optional peers (`jszip`, `mammoth`,
`unpdf`, 1.x or 2.x); nothing else pulls them in. `chunkedPdfReader` also needs `pdf-lib`,
loaded on its first read, so an app that never calls it need not install it. `serve` needs the MCP SDK server
(`@modelcontextprotocol/server >=2.4.0 <3`) and `zod ^4.5.4`, `tools` the same two; `serve/auth`
also needs `better-auth`, `@better-auth/mcp` and `@better-auth/cimd`, each
`>=1.7.17 <1.8`. All are optional peers, so the app's own copies are the ones
that load; `serve` itself never loads Better Auth. An optional peer that is
installed must still satisfy its range, even in an app that never imports
`serve`: a `better-auth` below 1.7.17 makes the package manager warn. `@better-auth/mcp` depends
on `@better-auth/oauth-provider ^1.7.17`, so that package and
`@better-auth/core` float with each lockfile: pin them in yours and name the
resolved versions when you bump.

Each capability is a subpath export:

```ts
import { runGoldenCli, type GoldenSuite } from "@buritica/rootstock/golden";
```

## Capabilities

Status is the last release that changed the subpath; `next` means changes on
main that are not released yet. `CHANGELOG.md` has what each release changed.

**Stability.** From 1.0 the release line follows semver: a breaking change
bumps the major version. Some pieces stay **experimental** and outside that
promise, because no app runs them yet: `eval`, `extract`, and in `source` the
server half of the push door (`receivePush`, `receiveManifest`) and
`reconcileListing`. These may change in a minor release until an app adopts
them. The holder half, `runHolder`, is under the promise: an app runs it.
Until 1.0, a breaking change bumps the minor version, as before.

| Subpath | Status | What it does |
|---|---|---|
| `golden` | v0.12.0 | Golden snapshots that prove a refactor or extraction changed nothing: canonical JSON, capture/check, a recording `fetch`, seeded vectors and throwaway Postgres |
| `golden/bun-test` | v0.1.0 | Registers golden suites as `bun test` cases |
| `hash` | v0.1.0 | `sha256Hex`, the one content hash |
| `chunking-version` | v0.1.0 | `chunkingParamFingerprint`: a stable fingerprint of chunking parameters, so a corpus can tell which regime made its chunks |
| `normalize` | v0.1.0 | Text normalization as named profiles |
| `slugify` | v0.1.0 | Slugs as named profiles |
| `split` | v0.1.0 | Chunk splitters as named profiles: window and budget packing, long-line slicing, sentence segments, article splits |
| `webhook-verify` | v0.1.0 | Webhook signature and age checks for Slack and Notion requests |
| `office-extract` | v0.22.0 | Text out of PDF, Word, Excel and PowerPoint files, with page offsets; `chunkedPdfReader` reads long scans in page ranges (`pdf-lib` is an optional peer, loaded on first use) |
| `grounding-quote` | v0.1.0 | Checks that a quote in an answer appears in its cited source, as named profiles |
| `retry` | v0.12.0 | `pacedRetry` (backoff, success and exhaustion hooks injected), `retryAfterMs`, `createTokenBucketPacer` and rate-limit-exhaustion predicates |
| `slack` | v0.2.0 | `paginateSlackCursor` for Slack's cursor pagination |
| `db` | v0.19.0 | Transactors over postgres.js, Bun.SQL and drizzle (`withDrizzleTransaction` wraps a transaction the app opened), the client slice, `pgCode`, `connectionLost` and `quoteIdentifier` |
| `migrate` | v0.17.0 | Migration safety: `migrateCli` (`status`, `plan`, `apply --deploy`, `apply --manual`), additive and heavy markers, trackers for drizzle journals and SQL folders, the order check against main, hash checks on applied files, rootstock's own migrations, and `migrationsReader` for readiness |
| `concurrency` | v0.17.0 | `mapWithConcurrency`, `forEachBounded` and the concurrency slice |
| `config` | v0.19.0 | `defineRootstockConfig` composes every slice into one checked config, with built-in invariants and `printRootstockConfig` |
| `lock` | v0.29.0 | A fenced run lock on a dedicated session: acquire, keepalive, `ensureExclusive()` before every write phase, stalled-probe recovery, lock groups; the fence writes only on a backend holding the key, and a `MALFUNCTION` says which answer was wrong (`answerField`) (see "Operating the run lock, work queue and cursors") |
| `queue` | v0.29.0 | A durable work queue (debounced enqueue, `SKIP LOCKED` claims with a claim fence, ack, fail with backoff and dead-letter) and cursor tables |
| `runs` | v0.19.0 | The run record, accounting and micro-dollar cost, quarantine, freshness verdicts, brakes, a windowed budget, a scope guard and a breaker |
| `embed` | v0.19.0 | Embedding bookkeeping: an `embed` config slice per vector table, `stalePredicate` (the one SQL text for which vectors are stale and why), a read-only `census` by reason, guarded writes (`guardedReplaceSet`, `guardedUpsertRow`) that stamp exactly what was embedded and refuse a write whose source moved, run-start guards on the vector column and hash function, and a rewrite ceiling. `embed/conformance` is a DB-backed case kit an app runs against its own tables |
| `llm` | v0.39.0 | One Gemini client for generate and embed: `geminiClient` over a transport (`apiKeyTransport`, the key in a header and scrubbed from every error; `vertexTransport` or `clientTransport` over a request client you authenticate), a `RetryPolicy` as data (attempts, backoff, which failures retry, an optional `Retry-After` cap), a whole-call deadline, and an `onUsage` hook called once per successful call with the token counts. `tryGenerate`/`tryEmbed` return the attempt count instead of throwing. Since v0.22.0: `jevClient` for decision-model questions (`choice`/`score`/`noul`) over an injected AI SDK `evaluate`, with normalized per-question answers. Since v0.31.0: OpenAI-compatible clients, the default wire format for models an app serves itself or rents: `openAiEmbedder({ baseUrl, model, dims })` (an `Embedder` over `/embeddings`, batched, each vector checked for width, an optional task `prefix`) and `openAiChat({ baseUrl, model })` (`/chat/completions`, temperature 0 by default, JSON mode), retried by `OPENAI_DEFAULT_RETRY` unless you give a policy. Since v0.39.0: through `apiKeyTransport`, a refusal whose body breaks or stalls is still `LlmHttpError` with its status and an empty `body`; there and in the OpenAI-compatible clients, `bodyError` has the reason |
| `graph` | v0.31.0 | The target graph layer (`docs/target.md`): the vocabulary, the schema template, chunks and reads (search, with its legs exported as built-in strategies `entityLexicalLeg(spec, lexical?)`, `passageLexicalLeg(spec, lexical?)`, `vectorLeg(spec, embedder, onEmbedError?, { candidates? })` (v0.30.0: nearest first from the embeddings table, so an HNSW index serves it, then the chunk, archive and kind filters; its side and `truncated.vector` say when those filters left the list short) that read the db, query and kinds from the run's ctx (`GraphLegInput`: `{ db, query, kinds?, filter? }`), so a `searchPipeline` built once runs every query, the opt-in pooling leg `graphPoolLeg(spec, { pageKinds, links, lexical?, limits? })` (v0.30.0: the documents linked to the entities a query names), a `filter` predicate on `search` and every leg with `listEntities` and `countMatches` over the same selection (v0.30.0), the `neighborhood` walk, `incidentEdges` cut per edge type with an app rank hook, `contextPack` with an `around` hook), and the write unit (`writeUnit`): every graph write checked against the vocabulary, taken under one sorted set of transaction advisory locks with a bounded wait, compared before it is written, and audited with its undo payload when the audit sink is on. Edge rules, app extensions and a reverse body patch are options. v0.31.0, documents with positions: opt-in chunk columns in the template (`chunks: { anchors, language }`); a mapping's `chunk` may carry `segments` (body spans with a position in the app's unit: seconds, a page) and a `lang` (per segment too); `segmentChunker({ maxChars, maxSpan? })` cuts on segment boundaries and where a segment's language changes; each passage hit then carries its `anchor`, and each chunk is stemmed in its own language only. `recutChunks` re-cuts sets a previous chunker version made, so a chunker bump re-embeds exactly the chunks whose text moved |
| `retrieval` | v0.40.0 | Hybrid search pieces: SQL fragments, lexical builders (`tsquery`, `allThenAny`, `lexicalRanked`), vector builders (`vectorRanked`, `groupByBest`), the BM25 strategy (`bm25Scoped`, `decideBm25`), `bm25Query` builds a top-K BM25 statement for a `lakebase_bm25` index (the `lakebase_text` Postgres extension), with an optional candidate `budget` (a `set local` run first, since the index caps candidates before SQL `limit`), and `reciprocalRankFusion` merges ranked lists whose scores are not comparable. Since v0.28.0, whole-document reads on any table: `documentText` reads a window of a text column by key (characters as Postgres counts them), `pickDocuments` keeps short documents whole and the top N in full within a budget, `pageOf` gives the next offset. Since v0.27.0, search as a pipeline of strategies: `runLegs` runs an app's legs serially or concurrently, each cut with `cutLeg` (limit + 1, so `truncated` is a fact), with steps between legs and typed per-leg sides, and `searchPipeline` wraps it with `prepare` and `finish`. By document (v0.30.0): `perDocument(leg, { doc })` wraps any leg so one document cannot fill its list (it over-fetches, keeps each document's best rows, and says when a full over-fetch may have hidden documents; read `side.incomplete` beside `truncated`, and give a leg's own row cap, such as `hnsw.ef_search`, as `cap`), and `fuseByDocument(lists, { doc, weights })` is reciprocal rank fusion by document, where a document's rank counts documents rather than rows, with each document's best rows across the lists. Since v0.29.0: an `around(stage, fn)` wrapper per stage (tracing spans) and an abort `signal`, refused before any stage when already aborted, passed to every leg and step, and no further stage after it fires. An opt-in entity pooling leg (v0.30.0): `entityPoolLeg` matches pages to the query, pools the documents they link and ranks the pool, every read injected; `pooledLinks` builds the link read over an app's own link tables, capped per page. Over an app's own tables (v0.35.0): `vectorCutLeg` runs the app's vector statement under the pgvector settings it names (`hnsw.ef_search`, iterative scan, scan budget; none by default) in a transaction from the app's ctx, and reports what came back as facts (iterative scan and scan budget need pgvector 0.8; before that the leg throws once the vector library is loaded on the connection, the usual pooled case); `withFallback(leg, { fallback, when })` runs an exact leg when the app's rule says the fast answer may be short (`when` is required for a side without `incomplete`, such as `vectorCutLeg`'s), and its side says `fellBack`, `doubted` and `incomplete`. `bm25Query` needs the `lakebase_text` extension and a `lakebase_bm25` index built after the table is populated. Since v0.40.0: `textsearchRanked`, a BM25 leg over a `pg_textsearch` index (an expression index with a `text_config`; plain-text query, optional `normalize` wrapper naming an app-defined IMMUTABLE function, non-matches dropped; checked on pg_textsearch 1.6.1, PostgreSQL 18) |
| `rerank` | v0.30.0 | `rerank(items, options)` reorders the first `depth` items (default 100) of any ranked list by one injected `Scorer` call, under a deadline on injected timers (default 1,500 ms), and returns the raw scores; all or nothing, so a failed, late, aborted or malformed scorer returns the input unchanged with `outcome.reason` (and the error for `scorer_error` and `bad_scores`). `combine` blends the score with prior rank. `moves(before, after, n)` lists what moved, for an app that reranks in shadow. Opt-in: an app runs it behind its own flag, so it is under the 1.0 promise (see Stability) |
| `rerank/scorers` | v0.31.0 | Scorers for `rerank`: `httpReranker({ fetch, shape: "tei", url })` over a Text Embeddings Inference `/rerank` server (split into batches of 32 by default, TEI's client limit), and `jevScorer({ jev })`, one Jev yes/no relevance question per pair scored by P(yes); an unusable answer, a timeout, a dropped connection or a 5xx is asked once more, a 4xx or 429 is not, and `onRetry` reports each retry (give the client a `retry`; its `timeoutMs` does not apply here). Under the 1.0 promise, like `rerank`. Since v0.31.0: `shape: "documents"`, the `/v1/rerank` shape llama-server, vLLM, Jina and Cohere share |
| `runner` | v0.44.0 | The pull runner (`runPull`: fetch outside the transaction, a batch transaction per batch with its cursor, quarantine, a quota breaker, a run record, a `beforeSettle` hook for work that needs the whole listing), plan mode (`planPull`) and the queue drain (`drainQueue`); since v0.37.0: `resolved` in the report and `batch_committed`, the `runner.resolved` event, one pending-quarantine read per run, and a `cursorOf` that answers `undefined` keeps the stored cursor; since v0.41.0: `cursors: null` for a run with no cursor (none read or written); since v0.42.0: `OwnPullSource` (`commit: "own"`), a source whose `load` commits in its own transactions |
| `source` | v0.44.0 | Sources on the target (`docs/target.md` §4): the connector host (`runConnector`, `planConnector`, since v0.37.0: a `Connector` and a `Loader` with listing safety as one pipeline, sweeps, re-drives and a shared outage breaker; a refused pass fails the run with `ListingRefusedError` and a tripped breaker with `OutageStoppedError`; `docs/connectors.md`; since v0.41.0: `ingestRefs`, given refs or docs from a webhook or push batch as one run with a verdict per record; since v0.42.0: `OwnLoader`, a loader that writes a large record in its own transactions; since v0.44.0, through `runPull`: a batch `Loader`'s run, `ingestRefs` included, stops at a ref whose quarantine row can't be written), `graphLoader` for the target tables, a push door, and listing reconciliation that archives behind a brake; the push door's server half and `reconcileListing` are experimental (see Stability) |
| `source/notion` | v0.45.0 | The Notion connector on the source contract (`docs/target.md` §4): `createNotionClient` (every call a read, paced by your bucket, 429s waited and 5xx retried through `retry`'s envelope; the HTTP call, clock and timeout signal injected), a depth-first block walk that labels Notion AI meeting notes and keeps going past refused or unshared subtrees, `bodyOf`/`bodyWithAnchors` (headings as Markdown lines with their offsets; `markup: "markdown"` adds list, to-do, code, quote and divider markup), visible omission markers by default (`omissions: "silent"` drops them), the property normalizer and readers (`titleOf`, `sourceStatusOf`, `dateOf`, `aiSummaryOf`, `propertiesBody`), and `notionConnector`: one data source listed by last edit from a watermark (`>=`, early stop, oldest first) with records hashed by `contentHashOf`; since v0.45.0: raw reads for an app that keeps its own JSON reading (`queryRaw` with the app's filter and sorts, `fetchPageRaw`, `listChildrenRaw`, `listUsers`, each listing a `NotionRawListing`: non-object entries counted and logged, a `has_more` with no cursor throws, `queryRaw` sets the cursor itself); since v0.38.0: `blocks.transcripts: "skip"` reads a meeting's notes but not its raw transcript (when Notion names the transcript container; a visible-omissions body marks it `TRANSCRIPT_OMITTED_MARKER`), and malformed block or rich-text JSON is skipped or repaired and logged once per page (`notion.blocks_malformed`) while a listing whose `results` is not a list throws; since v0.37.0: `NotionTrashedError`, trashed rows reported as `gone`, `complete` only for a listing from no cursor with no malformed rows, and `classify`, `confirm` and `refOf` |
| `source/drive` | v0.37.0 | The Google Drive connector on the source contract (`docs/target.md` §4): `createDriveClient` (every call a read, paced by your bucket, throttles waited and 5xx, timeouts and resets retried through `retry`'s envelope; the transport injected, `fetchTransport` or an app's own), a breadth-first folder walk with exclusions and skips that throws rather than report a partial listing, content for Google-native exports, plain text, PDF and OOXML (the extractor injected, `office-extract`'s functions) and model reads of text-less scans and figures (`vertexReader`; `pacedModelClient`, since v0.25.0, paces every model call through one bucket, waits out 429s and retries 5xx and timeouts, so a chunked scan no longer dies on one throttle), refusing a body over its caps rather than truncating it; Docs heading anchors and page ranges for parts (`anchoredPartUrls`, `partPageRanges`), and `driveConnector`: every file under its roots as one complete listing, hashed by `contentHashOf`; with `stamps` (v0.29.0, opt-in: a `DriveStampStore` the app keeps) a file that lists as it did at its last settled fetch carries that fetch's hash on its ref, so the runner counts it `unchanged` without downloading it, text-less scans (`scanTextless`) included; since v0.37.0: a root that lists no files makes the listing not complete (it was counted as excluded) |
| `source/slack` | v0.35.0 | Slack on the source contract's building blocks (`docs/target.md` §4): `createSlackClient` (every call a read, paced by your bucket, a 429 or an `ok:false ratelimited` waited as long as Slack asks, 5xx and dropped connections retried through `retry`'s envelope, `ok:false` and 4xx refused at once as `SlackApiError` (with Slack's error word as `code`, and `needed` when Slack names one) unless its word is on your `transientErrors`; the HTTP call, sleeper and timeout signal injected; `call`, `paginate`, `download` of a `url_private`, `fetchMessages` with thread fan-out, `canvasIds`, `canvasMeta`, `userNames`), `toMessage` (noise denylist, placeholders for threaded roots, NUL stripped, bad ts dropped, `dropAppIds`), `composeDayDigests` (one digest per channel per UTC day, ts floored, replies under the root's day, orphans labelled, speaker lines unforgeable; `blockSeparator`, `paragraphs` and `blankLines` are yours, and every day carries its blocks for an app that packs parts), `renderCanvasBody` (canvas markup to Markdown, closed vocabulary, loud on the unknown), `readSlackFile` (which shared files to read and the message they cite) and `readSlackEvent` (a verified Events API body to a channel-day or file pointer, never text) |
| `source/push` | v0.24.0 | The holder's half of the push door, for a process that reads a source only it can reach: `createPushClient` (`pushRecords`, `pushManifest` with `emptied` and extra listing fields; the HTTP call and timeout signal injected; loads nothing else, so a holder whose own state is not Postgres can use it). It never throws: a failure is `unknown` (timed out, probably landed), `unreachable`, `refused` (with the app's status), `invalid` (a 2xx of the wrong shape) or `rejected` (over the ceilings, before sending). `batchRecords` splits a list inside the ceilings. `runHolder` (v0.43.0) runs a connector on the holder's side: manifest first, then only what the app lacks, with the hash and verdict per record in the holder's own `HolderState` (`memoryHolderState` for a small source); see `docs/connectors.md`, "A source only a holder can reach" |
| `serve` | v0.34.0 | An MCP server behind one `handle(req)`: `createMcpService` runs auth, Host/Origin checks, body limits, the refusal and serving buckets and a deadline in front of the SDK's entry, with every response byte that differs between servers named in a profile; one `registerTool` seam checks scopes, charges the per-tool buckets, concurrency groups and turn budget, and records every call; `installSeams` does the same for a stdio server; liveness, cached readiness probes and a draining shutdown; `serveSlice` for config; `instructions` (v0.30.0), the server's MCP instructions, size-checked and returned to clients of both protocol eras; v0.33.0: a default-deny gate on every request but `tools/call`, so resources, prompts and skills reach only callers holding the scope `ToolScopes.resources` (URI prefix) or `ToolScopes.prompts` gives them (listings drop what the caller may not read, a denial answers like a missing entry, reads are recorded, unknown methods refused); skills over MCP (SEP-2640): `loadServeSkills` merges rootstock's and the app's skill folders into one catalog, served through `createMcpService({ skills })`; `cacheHints` (`ttlMs`, always private; `RECOMMENDED_CACHE_HINTS`); `registerFeedbackTool` with a store the app picks; `instructions` functions get the caller; the call record can keep `_meta` audit and trace keys (`keepRequestMeta`); v0.34.0: the spent-budget answer of a structured tool is a normal answer with an empty envelope when its output schema accepts one |
| `serve/auth` | v0.17.0 | `defineAuth`: one Better Auth instance as an MCP OAuth resource server (JWT, the MCP and CIMD plugins, magic link or Google sign-in, listed redirects, its rate limiter always on), the routes `serve` mounts, `verify` for the MCP path and `assertStoreReady` for startup |
| `severity` | v0.29.0 | `eventSeverity(event)` and `ERROR_EVENTS`: the log level of a rootstock event, for a sink that ships to a backend with severities. Loads no package (not the MCP SDK); `serve` and `usage` still re-export both |
| `tools` | v0.33.0 | The default MCP tool pack and its one result envelope (`docs/target.md` §7), with five levels an app extends it at; envelope builders (`shapeCitations`, `untrusted`, `emptyEnvelope`) for tools an app owns (v0.26.0); whole documents (v0.28.0): `read` pages a long body by `offset`, and with `PackDeps.documents` set `search` hands back short results whole and the top N in full within a budget; since v0.29.0, an untrusted path whose top-level key the answer lacks is a violation, and an extra search leg named `citations` is refused; `poolExtraLeg` (v0.30.0) serves the pooling leg, or any leg over `GraphLegInput`, as one of search's extra legs; the answer contract (v0.30.0, opt-in): `answerContract` renders one versioned text on how to answer from the results, and `contractInstructions` serves it as `serve`'s `instructions` to clients that do not declare it; optional `guidance` on an answer and `sourceDate` on a citation (v0.30.0); search paging with a capped count, and filters by surface, date or your own SQL predicate (v0.30.0, opt-in); v0.31.0: `PackDeps.anchorLink` adds a deep `link` to every anchored passage (`mediaFragmentLink`, `pageLink`, `templateLink("{url}&t={start}s")` or your own), and `PackDeps.anchorTemplate` links each hit with its own document's stored template (token names configurable, e.g. `{start_s}`); v0.33.0: `envelopeOutputSchema` and `envelopeResult` give an app's own tools the pack's structured output (same text, plus `structuredContent`), and `packSkillFiles` is rootstock's own skill for the pack, written from the tools it registered |
| `tools/conformance` | v0.26.0 | The envelope conformance kit: `checkEnvelope`, `checkCitations`, `checkExtension`, `runConformance` over an app's registered tools |
| `eval` | v0.31.0 | Experimental (see Stability). The eval kit (`docs/target.md` §8): `parseQuestionSet` (ids, expected record keys with optional anchors, `answerable: false` for a question the corpus should not answer) and `questionSetHash` to freeze it; `runRecall` (tier 1: hit@k, recall@k, MRR, per language, over any search function, no model calls); `compareRecall` for an A/B between two runs; `chatJudge` and `runJudged` for answer-level runs, the judge versioned by rubric and model |
| `extract` | v0.31.0 | Extraction (layer 4b), opt-in and experimental: `extractDue` proposes claims per chunk (an injected `propose`), drops any whose quote is not in the chunk's text, verifies the rest (an optional `verify`, such as a Jev question), and writes them through the write unit with their evidence (quote, its offset, the chunk's anchor, the extractor's name and version) on every edge. Per-chunk state (`extractionSchemaSql`), one row per extractor `name`: due until done for its `version` and the chunk's current text, failed attempts wait `backoffMs`, `maxAttempts` makes a chunk dead until `redriveExtractions`; usage is metered onto the caller's run. `extractionCensus` and `unsupportedClaimEdges` read where it stands |
| `usage` | v0.33.0 | What a tool call cost and who made it: `postgresCallLog` batches call records into a table you name (rootstock's migration creates `rootstock.mcp_calls`) without ever delaying a call and prunes it to the slice's `callLog.retention` (0.14.0), `prometheusToolMetrics` counts handler calls, `createSpendCeiling` keeps a daily per-caller total (tokens or dollars) and refuses past it, `usageWiring` binds pricing (the `runs` price table) and error classes into `serve`; `usageSlice` for config; v0.33.0: `postgresFeedbackStore` writes feedback reports to `rootstock.mcp_feedback` (new migration), never pruned |

More arrive in phases. Phase 1 extractions must be byte-identical: each
consumer adopts a module only where its goldens stay unchanged. Changes that
can alter answers come later, one measured change at a time.

## Goldens in a consumer repo

```ts
// goldens/suites.ts
import type { GoldenSuite } from "@buritica/rootstock/golden";
import { chunkText } from "../src/chunk.ts";
import fixture from "./fixtures/chunk/basic.json";

export const suites: GoldenSuite[] = [
  {
    capability: "chunk.split",
    profile: "myrepo-v1",
    cases: [{ id: "basic", input: fixture, run: () => chunkText(fixture.text) }],
  },
];
```

```ts
// goldens/capture.ts — `bun goldens/capture.ts capture|check`
import { runGoldenCli } from "@buritica/rootstock/golden";
import { suites } from "./suites.ts";

process.exit(await runGoldenCli(suites, { dir: "goldens/data", repo: "myrepo" }));
```

```ts
// goldens/goldens.test.ts
import { registerGoldenTests } from "@buritica/rootstock/golden/bun-test";
import { suites } from "./suites.ts";

registerGoldenTests(suites, { dir: "goldens/data" });
```

`capture` refuses to run when `src/` differs from the merge-base with
`origin/main`, so goldens always record the unmodified behavior.

## Operating the run lock, work queue and cursors

The `lock` and `queue` subpaths (0.6.0) add three tables in the `rootstock`
schema: `run_locks`, `work_queue` and `cursors`. The notes below are what an
operator needs before turning them on.

### Grants

The migrations create the tables as the role that runs them. When the
application connects as a different role, grant it:

- `USAGE` on schema `rootstock`;
- `SELECT`, `INSERT`, `UPDATE` on `rootstock.run_locks`;
- `SELECT`, `INSERT`, `UPDATE`, `DELETE` on `rootstock.work_queue`;
- `SELECT`, `INSERT`, `UPDATE` on `rootstock.cursors`.

Without them the lock refuses `UNFENCED` (the fence cannot write its row) and
the queue and cursor calls fail with the driver's permission error.

**Run record.** The `runs` subpath (0.8.0) adds two more tables, `runs` and
`quarantine`, owned by the migrating role like the others. When the writers
connect as another role, grant it `SELECT`, `INSERT`, `UPDATE`, `DELETE` on
`rootstock.runs` and `rootstock.quarantine` (or on your own quarantine table,
when you pass one). 0.8.0 also adds two columns to `work_queue`,
`version bigint NOT NULL DEFAULT 0` and `claim_token uuid`; a consumer that
passes its own queue table adds the same two columns, with the same types and
default, in its own additive migration applied before the 0.8.0 code serves.
Start that migration with `SET lock_timeout = '5s';`: the `ALTER TABLE` needs
an exclusive lock for a moment, and without a timeout it queues behind any
open reader of a busy queue table and stalls every queue statement behind it.
Existing table grants on `work_queue` cover the new columns. Altering
`work_queue` needs the migrating role to **own** it (creating tables needed
only `CREATE` on the schema): check `SELECT tableowner FROM pg_tables WHERE
schemaname = 'rootstock'` before the first 0.8.0 deploy. A role that only
reads run history (dashboards, freshness checks) needs `SELECT` on
`rootstock.runs`.

### Rolling back

Rolling a consumer back to 0.5.x after 0.6.0 migrated its database leaves
applied migrations that release has no files for: `migrate status` reads the
database as ahead (so a drift monitor pages) and `apply --manual` refuses
until the consumer is on 0.6.0 again. A deploy's `apply --deploy` still goes
through. Fix forward with a release, not by reverting the migrations.

The same holds for any pre-0.8 release after 0.8.0 migrated a database: three
files read as ahead, `apply --deploy` goes through, `status` and `apply
--manual` stay red until the consumer is on 0.8.x again. A pre-0.8 image
ignores the new tables and columns (a claim token it leaves on a released row
is overwritten by the next 0.8 claim). Once 0.8.0 migrated a database, fix
forward on 0.8.x only: an older line can never ship a migration there.

### Run lock

- **Use a direct endpoint.** The lock client must be a dedicated connection
  to a direct (non-pooled) Postgres endpoint. Through a transaction pooler,
  the advisory lock and its fencing row can land on backends other runs
  share, so a lock can be shared or stranded and the lock cannot tell.
- **Bounded waits.** Every statement the gate sends (the ownership probe and
  each recovery claim) is bounded by `probeStallSeconds`. A probe that does
  not answer in time (a silently dropped socket, a stalled server) spends one
  of `maxRecoveries`:
  1. The lock closes the stalled session (bounded by `endTimeoutSeconds` plus
     one second), opens a fresh one, emits `lock.session_replaced`, and
     claims there. The keepalive stands down until the recovery ends.
  2. If the claim reads the lock held and the fencing row still names this
     run, the holder is most likely the run's own stalled backend: a
     black-holed connection's backend lives as long as the server's TCP
     keepalive allows. The lock ends it with `pg_terminate_backend`, only
     while `pg_locks` shows that backend (the pid the run last held the lock
     on) holding this name while the fencing row still names this run, and
     emits `lock.stalled_backend_terminated`. The
     lock role needs the privilege to end its own backends, which a role has
     by default; without it the lock emits `lock.terminate_failed` and only
     waits. If `pg_locks` shows another backend holding it, the recovery
     refuses at once and that backend is left alone.
  3. The claim is retried every `wait.pollIntervalMs` (at least 100 ms, and
     even without `opts.wait`) for up to `probeStallSeconds` more.

  A recovery that fails or stalls makes the gate throw `UNVERIFIABLE`, and
  every later gate rethrows it; when the run's own backend outlived the poll,
  `lock.recovery_refused` carries its pid as `stalledPid`. A gate call can
  now block for up to about six `probeStallSeconds` plus `endTimeoutSeconds`
  (probe, close, a claim and its retry, the terminate, the poll window and
  its last claim); 0.6.0 refused after one. A waited acquire bounds its
  try-lock and fence by what is left of the wait (never less than
  `probeStallSeconds`) and by its signal. `release()` bounds its unlock by
  `endTimeoutSeconds` and frees the in-process turn before closing, so a
  close that hangs never holds the next waiter (the database lock does,
  until that session ends).
- **Block mode (0.8.0).** `wait: { mode: "block" }` waits in
  `pg_advisory_lock` with `lock_timeout` set to what is left of the wait, and
  `client_connection_check_interval` set to `wait.block.checkIntervalMs`, then
  restores both before fencing. An abort ends the waiting session with
  `destroy()` (or `close()` when the session has none), so the server drops
  the waiter instead of granting it later; a grant that races the abort is
  unlocked at once and refused `ABANDONED`. The connection check works only
  on a Linux server: elsewhere the server refuses it, the lock waits without
  it and emits `lock.connection_check_unavailable` once per wait, and a
  waiter whose client vanished stays queued until `lock_timeout`. A
  role-level `statement_timeout` shorter than the wait ends the wait as an
  error, not `HELD`. A session wrapper that spreads a shipped session and
  overrides only `close` is skipped on abort: wrap `destroy` too. Block
  mode needs PostgreSQL 14 or later. On a server that refuses the connection
  check, `lock.connection_check_unavailable` fires on every block wait; that
  is expected there. An abort that lands while the session is still opening
  or setting up is honoured once that step returns (bounded by
  `probeStallSeconds`), not at once. Both drivers are prompt on every
  supported Bun.
- **The fence writes only while it holds the key (v0.29.0).** The fencing
  row is written in one statement guarded by `pg_locks`: a session that lost
  the advisory key between its try-lock and its fence (a reconnect, a pool)
  writes nothing, so it cannot overwrite the row of the run that took the
  lock in that gap. The acquire refuses `CONN` as before.
- **`MALFUNCTION` names its column (v0.29.0).** `answerField` (also in
  `details`) is `locked` when the lock statement's `locked` was not a
  boolean, and `pid` when `locked` was true but the backend pid was
  unreadable. `answer` holds that column's raw value in both cases, as
  before.
- **`open` must make a new client each call.** It runs once for the acquire
  and once more for each stalled-probe recovery, which closes the session it
  replaces. An `open` that wraps one shared client makes that recovery claim
  on a closed client, and the gate refuses `UNVERIFIABLE`.
- **Events carry the raw driver error.** The `error` field of a lock event is
  the error the driver threw, unchanged. Some drivers put the server's
  `host:port` in its message, so scrub it before shipping events somewhere
  that should not see it.

### Work queue

- **Events mean the statement succeeded, not that it committed.** Called
  inside a caller's transaction, a queue call runs in a savepoint and emits
  its event when the statement returns. If the caller's transaction later
  rolls back, the event still fired for a change that never landed.
- **`"contended"` means retry.** `enqueue` returns `"contended"` when another
  writer held the row past `enqueueLockTimeoutMs`. Nothing was written, so
  the caller retries (or drops the event knowingly).
- **A contended ack leaves the row claimed.** `ack`, `fail` and
  `extendClaim` (0.8.0) wait at most `ackLockTimeoutMs` for the row; past
  that they emit `queue.ack_contended` and rethrow the 55P03. The row stays
  claimed and is reclaimed when the claim expires, with an attempt charged.
- **Present the claim.** `ack`, `fail` and `extendClaim` take the `claim`
  the row came back with from `claim`; a stale holder whose row was
  reclaimed matches nothing and gets `missing`. `extendClaim` answering
  `"changed"` means new work arrived since the claim: the claim is still
  extended (0.11.0), so keep going, and the ack releases the row for its
  next run instead of deleting it. `queue.claim_extended` carries
  `changed: boolean` (0.11.0). `ack` deletes only when the row's version
  still equals the claim's; no wall-clock reading takes part (v0.29.0). Every
  writer of the table must run rootstock 0.8.0 or later, or new work never
  bumps the version and is not seen, and the ack deletes it.
- **An enqueue on a dead key is parked.** When the key is dead-lettered, the
  enqueue coalesces into the dead row and reports `queue.enqueued` with
  `result: "on_dead"`. Nothing claims it until someone calls `retryDead`, so
  alert on that event.
- **Alert on a missing `queue.drained`.** Every `claim` call emits
  `queue.drained`, even when it claimed nothing. That event is the worker's
  liveness signal: its absence over a few drain intervals means the worker
  stopped.
- **Write cursors under the run lock.** `setCursor` has no compare-and-set:
  two writers race and the last one wins. Hold the run lock for the source
  whose cursor you advance.
- **Import legacy cursors once.** `importCursors(sql, table, [{ name, value }],
  { overwrite? })` writes them in one statement (all or none), keeps a name
  that already has a cursor unless `overwrite: true`, and returns `{ inserted,
  kept, overwritten }`. Entries are checked as `setCursor` checks them, and a
  repeated name refuses, before any I/O.

### Run record

- **`finish` never throws for the database.** It returns `{ written: true }`
  when its row settled, `why: "settled-elsewhere"` when a later run under the
  same lock already settled it as interrupted, and `why: "error"` (with the
  driver's `error`, and `runs.record_failed`) when the write failed. The work
  itself may have succeeded; only the record is lost, and the next run under
  the lock settles the row as interrupted. Alert on `runs.record_failed`.
- **Retries on a lost connection.** When the settle fails with a
  connection error (SQLSTATE class 08, 57P01–57P03, or a driver connection
  error with no SQLSTATE), `finish` retries it up to twice, each after
  `deps.sleep(1000)` (at once when no `sleep` is given). When a retry finds
  no running row, it reads the run's own row back: if the first attempt had
  committed before the connection dropped, the finish counts as written.
  Any other failure, or a third one, is the result: later calls return it
  and send nothing.
- **Events and results carry the raw driver error.** `runs.record_failed`
  and `finish`'s `error` are the driver's error, unchanged. Some drivers put
  the statement's parameters in it (the scope, the reason), and a check
  violation's detail can hold the whole row, so scrub it before shipping it
  somewhere that should not see run data.
- **Start the lock's keepalive for every run.** `startRun` does not start
  it. A running row whose fencing row has not beaten for
  `staleHeartbeatSeconds` reads `interrupted` in `verdictFor`, so a run
  without `lock.startKeepalive()` turns red once it outlives that bound. The
  config holds `staleHeartbeatSeconds` at no less than 6 × the lock's
  `probeStallSeconds` + `endTimeoutSeconds` + 1 + 2 × `heartbeatSeconds` (426
  for 30 s beats, a 60 s stall and a 5 s end timeout), so a run that survives
  a stalled-probe recovery never reads red; the age is read on the database's
  clock. `runs.lockTable` defaults to the lock slice's table.
- **Gate at least once every `staleHeartbeatSeconds` in a long phase.** The
  keepalive never recovers: after a stalled probe or a lost session it beats
  nothing until the next `ensureExclusive()` recovers the lock, so a
  phase that never calls it reads `interrupted` once it outlives the bound.
  Calling it per batch is enough.
- **Two kinds of `interrupted`.** `verdictFor` reads `interrupted` both for a
  settled `interrupted` row and for a row still `running` whose heartbeat
  went stale (its `at` is the last beat). Looking for the second with
  `status = 'interrupted'` finds nothing: look at the job's `running` rows.
  A running row whose fencing row was taken by something that never calls
  `startRun` has no heartbeat to judge and is not counted; only the next
  `startRun` under that lock settles it.
- **A refused run records no buckets.** `finish("refused")` writes NULL
  buckets and `reconciled` even after `account()`; counters, tokens and cost
  are still recorded.

### Pull runner and drain

`@buritica/rootstock/runner` (0.11.0) runs a pull source and drains a queue.

- **`runPull` fetches outside any transaction.** Per batch it reads what is
  stored (`existing`), fetches what changed at most `fetchConcurrency` at a
  time, then opens one transaction for the batch's loads, quarantine rows,
  resolves and cursor. A fetch can take minutes without holding a backend
  idle in a transaction. A pending quarantine row is resolved when a batch
  writes its id or finds it unchanged: `existing` returns the ref's hash (or,
  for a ref without one, the fetched doc's), or `tryRepoint` claims it. An id
  quarantined earlier in the same run is resolved only by a write in a later
  batch; one quarantined in the batch is not resolved by that batch. The
  report's `resolved` counts them (outside `listed`'s balance), and
  `runner.resolved` names them by cause (written or unchanged) after the
  batch commits. The run reads the job's pending ids once before its first
  batch, so it assumes only the run writes the job's quarantine rows while it
  holds the lock: a row the app writes mid-run waits for a later run that
  lists the id again. When even the truncated quarantine row can't be
  written (`runs.record_failed`), the batch rolls back and the run fails
  (`batch`) there, so the cursor never passes a ref with no row (the
  own-commit path already did this). Such a ref stops every run at its
  batch until it fits: an id longer than the cap never does, since even the
  truncated row carries it. Raise the quarantine's `maxPayloadBytes`, or
  keep the ref out of the listing. Each such run fetches and loads the
  batch again before it rolls back, so what `load` pays for outside the
  database is paid again; alert on a job's consecutive failed runs. The
  failure's error and `runs.record_failed` name the ref, and the error
  carries why it was being quarantined. A transient database error on the
  quarantine write stops the batch the same way and clears on the next run.
- **A killed run converges.** The cursor moves with the batch that covers
  it, so a run killed mid-batch leaves that batch uncommitted and the next
  run lists it again. That needs `list(cursorOf(r))` to return every ref
  after `r`: when refs can share a cursor across a batch boundary, `list`
  must be inclusive (equal cursors come back, already-stored ones are
  skipped as unchanged).
- **The lock is the caller's.** Acquire it, start its keepalive, and release
  it after `runPull` returns. The runner gates it before each batch, before
  each fetch, after the fetch pass, before each doc's writes and as the
  batch transaction's last step. A refusal settles `failed` (`lost-lock`)
  with the totals committed so far; inside the transaction it also rolls
  the batch back.
- **A quota trip stops after the ref that tripped it.** With `quota`, a doc
  counts one hit when its load throws what `isQuota` recognises, or when its
  `tryRepoint` or `load` called `ctx.quotaHit()` (even if the load then threw
  something else, or the doc turned out unchanged). A load that resolves
  without calling it clears the count; other throws leave it. At the
  breaker's limit the batch commits through that ref, the cursor lands on
  it, and the run settles `failed` (`quota`), even when that ref was the
  listing's last. Nothing already paid for is rolled back, unless that
  ref's quarantine row can't be written: then the batch rolls back and the
  run fails (`batch`), as above, and the breaker never counts that ref (no
  `runs.breaker_tripped`), so an app that backs off on `quota` won't here.
  `quota: {
  breaker: "<name>", isQuota }` is shorthand for a `make` that builds
  `consecutiveBreaker(name, runs, deps.runs)`; either way each run gets a
  fresh breaker.
- **Work that needs the listing to be over goes in `beforeSettle`.**
  Retracting what a source no longer lists can only run once the listing is
  done. `beforeSettle(ctx)` runs once, after every batch committed and the
  buckets balance, with the lock gated just before and the row still
  `running`. `await ctx.override(flag)` (a brake the operator lifted) writes
  the flag to the running row at once (`Run.recordOverride`), so a run killed
  mid-hook still shows it once settled `interrupted`: call it before the act
  the flag allows, and do not act if it rejects (the row is no longer
  running). `ctx.count(name, n)` and `ctx.meter(...)` land on the row when it
  settles (`counts`, `tokens`); unlike a load's context, a bad call throws,
  and so does a count of the runner's own `fetched` or `repointed`.
  `ctx.reason(text)` gives a run that settles `ok` a row `reason` (what the
  hook declined to do, say); the last call wins, and a failed run keeps its
  failure's reason.
- **The hook is not called on a failed run.** It is called on an empty
  listing, and on an incremental run whose listing started from a cursor:
  `ctx.backfill` flags a window, but only the source knows whether any other
  listing covered everything, so a hook that removes what was not listed
  checks that itself.
- **The hook fences its own writes.** The gate before it does not cover
  them: call `ctx.ensureExclusive()` inside the hook's transaction, just
  before it commits. A refusal settles the run `lost-lock`, even when the
  hook caught it or never awaited it; any other throw settles it
  `before-settle` and is not rethrown. Either way the row's `phase` is
  `before-settle`, and `runner.before_settle_started`/`_finished` (outcome,
  ms, the hook's error) bracket the hook. The hook bounds its own time (one
  that never resolves keeps the row running and the lock held), and the
  context refuses calls after the hook returns.
- **Meter from the load.** `ctx.meter` and `ctx.count` forward to the run
  at once. A refusal from `runs` emits `runner.settle_refused` and never
  fails the load. They are not undone when the batch rolls back. Code deep
  in a load that has no `ctx` reads it with `currentLoadContext()` (set
  around each `load`, `tryRepoint` and `planLoad` call, across their
  awaits), or meters with `meterCurrent(model, input, output, opts?)`, which
  does nothing outside a load or in a plan.
- **`quarantined` counts duplicates too.** A repeat of an id already
  processed in the run counts as quarantined without a quarantine row, so
  the report's `quarantined` can exceed the rows written to the table.
- **A commit that may have landed reads as a rollback.** If the connection
  drops after COMMIT is sent, the runner reports `runner.batch_rolled_back`
  and leaves the batch out of the totals; the next run lists from the stored
  cursor and skips what did land as unchanged.
- **Fold long exclusion lists.** Each `excluded` reason becomes a key of the
  run's `excludedReasons`, so a source with many reasons folds them before
  returning the listing. An empty reason, or one with a NUL, fails the run
  as a `list` failure.
- **Events inside a batch can describe a rollback.** `runs.quarantined`,
  `runs.resolved` and `queue.cursor_written` fire inside the batch
  transaction; when the batch rolls back, `runner.batch_rolled_back` follows.
- **Keep slow calls out of `load`.** `load` runs inside the batch
  transaction, one doc at a time, so a model call there holds the backend
  idle in the transaction for as long as the batch's loads take. Do slow
  work in `fetch` where you can, and size `batchSize` to what the loads
  cost. Fetch errors never count toward the quota breaker: a source's
  `fetch` handles its own API's limits.
- **A killed run's row has no totals.** The buckets, counters and tokens
  reach the row only when the run settles. A run killed after some batches
  committed reads `interrupted` with no buckets and no cost, though its
  rows, quarantine entries (tagged with its `runId`) and paid calls landed.
- **Check `recorded` before trusting the row.** `runner.pull_finished`
  carries `recorded: false` (and the report `finish.written: false`) when
  the settle could not write the run row.
- **`planPull` writes nothing.** It lists, fetches and classifies each ref
  as the run would, batch by batch, and stops before load. A source with
  `planLoad` gets the docs that would load inside a READ ONLY transaction,
  opened after the batch's fetches, that always rolls back. `maxRefs` plans
  only the first refs (`truncated: true`); `cursor.wouldStore` is then the
  cursor after the planned refs, not what a full run would store. A plan's
  source needs no `load` (`PlanSource`). `PULL_BOUNDS` holds the bounds both
  functions accept for `batchSize` and `fetchConcurrency`.
- **`drainQueue` holds one lock per source.** It takes each source's lock
  without waiting (a refusal `isHeld` recognises skips the source; any other
  propagates), claims a batch, and acks or fails each row, with one archival
  cap across the whole drain, a contention brake, an interrupt and a fatal
  stop. Rows left after a cap, an interrupt or a fatal error are failed with
  your `heldClass` text and an attempt charged. Rows left after a jam, and a
  row whose ack or fail was contended, stay claimed until the claim expires
  (`leftClaimed` counts them). A throw from `record.start` ends the source
  as a `queue` failure, its claimed rows likewise left claimed. A lock
  whose teardown throws emits `drain.release_failed` and pages, and no
  later source is drained (`drain.sources_stopped`, reason
  `release-failed`).
  Failing a held row charges it an attempt and its backoff, as a reclaim
  would, so a stop near `maxAttempts` can dead-letter rows no handler saw.
- **A killed drain's record is settled by the next drain that claims rows.**
  `record.start` runs only after a claim returned rows, so an empty drain
  leaves an earlier `running` row as it was.

## Embedding bookkeeping

`@buritica/rootstock/embed` keeps every stored vector stamped with the model
and the hash of the input it was built from, and counts, guards and bounds
re-embedding. It never calls an embedder: the app keeps its own text, model
calls, candidate SELECT and ordering.

- **Declare each vector table in the `embed` slice.** `embedSlice` (or the
  config's `embed` key, whose table schema defaults to `public`) takes the
  table, its key, its stamp columns, an optional set (window or chunk rows
  with an index), the vector column's type and dims, the source the key
  comes from (`from`, `alias`, `key`, `live`), an optional `expectedHash`
  SQL expression, an optional hash-function guard, and a ceiling. The raw SQL
  fields are your code, never input: the parser refuses `;`, `--`, `/*`
  and `$`, and asks each one but `from` to name an alias-qualified column.
  Qualify every column (`e.archived_at`): the writes join the vector table,
  so a bare name can bind to the wrong side. Join tables in `from` with
  explicit `JOIN … ON`, never commas: the statements append
  `LEFT JOIN <table> "v" ON …` to it. `from` must yield at most one row per
  key: a one-to-many join multiplies the census and the set inserts, and
  makes an upsert fail. Put a one-to-many condition in `live` as `EXISTS`.
  `w` and `v` are reserved. `stamps.chunking` is for set tables only.
- **Select candidates with `stalePredicate`.** It returns the LEFT JOIN that
  anchors one vector row per source row, the per-reason conditions
  (`missing`, `hashDrift`, `modelDrift`, `chunkingDrift`, `incomplete`,
  `unstamped`) and their OR. Put them in your own SELECT beside your own
  filters. A NULL expected hash is unknown, never drift.
- **Count before you spend with `census`.** One `REPEATABLE READ, READ ONLY`
  transaction, no lock, no writes: qualifying rows, candidates, each reason,
  the stored rows a rewrite would delete, and the table's rows by model.
  Pass your own filters as `where` and a label as `scope`.
- **Write through the guards.** `guardedUpsertRow` (single-row tables) and
  `guardedReplaceSet` (sets) write only while the source row still
  qualifies and, with an `expression` guard, still hashes to the stamp
  being written, re-evaluated in the write statement. A `priorStamp` guard
  (atomic sets) replaces a set only while its anchor stamp (the index-0
  row's, or the empty-set stamp) is still the one read with the candidate.
  Every atomic write runs in a `READ COMMITTED` transaction that first takes
  a transaction advisory lock on the key, whatever its guard, so concurrent
  atomic writers of one key serialize and a priorStamp loser is refused. `exists` checks liveness only: use
  it where a key's text can never change. A refusal returns `landed: false`
  and a unique violation `conflict: true`; neither throws. A foreign-key
  violation (the source row deleted after the statement's snapshot, as a
  concurrent rechunk does) is a refusal too. With `atomic: false` the
  delete and the insert are two autocommits, so a refused insert leaves the
  delete committed, and two concurrent writers of one key can both insert:
  give such a table a unique index on its key, model and set index (the
  second writer then gets `conflict: true`), or make it `atomic: true`.
- **Refuse a mismatched schema at run start.** `assertVectorColumn` reads the
  column's type and dims from the catalog; `assertHashFunction` checks that
  the hash function carries the model and dims as literals
  (`literalsInBody`), or carries no model and the key includes the model
  column (`modelInKey`). Call them once per run.
- **Bound a rewrite with `rewriteCeiling`.** `take` plans a candidate list
  upfront; `admitter` admits one write at a time for passes that learn what
  rewrites as they go. Over the cap the rest are deferred and stay
  candidates; one candidate alone over the cap refuses. `override: true`
  (only on a table with an `overrideFlag`) takes everything: record it with
  `run.recordOverride(flag)` first.
- **Prove your tables with the kit.** `embedConformanceCases(slice, name,
  fixture)` from `embed/conformance` returns cases to run against a
  throwaway database: stamps written, moved and retired sources refused,
  priorStamp compare-and-swap and race, incomplete sets replaced, the census
  matching the candidates, the column guard. `examples/minimal` runs it on
  the target's `chunk_embeddings` (`defaultEmbedTable` in `graph`).

## Model calls

**OpenAI-compatible endpoints are the default format:** `openAiEmbedder` and
`openAiChat`, in [docs/corpora.md](docs/corpora.md) with the rest of what a
document corpus needs (positions, languages, re-cuts, evals).

`@buritica/rootstock/llm` also sends Gemini `generateContent` and `embedContent`
requests. It picks no policy: the model, the request fields, the timeouts,
the retry policy and what to do with usage are all the caller's, because the
apps that share it retry differently on purpose.

- **Pick a transport.** `apiKeyTransport({ apiKey })` sends the key in the
  `x-goog-api-key` header, never the URL, and scrubs it (and its trimmed
  form) from every error it builds. Its errors are `LlmHttpError` (status,
  scrubbed body, `Retry-After`; when the body could not be read it is empty
  and `bodyError` says why), `LlmTransportError` (no answer, or a 2xx body
  that timed out; `timeout`, `code`, no `cause`) and `LlmResponseError` (any
  other 2xx body it could not read).
  `vertexTransport({ project, client })` and `clientTransport({ url, client })`
  post through a request client you authenticate (a `google-auth-library`
  client fits), and its errors pass through untouched.
- **Describe the retries.** A `RetryPolicy` is `maxRetries`, `backoffMs(n)`
  and `retryable(failure)`, where `classifyFailure` reads a failure as a
  status, a transport failure (timeout or not), a response without the
  expected part, or a deadline. Set `retryAfterCapMs` to honor `Retry-After`
  up to a cap. A per-call `deadlineMs` bounds the whole call, backoffs
  included. Concurrent calls back off independently, so jitter belongs in
  your `backoffMs`.
- **Read usage once.** `onUsage` gets one `LlmUsage` per successful call:
  input (prompt) and output (candidates plus thinking) tokens, the raw
  counts, whether the response reported usage at all, the attempts and the
  latency. A hook that throws fails the call it was metering. An attempt
  that fails `requireText`/`requireValues` was billed but is not metered;
  its `LlmResponseError.body` holds the first 500 characters of the
  scrubbed response, usually including the usage block.
- **Keep what is yours.** Parsing JSON out of a text answer, fences,
  truncation rules and error wording stay in the app. `requireText` and
  `requireValues` (default true) say whether a 2xx without the expected part
  fails the attempt, so a policy can retry it.

### Decision-model calls (Jev)

`jevClient` (same subpath) asks a decision model questions through the AI
SDK's experimental `evaluate`. You inject `evaluate`, the default model slug
and, optionally, `resolveModel(slug)` (called once per attempt, so a key can
be read late and a missing one can throw), so rootstock never imports the SDK.

- **Three question shapes.** `choice(instructions, criteria)`,
  `score(instructions, levels)` and `noul(instructions, criteria?)` (a
  calibrated yes probability; the SDK's `boolean`). `validateJevRequest`
  refuses an empty request, a choice or score with fewer than 2 or more than
  255 options, and a state over `maxStateChars` when you set one.
- **Normalized answers.** Each answer comes back as `choice`, `score` (with
  the clamped `level` and its label), `noul` or `error`. One unusable answer,
  including one the SDK's own validation rejected, costs that question; the
  others stand. `model` is the id that answered; `usage` has tokens, latency
  and the gateway's `marketCost` (null when not reported, never 0); a call
  recovered from the SDK's validation error reports 0 tokens, since that
  error carries no usage.
- **Retries are yours or the SDK's.** Give `retry` (a `RetryPolicy`;
  `isStatusRetryable` retries 429 and 5xx) and the SDK is told `maxRetries: 0`.
  Leave it out and a call's `maxRetries` goes to the SDK (and `onRetry`
  never fires). A failed call rethrows the SDK's own error.
- **Hooks.** `timeoutMs` aborts one `evaluate` call unless the call passes its
  own `abortSignal`; `providerOptions` is sent when set; `around(request,
  call)` wraps the call (record and replay key on the serialized state);
  `onUsage` fires once per successful call, a replayed one included (with
  the recorded usage), so a replaying `around` should mark its own replays.

## Serving an MCP server

`@buritica/rootstock/serve`, `serve/auth` and `usage` (0.12.0) build an MCP
server over HTTP from parts an app wires together. Every tool, host and
address below is made up.

```ts
import { SQL } from "bun";
import {
  createMcpService,
  dbProbe,
  defineToolScopes,
  liveness,
  readiness,
  SERVE_HARDENING,
  type ServeProfile,
  type Limits,
  type ServeSlice,
} from "@buritica/rootstock/serve";
import { checkAuthSecret, defineAuth } from "@buritica/rootstock/serve/auth";
import { postgresCallLog, type UsageSlice, usageWiring } from "@buritica/rootstock/usage";
import * as z from "zod/v4";

declare const sql: SQL; // the app's own client
declare const authPool: unknown; // the pg Pool (or drizzleAdapter) Better Auth reads
declare const PROFILE: ServeProfile; // every request-handling choice, spelled out
declare const s: ServeSlice; // config.serve: the numbers the config golden prints
declare const usage: UsageSlice & { callLog: NonNullable<UsageSlice["callLog"]> }; // config.usage
declare const withBusyText: (g: ServeSlice["limits"]["concurrency"]) => Limits["concurrency"];
declare const withExhaustedText: (t: ServeSlice["limits"]["turnBudget"]) => Limits["turnBudget"];
declare const sendMail: (to: string, url: string) => Promise<void>;
declare const loginPage: () => string;
declare const consentPage: (query: string) => string;

const clock = { now: () => Date.now(), monotonic: () => performance.now() };
const timers = {
  set: (ms: number, fn: () => void) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};
const log = (event: string, fields: Readonly<Record<string, unknown>>) =>
  console.log(JSON.stringify({ event, ...fields }));

const toolScopes = defineToolScopes({
  id: "notes",
  tools: { echo: "mcp:tools" },
  implies: { "mcp:tools": ["mcp:tools"] },
});

const auth = defineAuth({
  baseURL: "https://notes.example.test",
  baseUrlRule: "as-is",
  secret: checkAuthSecret(process.env.AUTH_SECRET),
  database: authPool,
  signIn: {
    kind: "magicLink",
    allow: { kind: "invited" },
    send: sendMail,
    sendLimit: { max: 1, windowMs: 60_000, releaseOnFailure: true },
  },
  registration: { dcr: false },
  clientPrivileges: "unset",
  redirects: { kind: "listed", hosts: ["client.example.test"], loopback: "if-listed" },
  extraScopes: [],
  rateLimit: { window: 60, max: 100, rules: {} },
  ipAddressHeaders: ["cf-connecting-ip"],
  pages: { login: loginPage, consent: consentPage },
  pageHeaders: {},
  authHeaders: {},
  assets: {},
  clock,
  timers,
  log,
});
await auth.assertStoreReady();

// The numbers come from the slice (see "Config prints the numbers" below);
// the wording (`busy`, `exhausted`) stays here. Build `limits` once per
// process: limiter state is keyed on this object.
const profile: ServeProfile = {
  ...PROFILE,
  id: s.id,
  bodyLimit: s.bodyLimit,
  deadlineMs: s.deadlineMs,
  shutdown: s.shutdown,
};
const limits = {
  ...s.limits,
  concurrency: withBusyText(s.limits.concurrency),
  turnBudget: withExhaustedText(s.limits.turnBudget),
};

const callLog = postgresCallLog({
  sql,
  table: usage.callLog.table,
  maxBuffered: usage.callLog.maxBuffered,
  maxBatch: usage.callLog.maxBatch,
  retention: usage.callLog.retention, // null keeps every row
  clock,
  log,
});

const service = createMcpService({
  profile,
  serverInfo: { name: "notes", version: "1.0.0" },
  registerTools(server) {
    server.registerTool(
      "echo",
      { description: "Echo the text back", inputSchema: { text: z.string() } },
      async ({ text }) => ({ content: [{ type: "text", text }] }),
    );
  },
  auth,
  toolScopes,
  limits,
  usage: usageWiring({
    sinks: [callLog],
    keepArgs: true,
    keepOutput: false,
    prices: null,
    spend: null,
    serverSha: process.env.GIT_SHA ?? null,
  }),
  hooks: {},
  clock,
  timers,
  randomId: () => crypto.randomUUID(),
  log,
});

const health = liveness({ fields: { status: "ok" }, headers: {} });
const ready = readiness({
  sha: process.env.GIT_SHA ?? null,
  db: dbProbe(sql),
  probes: {},
  headers: { "content-type": "application/json" },
  timing: s.probes,
  clock,
  timers,
  log,
});

const server = Bun.serve({
  ...SERVE_HARDENING,
  idleTimeout: s.idleTimeout ?? SERVE_HARDENING.idleTimeout,
  async fetch(req, srv) {
    // HTTP/1.0 with no (or a bad) Host leaves a bare path in req.url: URL.parse
    // answers null and handle refuses it, so such a probe gets no /health either.
    const pathname = URL.parse(req.url)?.pathname;
    if (pathname === "/health") return health();
    if (pathname === "/ready") return ready();
    const res = await service.handle(req, { remoteAddress: srv.requestIP(req)?.address });
    return res ?? new Response("Not Found", { status: 404 });
  },
});

process.on("SIGTERM", async () => {
  await service.shutdown({
    signal: "SIGTERM",
    server: { stop: (force) => server.stop(force), pending: () => server.pendingRequests },
    endPool: (s) => sql.close({ timeout: s }),
  });
  process.exit(0);
});
```

- **The profile is the behavior.** `ServeProfile` spells out every choice
  that differs between servers: the SDK entry (JSON transport or the
  stateless handler), which non-POST methods authenticate first, body
  limits per caller kind, the deadline, Host/Origin rules and each refusal's
  exact bytes. Every field is required; nothing defaults, except the
  optional switches added since 0.17.0 (`logRequestId`, `jwksCacheMs`),
  whose absence keeps 0.16.0's behavior.
- **Both entries serve 2026-07-28 clients** (0.17.1). The JSON transport answers a
  2025-era request itself, byte for byte as before, and hands a request
  that claims a later revision (the `MCP-Protocol-Version` header or the
  per-request `_meta` envelope) to the SDK's modern-only handler, with JSON
  answers and the same deadline. Only such a header lets a request skip
  the transport's Accept check; a 2025-era or unparsable body still gets
  the 406.
- **A tool's throw can stay on the server.** `toolThrow: "generic"` answers
  a handler's throw with `{"error":"<tool> failed"}` (`isError: true`), so a
  database driver's message (SQL, parameters) never reaches the client;
  `"message"` sends the error's message, as the SDK does. Either way the
  call record keeps the thrown error's message (and its class, as
  classified) for your sinks; with none, `serve.tool_threw` {tool,
  errorClass, message} logs it. Never rewritten: a result the handler
  returns, rootstock's own refusals (the spend ceiling's included), the
  SDK's output-validation error, and a `ProtocolError` the handler throws,
  whose message reaches the client as written (including one a proxy tool
  rethrows from an upstream MCP server). An `aroundCall` hook
  sees the result the client gets. Added in 0.13.0 (required). Since v0.33.0 a
  resource, prompt, listing or completion callback's throw follows the same
  setting, answering "Internal error"; a read's record keeps the message, and
  a throw nobody records is logged as `serve.request_threw` {method,
  errorClass, message}.
- **A request with no usable URL is refused, not a 500.** Bun hands `fetch`
  a bare path when it cannot build an absolute URL: HTTP/1.0 with no Host,
  or a Host that does not parse (HTTP/1.1 without Host gets Bun's own 400).
  With a `hostCheck` it gets that check's refusal on every path and face,
  before any method answer (the 404 text, or the SDK's 403 for that Host,
  "Missing Host header" when there is none), and
  a throttled `serve.host_refused` (reason `unroutable`); without one, the profile's 404 with the
  refusal bucket charged, even under `passUnknown`. Parse `req.url` in your
  own `fetch` with `URL.parse`, never `new URL`, for the same reason.
- **Server instructions are opt-in and bounded** (v0.30.0). `instructions` (text,
  or a function of the caller's headers) goes out on `initialize` and
  `server/discover`. Clients cut a long one, so more than `maxInstructionBytes`
  (3900) is refused at `createMcpService`; a function that throws or answers
  too much costs the client the text, never the request, and logs
  `serve.instructions_failed` {reason, caller}. `examples/minimal` serves the
  tool pack's answer contract this way; a client whose own prompt holds that
  text sends its version in `x-<prefix>-answer-contract` and gets none.
- **Limits are per process.** Buckets, concurrency groups and turn budgets
  live in memory: N instances allow N times the rate. Build the `Limits`
  object once; a fresh object per request starts every bucket full.
- **Body limits sit under the listener's.** A `bodyLimit` above the
  listener's `maxRequestBodySize` is never reached (Bun refuses first), and
  null means the listener's cap is the only one.
- **A deadline needs the JSON transport.** `deadlineMs` with
  `entry.kind: "handler"` is refused at `createMcpService`; set it to null
  there.
- **No `serve.started` line; a request id only when asked.** The service
  logs no start line, and by default `serve.request` carries no request id,
  because either would move a consumer's existing log goldens.
  `profile.logRequestId: true` (0.17.0) puts `requestId` (the tools'
  `ctx.requestId`, minted as the exchange starts) on the lines that end an
  MCP-path exchange: `serve.request`, `serve.request_failed`,
  `serve.bad_request`, `serve.unauthorized` and `serve.auth_threw`.
  `hooks.requestFields` adds fields of your own.
- **Severity is a lookup, not a field.** Log payloads carry no level.
  `eventSeverity(event)` (from `severity`, v0.29.0, which loads no package;
  also from `serve` or `usage`, 0.17.0) answers `"error"`
  for `ERROR_EVENTS` (a lost answer, record or send: `serve.request_failed`,
  `serve.uncaught`, `serve.auth_threw`, `serve.tool_threw`,
  `serve.request_threw` (v0.33.0),
  `serve.instructions_failed` (v0.30.0),
  `usage.sink_failed`, `usage.call_log_failed`, `usage.call_log_dropped`,
  `usage.call_log_prune_failed`, `usage.spend_record_failed`,
  `usage.spend_write_failed`, `auth.magic_link_send_failed`), `"warn"` for a
  degraded path that lost nothing (a probe failing, a rate limit, a scope
  resolve falling back) and `"info"` otherwise. Call it with rootstock's
  name: an event renamed through `logNames` is not recognized.
- **`resolveScopes` runs after the serving check** (0.17.0): a caller over
  its serving bucket gets the 429 without a resolve.
- **`handle` answers `null` for a path it does not own** when the profile
  sets `passUnknown`; otherwise it answers the profile's 404. Mount
  `liveness` and `readiness` on your own routes, before `handle`.
- **Readiness fails closed.** A gating probe that answers nothing (a
  timeout, a throw, a skip while one is pending) reads `"unreachable"` and
  answers 503, as `db` does; its next answer logs `serve.ready_recovered`
  with `{ probe }`. A non-gating probe that answers nothing is omitted.
  `timing.logRepeatMs` (default 0, every failure logs) throttles a probe's
  failure logs: the first of a streak logs, repeats inside the window are
  counted into the next log's `suppressed`.
- **A migrations field is three calls.** `migrationsReader(transactor,
  config.migrate, sources, { statementTimeoutMs?, okTtlMs?, clock? })`
  (`./migrate`) reads the status through any transactor, optionally in one
  read-only transaction with `SET LOCAL statement_timeout`, optionally
  reusing a ready status for `okTtlMs`; `migrationsProbe` turns it into the
  field. For another database, `probePool({ client: config.client, connect:
  { driver: "bun-sql", open: (o) => new SQL(url, o) }, reader })` opens a
  dedicated client from the `probe` profile and returns `{ read, close }`:

  ```ts
  const auth = probePool({
    client: config.client,
    connect: { driver: "bun-sql", open: (o) => new SQL(authUrl, o) },
    reader: (t) => migrationsProbe(migrationsReader(t, config.migrate, authSources)),
  });
  readiness({ ...rest, probes: { authMigrations: { read: auth.read, gates: true } } });
  ```
- **Every tool goes through one seam.** `registerTools` gets an `McpServer`
  whose `registerTool` checks the caller's scopes against `toolScopes`,
  charges the per-tool bucket, concurrency group and turn budget, and hands
  each call a `currentCall()` handle (`setResultIds`, `meter`,
  `assertWithinSpend`) whose record reaches every sink once the call ends.
  A stdio server builds its own `McpServer` and calls `installSeams`.
- **Resources, prompts and skills need a scope** (v0.33.0). Nothing but a tool
  is served until `defineToolScopes` says who may read it: `resources` maps a
  URI prefix (ending in "/", or a bare scheme) to a scope, the longest prefix
  winning, and `prompts` maps a prompt's name. What a caller may not read is
  missing from every listing and answers like an entry that does not exist.
  An entry no prefix covers is removed and logged once as
  `serve.resource_unscoped`. Completion answers only for a prompt or template
  the caller may use, but the values a completer returns are yours to filter:
  a broad template can complete ids a narrower prefix guards. Skills are files
  under `skill://`:

  ```ts
  const toolScopes = defineToolScopes({
    id: "notes",
    tools: { echo: "mcp:tools", feedback: "mcp:tools" },
    implies: { "mcp:tools": ["mcp:tools"], hr: ["hr"] },
    resources: { "skill://": "mcp:tools", "notes://app/": "mcp:tools", "notes://app/hr/": "hr" },
    prompts: { summarize: "mcp:tools" },
  });
  const skills = await loadServeSkills(
    [packSkillFiles({ prefix: "notes", tools: ["search", "read"] }), appSkillFiles],
    { log },
  );
  createMcpService({
    ...rest,
    toolScopes,
    skills,
    cacheHints: RECOMMENDED_CACHE_HINTS,
    registerTools(server) {
      registerFeedbackTool(server, { store: postgresFeedbackStore({ sql }) });
    },
  });
  ```

  Reads land in the call log beside tool calls (`resource:<name>`,
  `prompt:<name>`, `skills/get`, `resources/directory/read`), so a query that
  counts tool calls must leave those names out. They are not charged to the
  per-tool buckets or the turn budget, and `prometheusToolMetrics` counts tools
  only: watch failing reads in the call log. Apply the `mcp_feedback` migration
  before the deploy that registers the feedback tool, or every report fails.
- **Auth routes are served for you.** With `auth`, the profile's
  `authPrefixes` (the well-known metadata and Better Auth's API, `/jwks`
  unmetered), `/login`, `/consent` and the assets go to the auth layer, and
  `profile.mcpPath` runs `auth.verify`. `profile.jwksCacheMs` (0.17.0,
  default 0, off) keeps the JWKS route's 200 in memory: one read of the
  auth store per TTL, concurrent misses sharing it, a failed read never
  kept, each answer sent with `Cache-Control: public, max-age=<TTL s>`; a
  rotated key reaches verifiers after at most the TTL. `defineAuth`'s own
  verify never fetches `/jwks` from Better Auth 1.7.30 on (it reads the keys
  in process), so the cache serves other verifiers; up to 1.7.29 it keeps a
  fetched JWKS for five minutes, and the `/jwks` endpoint reads the store on
  every hit. `defineAuth`'s `cimdFetch` (0.17.0) replaces
  the CIMD plugin's SSRF-safe fetcher (the default), for tests or a runtime
  with its own network boundary. `credentials` admits static bearer
  tokens ahead of OAuth. A `node:http` server that serves Better Auth itself
  (`toNodeHandler(auth.instance)`) wraps each response with
  `auth.wrapNodeAuthResponse` to get the same headers and 429 log. Better
  Auth's tables are the app's to migrate; `assertStoreReady` refuses to
  start on a store without them.
- **The call log never slows a call.** `postgresCallLog` writes in batches
  from one background writer; a full buffer drops and counts
  (`usage.call_log_dropped`).
- **The call log prunes itself.** Pass the usage slice's
  `callLog.retention` and a `clock` to `postgresCallLog`: with
  `{ keepDays }` the same writer deletes rows older than that, a pass an
  hour, 1,000 rows a step and at most 20 steps a pass. Between two steps it
  writes every row buffered during the first, so a pass costs inserts one
  delete's wait and traffic cannot starve the pass; a burst larger than
  `maxBuffered` during one delete still drops. A pass that stops at the cap
  with rows left makes the next one due a minute later, so turning retention
  on over a large table works the backlog off a pass a minute, never back
  to back (watch autovacuum that first day: freed space is reused, not
  returned to the OS). Processes pruning one table skip each other's locked
  rows. `idle()` drops a pending pass after its step in flight, so shutdown
  waits for one delete at most. `usage.call_log_pruned` {deleted, keepDays,
  steps, ms, more, stopped} logs each pass that deleted rows and the sink's
  first pass always, so a deploy shows retention is wired;
  `usage.call_log_prune_failed` {keepDays, deleted, steps, errorClass,
  failedPasses} logs a refused step, and the next pass waits the hour.
  Put `pruned()` and `pruneFailures()` on your metrics beside `dropped()`
  and `failedBatches()`. A table you name needs a unique `id` and an index
  on `created_at`, or every step scans it. Added in 0.14.0 (required,
  breaking): set `callLog.retention` in the usage slice (`null` keeps
  0.13's behavior, every row) and pass `retention` (plus `clock` when it is
  not null) to `postgresCallLog`; a printed config gains
  `usage.callLog.retention`.
- **Alert on the table, not the process.** `callLogRetentionStatus({ sql,
  table, retention })` reads both ends of `created_at` by the database clock
  and says `overdue` once the oldest row was more than `keepDays` plus
  `RETENTION_SLACK_DAYS` (2, or `slackDays`) old when the newest row over an
  hour old was written. That lag sees every way pruning stops while rows
  still land (refused
  deletes, retention not wired, a sink that never prunes), where a process's
  counters see only their own failures, and a quiet week (no calls, so no
  pass) does not trip it, nor does the first call after one (its row
  waits an hour before it counts, and its pass runs first). A first backlog
  bigger than one pass reads overdue until it clears. When inserts fail
  too the lag freezes; alert on `_failed_batches_total` for that. `renderCallLogMetrics({ prefix, table, counts:
  sink, status })` renders the sink's four counters
  (`<prefix>_call_log_dropped_total`, `_failed_batches_total`,
  `_prune_failures_total`, `_pruned_rows_total`) and, with a status,
  `<prefix>_call_log_retention_overdue` (0 or 1),
  `_retention_lag_seconds`, `_oldest_row_age_seconds` and `_keep_seconds`.
  Alert on `retention_overdue == 1`, so the slack lives in one place. Read
  the status on every scrape beside the counters, not in a cached body; on a
  database error render with `status: null`, so the counters stay, and
  pair the rule with `absent(..._retention_overdue)`. A consumer without
  Prometheus runs the status from a scheduled check instead. Added in
  0.16.0. The
  rootstock migrations behind `usage` (`mcp_calls`, `spend` and, since v0.33.0,
  `mcp_feedback`) are additive and run with rootstock's own (`applyRootstockMigrations`
  or `migrateCli`).
- **The spend ceiling is checked only where you ask.** `createSpendCeiling`
  charges what each call meters; a tool calls `assertWithinSpend()` before
  it spends, and nothing else is ever refused. Two concurrent calls of one
  caller can both pass the check.
- **Shutdown drains, forces, then flushes.** `shutdown` stops the listener
  and waits up to `drainMs` for requests, then force-closes what is left
  (`server.stop(true)` and the SDK entry, each within `forceMs`), then waits
  up to `flushMs` for every sink's `idle()`, the spend charger's `idle()`
  (its writes in flight) and the auth layer's pending sends, then closes the pool within `poolEndTimeoutS`.
- **Config prints the numbers.** `defineRootstockConfig` takes `serve`
  (`serveSlice`: body limits, deadline, idle timeout, shutdown, limits and
  probe timing) and `usage` (`usageSlice`). They print in the config golden
  only when given, and bring built-in invariants: `serve-deadline-idle`
  (when both a deadline and an idle timeout are set), `serve-probe-timeout`,
  and `usage-spend-prices` (for a ceiling in dollars). The slices hold numbers
  only. `createMcpService` never reads a config: the app hands the slice's
  values to it, and nothing checks that the profile and limits it passes
  match the slice it printed. Pass them from the slice, not beside it:

  ```ts
  const s = config.serve!; // the slice your config golden prints
  const profile = { ...PROFILE, id: s.id, bodyLimit: s.bodyLimit, deadlineMs: s.deadlineMs, shutdown: s.shutdown };
  const limits = { ...s.limits, concurrency: withBusyText(s.limits.concurrency), turnBudget: withExhaustedText(s.limits.turnBudget) };
  Bun.serve({ ...SERVE_HARDENING, idleTimeout: s.idleTimeout ?? SERVE_HARDENING.idleTimeout, fetch });
  readiness({ ...rest, timing: s.probes });
  ```
  `withBusyText` and `withExhaustedText` stand for your own wording (`busy`,
  `exhausted`), which the slice does not hold. The slice refuses
  some values the runtime would take but that never work (a fractional
  bucket capacity, a probe timeout under 1 ms).

## Upgrading to 0.17.0

Every new switch is optional and off by default. These change behavior on a
plain bump:

- **Readiness fails closed (D116).** A gating probe that gives no answer
  (timeout, throw, or skipped while a slow read is pending) now reads
  `"unreachable"` and makes `/ready` answer 503. Before, it was left out and
  readiness stayed 200. Non-gating probes are still left out.
- **A drain stops at the first lock-release failure (D118).** After
  `drain.release_failed`, later sources are not drained
  (`drain.sources_stopped`, reason `release-failed`).
- **Migration sources must be in id order (#38).** `validateSources`, and so
  `status`, `apply` and the readiness migrations probe, refuse a filename or
  rootstock tracker whose migrations are not sorted by id
  (`ERR_ROOTSTOCK_MIG_SRC`). `sqlFolder` and `rootstockSource` already sort;
  a hand-built or concatenated list must be sorted.
- **`forEachBounded` drains on an iterable throw (#28).** A throw from the
  iterable's `next()` (or a malformed result) now waits for in-flight items,
  then rejects with that error. Before, it rejected at once while items still
  ran. Arrays never throw from `next()`.
- **OAuth scopes resolve after the serving check.** A request refused by the
  serving bucket no longer calls `resolveScopes`.

New, opt-in: `logRequestId` and `jwksCacheMs` on the serve profile,
`logRepeatMs` on probe timing, `eventSeverity` / `ERROR_EVENTS` for log
sinks, `migrationsReader` and `isMigrationReady` (`migrate`), `probePool`
(`serve`), `cimdFetch` on `defineAuth`, `BeforeSettleContext.reason`,
`currentLoadContext` / `meterCurrent`, `PULL_BOUNDS`, plan-only sources,
`quota: { breaker, isQuota }`, and `importCursors` (`queue`).

## Rules

- Inject dependencies (SQL client, `fetch`, clock, logger). Modules never read
  `process.env` and never open their own connections.
- Test fixtures are synthetic. Consumer data never goes into this repo.
- The capability vocabulary in `src/golden/capabilities.ts` is shared by
  every consumer. Adding an id is additive (a patch release while on 0.x);
  renaming or removing one is breaking.

## License

MIT
