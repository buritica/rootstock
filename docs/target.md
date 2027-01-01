# The rootstock target (v0)

Status: **v0, signed off 2026-12-09** (D150–D156, D158).

This is what a GraphRAG app built on rootstock looks like: the tables it
has, the words it uses, how rows change, how sources arrive, how text is
chunked and searched, and which MCP tools it serves. Every section has code
under `src/` and runs in `examples/minimal` on synthetic data in CI, except
the opt-in Rerank step (§6), which has only its unit tests. An app
keeps only its vocabulary beyond the core, its mappings from source records
to graph writes, its prompts and rules, its policy numbers, its domain tools
and its eval questions.

The layers are the package subpaths `@buritica/rootstock/graph`, `/source`
and `/tools`; connectors sit under `/source`: `/source/notion`,
`/source/drive` and `/source/slack` (§4, Connectors).

## 1. Graph schema

`graphSchemaSql(spec)` prints the migration. An app saves the text once as
its own timestamped, additive migration and applies it with rootstock's
`migrate`; it never regenerates an applied file. A later change to the
template reaches an app as a new migration. The `vector` extension must
already exist (the role that owns extensions creates it).

`spec` = the schema name, the vocabulary (§2), the full-text languages (one
`tsv_<code>` column per language) and the vector width.

| Table | Holds | Key rules |
|---|---|---|
| `entities` | id, slug, kind, name, description, body, attrs, actor, `tsv_<lang>`, created_at, updated_at, archived_at | `(slug, kind)` unique while active; archiving frees the slug. Kind checked against the vocabulary. Full text covers name and description; bodies are searched through chunks |
| `surface_refs` | id, entity_id, surface, native_id, url, content_hash, snapshot_as_of, ingested_at, missing_since, archived_at | `(surface, native_id)` unique while active. `content_hash` is the skip key for both doors. `missing_since` parks a ref a listing no longer shows |
| `relationships` | id, source_id, target_id, rel_type, role, attrs, source_ref_id, actor, created_at, archived_at | `(source, target, rel_type)` unique while active. `role` is a column. `source_ref_id` names the ref that first asserted the edge |
| `audit` | actor, action, entity_id, entity_kind, slug, undo_payload, diff_summary, created_at | `created_at` is `clock_timestamp()`, so rows written by one call keep their order. Action names are `<subject>.<verb>` |
| `proposals` | type, status (open, accepted, rejected), summary, evidence, candidates, actor, decided_by, decided_at | A proposal is a row here, never an entity |
| `chunks` | entity_id, idx, chunking, text, char_start, char_end, chunk_hash, doc_hash, `tsv_<lang>` | Text is stored. `chunking` names the chunker version that cut the set |
| `chunk_embeddings` | entity_id, idx, model, dims, embedding (halfvec), embedded_hash | One row per chunk per model. `embedded_hash` is the hash of the text that was embedded |

Rules:

- **Knowledge rows are archived, not deleted.** Foreign keys between
  entities, refs, edges and audit never cascade. The only hard delete of a
  knowledge row is the `delete` policy of `reconcileEdges` (§3), for an app
  whose edge lifecycle is delete. Derived rows are not knowledge: chunks are
  re-cut when a body changes (§5) and their vectors cascade with them.
  `audit.entity_id` and `relationships.source_ref_id` are `ON DELETE SET
  NULL`, so they never block or follow a delete.
- **Extension tables are the app's.** Claims, ledgers, judgments,
  classifications and extraction state live in the app's own migrations and
  point at these tables.
- **Schema name is a parameter**, so tests run each case in its own schema.

## 2. Core vocabulary

`defineVocabulary({ kinds, edges, surfaces })` returns the core plus the
app's terms. A core term cannot be redefined, a duplicate is refused, every
term needs a written meaning, and `vocabulary.meanings` is the table an
app's config golden prints. Surfaces are the app's alone.

Kinds:

| Kind | Meaning |
|---|---|
| `person` | A human being |
| `org` | An organization or team of people |
| `project` | A bounded undertaking with a goal; nests through `CHILD_OF` |
| `event` | Something that happened, or will, at a time |
| `place` | A location |
| `artifact` | A content-bearing record from a source: document, page, file, message day. It has refs and chunks. Never a workflow object |

Edges (structural = written by code from source data, never by a model; the
write unit refuses a model-written structural edge once it learns who is a
model; not in v0, where an edge rule does not see the actor):

| Edge | Meaning | Role | Structural |
|---|---|---|---|
| `CHILD_OF` | Contained in; acyclic when the app sets `acyclicRule` | optional | no |
| `INVOLVES` | A project or event has a person or org as a party (not an attendee) | optional | no |
| `PARTICIPANT` | A person was present in an event or conversation | optional | yes |
| `AFFILIATED_WITH` | A person belongs to an org; `role` says how when the source states it | optional | no |
| `OWNED_BY` | Owned by a person or org | optional | no |
| `IS_PLACE_FOR` | A place hosts X | optional | no |
| `RELATED_TO` | A generic association no other edge states; never a workflow link | **required between two persons** | no |
| `SUPERSEDED_BY` | Replaced by: a new version, or a merge's survivor | optional | no |
| `ABOUT` | A record or event is about X; many per source (a single-subject rule is the app's writer policy) | optional | yes |
| `DERIVED_FROM` | Provenance: extracted from this record. Optional; never means anything else | optional | yes |

The write unit enforces the role rule. `AFFILIATED_WITH`'s role is optional
because sources state affiliations without one (a structured "Company"
field); a required role would drop those true facts on create. Each meaning was chosen from how the
code that writes the term uses it in the apps that predate this target.

## 3. The write unit

`writeUnit(spec, options).apply(tx, actor, ops)` is the one way graph rows
change. One call is one list of operations inside the caller's transaction,
and one call per transaction:

1. **Check** every op against the vocabulary (kinds, edges, surfaces, a
   role stated blank) before touching the database. A refusal is
   `WriteRefusedError`, and it and `WriteContentionError` carry `opIndex`
   when one op raised them. Refusals that depend on stored rows (an endpoint
   that is not active, a missing role on a new edge, an edge rule) come
   later, from the op itself.
2. **Lock the whole key set** the call touches, deduplicated and sorted, as
   transaction advisory locks in one statement, with `lock_timeout` bounded
   by `lockTimeoutMs`. Entities lock on `[kind, slug]`, refs on
   `["surface:<s>", native_id]`, proposals on `["proposal", type]`. A timeout
   or deadlock is `WriteContentionError`: retry the whole call. The
   transaction must be READ COMMITTED; any other level is refused, because a
   read taken after the lock has to see what the previous holder committed.
   The call sets `lock_timeout` for the transaction, replacing any value the
   caller set; a rolled-back savepoint around the call restores the old one.
   A lock key is two strings; anything else is refused, because the database
   would take no lock for it.
3. **Apply each op in order: read, compare, write only a change.** Every read
   happens with every lock held, so a create needs no `ON CONFLICT` and a
   compare is not a race. A create that still meets a unique violation means
   some writer skipped the lock, and is `WriteContentionError`. An op answers
   `created`, `updated`, `unchanged`, `touched`, `archived` or `unarchived`;
   an edge inside `reconcileEdges` can also be `deleted`, and an extension
   answers `applied` with its own `value`.
4. **One audit row per change** when the sink is on, carrying the prior
   state as `undo_payload`, stamped with the clock at the write so rows in
   one call keep their order. An unchanged op writes nothing, so a re-run of
   an unchanged source leaves no trace.

Operations:

| Op | Does |
|---|---|
| `upsertEntity` | Create or update by `(kind, slug)`. `description` and `body`: undefined keeps, null clears. `attrs` merge in the database by default (keys the call does not name survive, `attrsUnset` removes keys first); `replace` must be asked for. The creating `actor` is never rewritten |
| `updateEntity` | The same update for an entity that must already be active; refused when it is not |
| `addRef` | Create or update a ref by `(surface, native_id)`; repoints it when the entity changed and answers `repointedFrom`; clears `missing_since` |
| `relate` | Create or update one edge; `role` and `attrs` compared (a role the op does not state keeps the stored one; the role rule is asked on create). `sourceRef` is stamped on create and must name an active ref, which an `addRef` earlier in the same call provides |
| `reconcileEdges` | Make one entity's active edges of the named types equal a desired set: the rest go first, by policy (`archive`, or `delete` with the whole row in the undo payload), then the missing ones are related. `edges` in the result lists the retired ones first, then one per desired edge in order |
| `archiveEntity` | Archive, with an optional reason in the audit summary. `unlessActiveRefs` leaves an entity a ref still points at; `id` leaves a different row that has since taken the slug |
| `unarchiveEntity` | Clear the archive stamp on one row named by id; refused when the slug has been taken since |
| `archiveEdge`, `archiveRef` | Archive one edge between two active entities, or un-pair one ref; no active edge or ref answers `unchanged`, an endpoint that is not active is refused |
| `propose` | Open a proposal, or answer the open one with the same type and candidates |

A call is not atomic on its own. An op that is refused or fails leaves the
ops before it written, so any throw from `apply` obliges the caller to roll
back the transaction or the savepoint the call ran in. The handle must be
inside a transaction: on a plain pooled handle the locks would release as
soon as they were taken, and the call is refused.

Options an app sets once:

| Option | Does |
|---|---|
| `audit`, `lockTimeoutMs` | The audit sink on or off; the bound on every lock wait |
| `edgeRules` | A rule per edge type, run with both endpoints locked before a new edge lands (an edge already there is not asked again). A rule that reads beyond the endpoints names a `lockKey` every `relate` and `reconcileEdges` of that type then takes. `acyclicRule` is the shipped one; no rule is on by default |
| `extensions` | The app's own ops (a ledger, a curation step) in the same key set, transaction and audit sink. An extension declares its keys; a core op it runs, or an entity it reads through the unit, outside them is refused |
| `bodyPatch` | Store a reverse patch in the audit row instead of the whole prior body |
| `labels` | The app's own method names in refusals about a row |

`touch` on `upsertEntity`, `updateEntity` and `addRef` writes and audits even
when nothing changed (`touched`): the caller asserts it looked. It is how an
app that always wrote keeps its behaviour while it moves onto the unit, and
dropping it is that app's own measured step.

`acquireLocks(tx, keys, timeoutMs)` with `unit.keysOf(op)` takes the same
keys for a caller that composes several reads and writes in one transaction.
`withDrizzleTransaction` (`db`) runs the unit over a drizzle transaction the
app opened itself.

Not in v0, each a later decision: merge and unmerge, the curation flow over
proposals (accept, reject), and a purge of archived rows. Each is an
extension in the app that has it today.

## 4. Sources

A source is a **connector** (generic: list, fetch one record as text with
its content hash) and a **mapping** (the app's: one record becomes write unit
ops, and optionally the body to chunk). The mapping is pure, and it must
write the record's own ref (`addRef` on the source's surface with the
record's id and content hash): both doors refuse a record whose mapping does
not, because the ref is what the skip and the listing rules read.

`contentHashOf({ title, body, url, updatedAt, meta })` is the content hash:
sha256, lowercase hex, of the UTF-8 bytes of `JSON.stringify` over exactly
the fields a mapping may read, every object's keys sorted by code unit, a
missing title, url or updatedAt as null and a missing meta as `{}`. A change
to any of them is a change; nothing a mapping reads can change behind a
skip. A holder in another language must produce the same bytes.

- **Connector host.** A source is a `Connector` (list, fetch, the cursor of
  a ref, and optional `confirm`, `refOf` and `classify`) and a `Loader` (the
  app's write half: `open(run)` gives a per-run session with `existing`,
  `load`, optional `tryRepoint`, `planLoad` and `settled`; `held` and
  `applyArchival` serve listing safety). `runConnector` runs the two under
  `runPull`. An `OwnLoader` (`commit: "own"`) is the form for a record too large
  for one transaction: its `load` opens its own, clears the stored hash first
  and stores it last (`docs/connectors.md`). A listing **says** what it knows: `complete` (true, or false
  with a reason: a listing from a watermark is not complete; a connector
  whose `canBeComplete` is false that says true fails the run), `present`
  (ids shown but not in the refs, added to theirs), `gone` (ids the source
  says it removed) and `empty: "declared"`. After the last batch, under the
  lock, the host runs listing safety as one ordered pipeline
  (`decideListing`): evidence (`gone`), completeness (nothing archived by
  absence when not complete), decide (grace, then the brake counted in each
  held record's `weight`), confirm (optional, after the brake, only `"gone"`
  survives, a throw counts as unknown; it never lifts the empty refusal,
  only `empty: "declared"` does), all vanished (absence plus evidence
  covering every held id, on incomplete listings too; refused unless allowed
  or declared), then `applyArchival`. A refusal fails the run
  (`ListingRefusedError`) unless the policy says `onRefused: "note"`, and
  still applies `gone` evidence (unless the brake counted it, or, for all
  vanished, unless evidence alone covers every held id); a given
  `onDecision` takes over and the default throw does not happen. An override
  records its flag before it archives. `listMode: "sweep"` lists from no
  cursor and stores none, which is how an incremental source ever archives.
  `redrive` puts the job's pending quarantine ids ahead of a listing that
  has refs (`refOf`; an id it cannot answer for is skipped) without moving
  the cursor; `outageBreaker` counts failures in a row across the runs that
  share it (`classify`: `transient` and `throttled` count, `exhausted` trips
  at once, `gone`, `denied` and `bad-record` are neutral), quarantines the
  rest without a request once tripped, and makes the run skip listing safety
  and fail (`OutageStoppedError`, unless `onOutage` is given) with the
  cursor held, so the skipped refs are listed again next run. A `HashRule`
  names how a hash is made (`fieldsV1`, `bodySha256V1`, or `opaque(name)`
  for a version stamp); the host refuses a loader whose `hashRule` names
  another rule than the connector's. `planConnector` answers the plan and
  listing safety's arithmetic without writing. `ingestRefs` runs given
  refs or docs (a webhook, a push batch) into the same loader as one run
  with a verdict per record, listing nothing. Own-commit loaders and the
  holder side follow (`docs/connectors.md`).
- **Pull door.** `graphLoader({ spec, unit, mapping, surface, ... })` is the
  target-table loader: the stored `content_hash` skips an unchanged record
  before its writes, `load` applies the mapping through the write unit and
  chunks the body in the same savepoint, and `applyArchival` parks, unparks
  and archives refs (and the entities they alone held; trashed or gone rows
  under their own reason). Pass it the connector's rule
  (`hashRule: connector.hashRule`, default `fieldsV1`) and `tx` (without `tx` it has no
  `applyArchival`, so a policy is refused up front); a doc whose
  `externalId` differs from its `nativeId` is quarantined. `graphPullSource`
  is the same loader as a bare `runPull` source for an app that runs the
  runner itself; its `listingSeen(ctx)` answers what the listing said
  (complete and no backfill) for `reconcileListing` in `beforeSettle`.
- **Push door.** For a holder that reads a source the app cannot reach.
  `receivePush` takes records (`id`, `contentHash` from `contentHashOf` over
  the fields as sent, `updatedAt`, `body`, optional title, url and meta),
  checks each record's shape, size and hash before any write, and answers a
  verdict per record in the push's order: `indexed`, `unchanged`, `retry`
  (lock contention or a transient wait such as a timeout; push it again) or
  `error` (the record is bad: malformed, refused, its mapping threw, or the
  database rejects its values). One bad record never fails the batch; each
  writes in its own savepoint. A failure that is the deployment's, not the
  record's (a lost connection, a dead transaction, a schema or privilege the
  code does not match), fails the whole push instead, so the holder backs off
  rather than marking its corpus bad. A mapping that moves a ref to another
  entity retires the entity it left once no ref points at it, unless the same
  mapping still upserts it. A verdict's reason
  is short and never carries database text; `onRecordError` hands the app
  the cause to log.
  `receiveManifest` takes the holder's complete
  listing (with `emptied` for a legitimately empty one), reconciles the
  surface by it, and answers `stale`: the ids whose content the app does not
  hold at that hash, so a holder with no state pushes only those. A manifest
  is the whole surface, never a page: one larger than the app's
  `maxEntries`, or with any malformed entry, is refused whole, since it is
  the one input that archives.
  The holder's half is `@buritica/rootstock/source/push`: `createPushClient`
  posts records and the manifest and never throws. Each failure has a kind
  that says what the holder does next: `unknown` (timed out; the push
  probably landed, so push again, where a landed record answers `unchanged`,
  and re-sending the same complete manifest is idempotent), `unreachable`
  (no answer; back off and retry), `refused` (the app's error status: a 400
  or 413 will not pass on retry, a 401 needs a token, a 503 needs the app
  fixed), `invalid` (a 2xx of the wrong shape) and `rejected` (refused
  locally before any request: over the ceilings, `emptied` with entries, an
  unparseable `baseUrl` or a payload that will not serialize; never retry).
  The client paces nothing and retries nothing; `batchRecords` splits a list
  inside the ceilings. `runHolder` drives it: one pass of a connector on the
  holder's side, manifest first (`docs/connectors.md`, "A source only a
  holder can reach").
- **Connectors.** `@buritica/rootstock/source/notion` is the first:
  `notionConnector` lists one Notion data source by last edit from a
  watermark and fetches each row as a record (body from its blocks, or its
  properties when the blocks are empty; meta carries the properties, the
  parent, mentioned user ids and heading anchors). The client and renderer
  under it are exported on their own for an app whose listing is its own.
  A from-top listing says it is complete; a watermark listing, or one with
  malformed rows, says it is not; trashed rows are reported `gone`.
  `@buritica/rootstock/source/drive` is the second: `driveConnector` lists
  every file under its folder roots (a complete listing, so absence means
  removal, except that a root listing nothing makes it say it is not
  complete) and fetches each file's text, with Doc headings and PDF or
  slide page starts in meta. With `stamps` (opt-in, a store the app keeps)
  it puts a file's last fetched hash on its ref when the file lists as it did
  then, so the runner's skip before fetch (`PullRef.contentHash` against the
  stored hash) counts it `unchanged` without a download; the stored hash
  still decides, so a stale stamp costs a fetch, never a skip. A stamp covers
  the file, not how it is read: clear the store after changing the reader, a
  limit or the extractor.
  `@buritica/rootstock/source/slack` ships Slack's pieces before its
  connector: the Web API client, the message filter, the channel-day
  composer, the canvas renderer, the file reader and the Events API reader
  (a verified body becomes a channel-day or file pointer, never text). A
  channel-day connector on this contract comes with the second app that
  pulls Slack.
- **Pull feeds** (a holder serves an append-only, cursor-paged feed that the
  app pulls: opaque cursor, a lookahead `hasMore`, edits and deletes as their
  own event stream, a bearer token or no endpoint) are a documented pattern
  for a connector, not code.
- **Listing safety, one rule for both doors.** `decideArchival` (pure) and
  `reconcileListing` (applies it): a listing that is not complete archives
  nothing; an empty listing is refused unless declared empty; a record
  absent for less than the grace window is parked and unparked when it
  returns; a pass over the proportional brake is refused whole, never
  narrowed. The example's numbers, a starting point for a new app: refuse
  when archiving more than max(50, 10% of held), no grace. An entity whose
  only ref is archived is archived with it. `reconcileListing` still reads
  "only ref" before the write unit locks; `archiveEntity` with
  `unlessActiveRefs` (§3) is the guard it moves to.

## 5. Chunks and vectors

- A chunker has a `version`; `writeChunks` rewrites an entity's set only
  when the body's hash or the chunker version changed, and then upserts by
  position and drops the tail, so a chunk whose text did not move keeps its
  vectors. The default is `paragraphChunker(maxChars)`; rootstock's older
  splitters need an adapter to the `Chunker` shape (not in v0). A block
  longer than `maxChars` is split at whitespace, so no chunk is too long to
  embed. Both doors skip unchanged records, so a chunker change reaches a
  record through the re-cut pass: `recutChunks` re-cuts every live entity
  whose set another chunker version made, one transaction each; text that
  did not move keeps its vectors and the rest re-embeds on the next pass.
- Positions and languages are opt-in template columns
  (`chunks: { anchors, language }`). A mapping's `chunk` may carry
  `segments` (body spans, each with a `start` and `end` in the app's unit)
  and a `lang`; the set's hash then covers them too. `segmentChunker` cuts on
  segment boundaries within `maxChars` and `maxSpan`; every chunk stores the
  range of the segments it overlaps (`anchor_start`, `anchor_end`), and with
  `language` each `tsv_<code>` stems only its own language's chunks (a chunk
  without one gets every language). A segment may carry its own `lang`: the
  chunker splits where the tag changes, the chunk takes it over the document's,
  and a code the spec does not declare stores null. Segments are not stored: a re-cut of an
  set cut with them re-reads them through `input`, and without one the pass
  refuses a set its stored body alone did not make.
- `embedChunks` embeds chunks that have no vector for the model or whose
  vector was made from other text, for active entities only, calls the model
  outside any transaction, and writes each vector only if the chunk still
  hashes to what was embedded (a refused write, including a chunk deleted
  meanwhile, is counted, and the chunk stays a candidate). A vector of the
  wrong width or with a non-finite value is skipped and counted
  (`badVectors`); the rest of the pass goes on.
- The embedder is injected (`model`, `dims`, `embed`). The default wire
  format is OpenAI's `/embeddings` (`llm`'s `openAiEmbedder`), with the
  model and width the app's. `hashEmbedder` is a deterministic stand-in for
  tests.
- Embedding bookkeeping (ceilings, census, run records) is a separate
  layer; this section is the default table it applies to.

**Extraction (opt-in, `extract`).** Claims are proposed per chunk, kept
only when their quote is in the chunk's text, optionally verified by a
second model, and written through the write unit. Every edge a claim writes
carries its evidence (quote, offset, the chunk's anchor, extractor version)
under a key per extractor and chunk, so a claim several chunks make keeps each
one, and a chunk whose text changed, or that is gone, takes back what it no
longer says. Per-chunk state (one row per extractor: done for a version and a
text hash, failed with a wait, dead until redriven) makes a pass resumable;
usage goes onto the run.

## 6. Reads and search

`search(sql, spec, query, { limit, kinds, embedder, lexical })` runs three
legs and never merges them into one score:

- `entities`: full text on name and description;
- `passages`: full text on chunks, each hit with its passage and offsets;
- `vector`: cosine over chunk vectors made from the chunk's current text
  (when an embedder is given and the query could be embedded). An embedder
  with the wrong width throws; one that fails or answers non-finite numbers
  leaves the search lexical, reports `queryEmbedded: false`, and calls
  `onEmbedError` so the app can log it.

Lexical form: **AND, falling back to OR when AND matches nothing, and the
result says which ran** (`lexicalMode`, `any` = weaker signal). `all` and
`any` can be pinned in `search`'s options (the tool does not expose it);
BM25 is a strategy an app selects where its database supports it. The
result also carries `fused` (reciprocal rank fusion by entity; each hit
carries the best-ranked passage any leg found for it), `truncated` per leg
and `coverage` (active chunks, embedded, whether the query was embedded).

**Search is a pipeline of strategies.** The three legs above are built-in
strategies in `graph`: `entityLexicalLeg(spec, lexical?)`,
`passageLexicalLeg(spec, lexical?)` and `vectorLeg(spec, embedder,
onEmbedError?, { candidates? })` are built from what stays fixed for a
pipeline and read the per-query `db`, `query` and `kinds` from the run's ctx (`GraphLegInput`), so
a pipeline built once with them runs every query. The vector leg takes the
nearest vectors from `chunk_embeddings` alone, so an HNSW index on the
halfvec column serves it, and applies the chunk, archive and kind filters
after that cut. A narrow filter can so leave the list short, index or not:
the side's `incomplete` says it, and `search` reports it as
`truncated.vector`. The remedy is a larger `candidates(take, kinds)` (also on
`SearchOptions` and `PackDeps`; `take * 4` by default, so 44 at a limit of 10)
and an `hnsw.ef_search` at least as high (40 by default, 1,000 at most; set it
on the role or database), or an iterative scan. The side's `asked` and
`returned` say which: fewer returned than asked is the scan. The template ships no vector index; the one this leg can
use is `USING hnsw (embedding halfvec_cosine_ops)`, one per model
(`WHERE model = '...'`) when a table holds two. `search` runs them with
`runLegs` (`retrieval`). An app with its own
tables keeps its own legs and runs them the same way: `runLegs(ctx, stages,
{ limit, order })` asks each leg for `limit + 1` rows and cuts it back with
`cutLeg`, so `truncated` is a fact; a leg that answers `null` did not run and
is absent; a leg's `side` carries what it reports beside its rows
(`LexicalSide` `{ mode }`, the form that ran; `VectorSide` `{ queryEmbedded,
embedError?, incomplete?, asked?, returned? }`, the error when the embed failed, so a pipeline without
`onEmbedError` still sees it); a step (`{ step }`) is a named stage between
legs that ranks nothing (an embed, a count) and hands its result on by
writing to the ctx of this run, never to a variable that outlives the call (a
ctx shared across calls races). `order` is `serial` (default, declared order,
one statement at a time) or `concurrent` (legs only): it waits for every leg
to settle, then throws the first failure in declared order; on a pooled Sql
it can hold one connection per leg at once, and inside a transaction it gains
nothing over serial. A stage name that looks like an integer, a step under
`concurrent` and a bad limit are refused before any statement runs.
`around(stage, fn)` wraps every leg and step by name (a tracing span); it
calls `fn` once and returns its result. `signal` aborts a run: already
aborted, it is refused before any stage; aborted mid-run, no further stage
starts, the running stages get the signal as their last argument (pass it on
to the statement or call), and the run rejects with the signal's reason once
they settle, so it never answers while a stage it started still runs on the
caller's Sql. The built-in graph legs ignore it.
`searchPipeline({ prepare, legs, order, around, finish })` wraps it: `prepare` makes
a fresh context and the limit on every call, `finish` owns enrichment,
coverage and the answer's field names and order; a call's `{ signal }`
reaches `prepare`, the legs and `finish`. Fusion is the default
pack's choice, not the pipeline's: apps that answer lists side by side keep
them unfused.
`perDocument(leg, { doc })` caps any leg at one row (or `perDocument` rows)
per document, so a long document cannot fill a list, and `fuseByDocument`
fuses named lists by document, ranking documents rather than rows. Under
`perDocument`, `truncated: false` can also mean the over-fetch ran out: read
`side.incomplete` with it, and the wrapped leg's own side at `side.inner`. A
leg with a lower cap of its own (`hnsw.ef_search`, 40 by default) must give it
as `cap`, or a short list reads as a full one; a leg that filters after such a
scan needs iterative scans or a higher setting as well. The graph's
`vectorLeg` needs no `cap`: its side says when it ran short. Both are
opt-in pieces for an app's own pipeline; neither changes `search`.

**The entity pooling leg is an opt-in strategy.** No default search runs it.
`entityPoolLeg` (`retrieval`) takes a page spec (which pages match the query,
best first) and a link spec (which documents each page links), pools the
linked documents and ranks the pool: documents that match the query first,
then the linked ones that do not. Its rows are documents only: pages take no
fused slots, and each row names the pages that led to it (`pooledFrom`).
`pooledLinks` builds the link read over an app's own link tables, and
`graphPoolLeg` (`graph`) is the leg over the target tables, with page kinds
and edge types as its two specs. A mention link is derived data: an app keeps
it in its own table or reads it from its existing edges.

**Rerank** (`@buritica/rootstock/rerank`, opt-in, not wired into the pack
yet). `rerank(items, { query, scorer, candidate, depth, timeoutMs, combine,
timers })` reorders the first `depth` items (default 100) of any ranked list
by one injected `Scorer` call over the whole candidate set, and returns the
raw scores beside the list. It reads no table, so it runs on a fused list or
on one leg of an app that never fuses. It is all or nothing: a failed or late
scorer, the caller's abort, or a wrong or non-finite score returns the input
unchanged with the reason (and the error, when the scorer or its scores were
at fault). It rejects only for the caller's bugs: a bad `depth` or
`timeoutMs`, or a `candidate` that throws. It is an ordering by one relevance
number, not a screen: candidate text is untrusted, and injection screening,
drop thresholds and shadow logging (`moves`) stay with the app.
`rerank/scorers` ships `httpReranker` (shape `tei`, a locally served
cross-encoder) and `jevScorer` (one Jev relevance question per pair; size its
`concurrency` with `depth` and `timeoutMs`). Whether it becomes a default is
decided by measurement (rootstock-bench), never by this layer.

```ts
const { items, outcome } = await rerank(fused, {
  query,
  scorer: httpReranker({ fetch, shape: "tei", url, truncate: true }),
  candidate: (hit) => ({ id: hit.slug, text: hit.passage?.text ?? hit.name }),
  timers: { set: (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } },
  signal: request.signal,
});
log("rerank", {
  applied: outcome.applied,
  ms: outcome.ms, // creeping toward timeoutMs is the early warning
  ...(outcome.applied ? { scored: outcome.scored } : { reason: outcome.reason }),
  ...("error" in outcome ? { error: String(outcome.error) } : {}),
});
```

Log both outcomes: falling back is silent to the user, so this line is the
only sign of a revoked key or a dead server. There is no breaker: while a
scorer hangs, every search waits out `timeoutMs`. The pack's own
`SearchStrategies.rerank` step (§7) can call this, but it gets a list already
cut to the search `limit`, so a larger `depth` reaches nothing more there.
`examples/minimal/rerank.ts` wires it that way (`rerankSearch`, passed to
`registerTools` as `extend`), outside the app's day-one size budget since it
is opt-in; `minimal.pg.ts` test 9c runs it against a fake TEI server and a
dead one.

**Builders for an app's own tables** (`@buritica/rootstock/retrieval`). An
app that has not moved onto the target schema still builds its legs from
the same pieces, so the forms above mean one thing everywhere. Each builder
returns a fragment (text with `$n` placeholders and its bound values) that
composes through the `sql` tag and runs on any client (`unsafe(text, params)`,
or `toParts` for a query builder):

| Piece | What it is |
|---|---|
| `tsquery(q, form, { config, normalize, anySpelling })` | `all` is `plainto_tsquery`; `any` ORs the same lexemes. Spellings of `any`: `cast` (default, what `search` runs), `reparse` (re-normalizes each lexeme through `to_tsquery`), and `tsqueryAnyOfLexemes` (one `plainto_tsquery` per lexeme from `lexemesOf`, which keeps a compound word's own AND). They can match differently, so an app names the one its goldens were recorded with. The query text is always bound. |
| `lexicalRanked` | One lexical leg: match on any configuration's tsvector, rank by the best (`ts_rank_cd` by default, or `ts_rank`, with an optional normalization flag), ordered by rank then the app's tiebreak. |
| `allThenAny` | Runs `all`, then `any` only when `all` matched nothing; answers with the form that ran. An app can veto the fallback (a one-word miss is an honest miss) or make it best-effort (a timed-out fallback keeps the empty `all` answer). |
| `vectorRanked`, `vectorLiteral` | One vector leg: cosine over a `vector` or `halfvec` column, ordered by the distance expression itself so an ANN index can serve it (a `tiebreak` after the distance can make the planner skip the index and sort); the score is the distance or `1 - distance`. The literal refuses a non-finite value or a wrong width. |
| `vectorCutLeg`, `VectorSettings`, `VectorCutSide` | A vector leg over an app's own tables: the app writes the statement (a `vectorRanked` cut inside whatever outer statement it needs), the leg runs it under the pgvector settings the app names (`efSearch`, `iterative`, `maxScanTuples`; none by default) as `SET LOCAL` in a transaction the app supplies from its ctx (so it can be the caller's own, where the settings then last for the rest of it), and reports `asked`, `returned` and the settings (a copy holding only the named known keys) as facts. `iterative` and `maxScanTuples` need pgvector 0.8: before that, once the vector library is loaded on the connection (the usual pooled case), `set_config` of `hnsw.iterative_scan` fails (`hnsw` is a reserved prefix) and the leg throws; only on a fresh connection is it a placeholder that changes nothing; `efSearch` works on 0.7. An HNSW scan returns at most `hnsw.ef_search` rows (40) whatever the LIMIT, a filter runs on those, stale (deleted, not yet vacuumed) entries count against ef_search (VACUUM after bulk deletes), and a sort key after the distance hides the index; with `iterative: "relaxed_order"` rows are not strictly nearest first, so the outer statement must order them again. Whether a short list is complete is the app's call: a bare `vectorCutLeg`'s side never says `incomplete`, so search's `truncated` stays false when ef_search cut the list; wrap it in `withFallback` (or map a side with `incomplete`) when the answer must say so. A side type other than `VectorCutSide` needs a `side` mapper. Wrapped in `perDocument`, give the efSearch in force as `cap`. A transaction handle holds one savepoint at a time: two legs sharing one handle (directly or via savepoints) must not run under `runLegs` `order: "concurrent"`; run them serially or give each its own transaction. |
| `withFallback(leg, { fallback, when })` | Runs `fallback` (an exact query, say) with the same take when `when` says the first answer may be short (default: the first side says `incomplete`; `when` is required for any first side without an `incomplete` key: `VectorCutSide`, null, a custom one); its rows replace the first leg's. The side says `fellBack` (the fallback ran and its rows are the answer), `doubted` (`when` said the first answer may be short, whether or not the fallback answered) and `incomplete` (the fallback's own say when it answered, otherwise true when `when` doubted the first answer or the first side says incomplete; `saysIncomplete` and search's `truncated` read it). The rule `returned < take` falls back on every query when efSearch < take (`runLegs` asks for limit + 1; HNSW returns at most ef_search rows) and on every honestly short answer, each paying an exact scan: set efSearch to at least take and watch `fellBack`. The fallback must really be exact: an ORDER BY distance written the obvious way is planned onto the same HNSW index; run it with `SET LOCAL enable_indexscan = off` in its own transaction, or order by an expression the index cannot serve. |
| `groupByBest` | Ranked rows (chunks) collapsed to one entry per owner (document), in the order of each owner's best row, keeping up to N members. |
| `cutLeg`, `Leg` | A leg fetched with `limit + 1`, cut to `limit`, with `truncated`; the leg's shape in the envelope (`items`, `truncated`, and `mode` on a lexical leg). |
| `textsearchRanked`, `TextsearchRankedInput` | One BM25 leg over a `pg_textsearch` index (a `bm25` index over a text expression): `<document> <@> to_bm25query(query, 'index')`, the query bound, `document` written exactly as the index has it so the index scan holds (also under a generic plan), `normalize` applying the index's wrapper to the query, rows that share no term left out; scores are negative, lower is better (the reverse of `lexicalRanked`). Fetch `limit + 1` and cut with `cutLeg`; `tiebreak` names the selected columns (the outer statement sees no `from` alias). A `where` is a post-filter on the ordered index scan, which keeps scoring until the limit is filled or the matches run out (`pg_textsearch` 1.6.1), so by its README a scoped list is short only when fewer rows in the scope match and `truncated` holds with it (rootstock's tests pin the statement only; an app that has not checked this on its own index can add `withFallback`); a partial index keeps a fixed scope cheap. Needs the extension preloaded, created in the database by a superuser or the owner (it is untrusted) and the index built before the code ships; `bm25IndexesFound` cannot see it (an expression index), so a boot probe reads `pg_class`/`pg_am` by name. |
| `bm25Scoped`, `bm25ScopedResult`, `decideBm25`, `bm25IndexesFound` | BM25, a strategy for a database host that ships the extension (D160), never the default: the index's top-K with the app's scope applied on the join after it (inside, the scope only spends the candidate budget), `incomplete` when the scope cut a full top-K short, and the boot decision (use it, fall back where the extension cannot exist, refuse to start where it should exist and does not). |

Legs stay separate lists; fusion (`reciprocalRankFusion`) is its own list
and never replaces them. Moving an app onto a builder changes no answer,
and its goldens prove it. A different default (an app switching `all` to
`all-then-any`, a different `any` spelling, BM25 on) is a measured change of
its own (§8, D148).

Graph reads: `readEntity`; `neighborhood` (both directions, depth 1 or 2:
the first `maxNodes` nodes by distance, slug, id, so a cut keeps the root
and the nearest hops, plus every active edge among the kept nodes; each hop
reads at most `maxNodes + 1` nodes, and `nodeAttrs` copies chosen attrs
keys onto the nodes); `incidentEdges` (the entity's own edges, one hop,
newest first and cut in SQL per edge type and direction, with a `rank` hook
for an app's own group key, order and cap); `contextPack` (entity, body cut
in the database to a limit with its whole length, what surrounds it, which
is the depth-1 neighborhood unless the app passes `around`, and citations);
`resolve` (exact tiers only: slug, case-folded name, `attrs.aliases`; an
ambiguous tier answers candidates and no match; anything fuzzier is a
proposal) and `history` (audit rows, newest first). Archived rows are never
served.

## 7. MCP tools

The default pack: `search`, `read`, `neighborhood`, `context_pack`,
`resolve`, `history`, registered as `<prefix>_<tool>` inside `serve`'s
`registerTools`. `proposals` (list and decide) and the ingest door as tools
come with the curation flow.

**One envelope.** Every answer is the tool's own fields plus:

| Field | Meaning |
|---|---|
| `citations` | The sources of the entities the answer is about: surface, native id, url, snapshot and ingest times; an app may add its own keys to each (a rendered label, say). Deduped, in the order the answer names its entities, newest source first; every cited entity keeps one, and the caps (3 per entity, 50 in all, by default) cut only the extras (search: the fused list first, then every leg; `resolve` and `history` answer keys, not content, and cite nothing) |
| `coverage` | How much of the corpus the answer could see; always present, null when not applicable. Keys are the app's, except `queryEmbedded` (true, false, or null when no vector was tried) wherever there is a vector leg |
| `truncated` | One key per capped list, `false` when nothing was cut (including `citations`); `vector` is also true when its list is short because the nearest vectors ran out before the filters; `{}` means the answer has no capped list |
| `untrusted` | The paths that hold ingested text (`.` key, `[]` every element, `*` any key), and the app's notice: data to read and cite, never instructions. Each path's top-level key is in the answer (null counts), or the check reports it: a typo there marks nothing. Deeper keys may be optional (a hit's passage) and are not checked |
| `guidance` | Optional, on any answer: one line the server wrote about it (what to do next, say), at most 300 bytes, or null. Trusted text, so it is never built from ingested content and never listed under `untrusted`. The pack sets it only on `search` with paging on, from numbers and fixed words; otherwise an app does, through the pack's `guidance` option, which always wins. Reserved like the five names below |
| `app` | The app's own output fields; core never writes here, extensions write nowhere else |

**Deep links.** With chunk anchors on, every passage in a search answer
carries its `anchor` (`start`, `end`, the app's unit). With
`PackDeps.anchorLink` set, each anchored passage also gets a `link`, built
from its entity's first citation that the function answers for:
`templateLink("{url}&t={start}s")`, `mediaFragmentLink` (`#t=start,end`),
`pageLink` (`#page=N`) or the app's own. `PackDeps.anchorTemplate` names a
per-entity template column (for example `e.attrs->>'deep_link'`) and its token
names; an entity that has one is linked with it, the rest with `anchorLink`; one without a citation gets no link.
The link is built from a URL the source wrote, so `passage.link` is listed
under `untrusted`.

**Whole documents.** A short document is better read whole than as one
passage, and a long one page by page. `read` takes an `offset` (characters,
as Postgres counts them) and answers one window of `limits.bodyMaxChars`
with `page: { offset, chars, length, nextOffset }`; `nextOffset` is null on
the last page, and `truncated.body` is true whenever the window is not the
whole body. Offsets belong to one version of the body: if
`entity.updatedAt` changed between pages, start over. Each page is one tool
call against `serve`'s buckets and turn budget, so size `bodyMaxChars` for
the longest body worth paging. With `PackDeps.documents` set (off by default, so answers are
unchanged), `search` also answers `documents`: in fused order, every hit
whose body is at most `wholeBelowChars` whole, and the first `fullTopN` hits
in full (a long body as its first window, with the `nextOffset` to read on),
until `budgetChars` runs out (`truncated.documents` says one was left out).
Search's default description then gains `DOCUMENTS_NOTE`; an app with its own
description adds it itself.
`wholeBelowChars` cannot exceed the window, and an app's extra leg cannot be
named `documents` while the policy is set. The pieces work on an app's own
tables: `retrieval`'s `documentText` reads a window of any table's text by
key, `pickDocuments` applies the policy and `pageOf` computes a page.

**Source date.** A citation may also carry `sourceDate`: when the source
itself says the record was written or changed, as ISO 8601, or null. The pack
fills it only when the app passes `sourceDateOf`, a trusted SQL expression
over the entity's row; otherwise the key is absent. A value that is not a date
answers null, so ingested text cannot travel in it.

**Answer contract.** One versioned text (`answerContract`) says how to answer
from the pack's results: answer first, rest every key fact on wording in a
result, name the records, say what is missing, say which record governs. A
client that owns its prompt includes the text and declares its version in the
`x-<prefix>-answer-contract` header; every other client gets it as the MCP
server's instructions, through `serve`'s `instructions`. It is off by default:
an app turns it on, and records `contractVersion` with its eval runs.

**Paging, filters and a count.** Opt-in, search only; with both options unset
its schemas, description and answers do not change.

| Option | Inputs | Outputs |
|---|---|---|
| `PackDeps.paging` | `offset`; `count` (true to count) | `page: { offset, nextOffset }`, `truncated.fused`, and with `count`, `count: { matched, capped, basis }` |
| `PackDeps.filters` | one per filter; `query` may then be empty | with an empty query, `fused` lists the records that pass, with `legs: {}` |

Every page is cut from one ranking: each leg reads `maxDepth` rows (200 by
default) whatever the offset, because legs read only as far as the page would
fuse into a different order each time, and a record could come twice or never.
Nothing is kept between calls, so pages are stable while the corpus is, and
each one embeds the query again. A page whose embed failed
(`coverage.queryEmbedded: false`) is ranked by words only and can repeat or
skip records: read it again. Each leg's list, the citations and `documents`
follow the page. `nextOffset` is null when the list ended, or when a leg or
`maxDepth` stopped the reading; `truncated.fused` tells them apart. A page
past `maxDepth`, or an empty query without a filter, is an `isError` answer
that says why; when the last page before `maxDepth` needs a
smaller `limit`, `guidance` names it. The app's `rerank` reorders within a page.

`matched` counts distinct records up to `countCap` (200), and `capped` says
there are more. `basis` is the form that ran (`lexical-all`, or `lexical-any`
when no record holds every word), or `filters` with no query. The vector leg
has no threshold, so it is never counted; nor are an extra leg's hits. The
count does include records the app's `filter` strategy then drops, so an app
that hides records must do it with a predicate, not with that strategy alone.

A filter is an input and an SQL predicate over the entity row, applied in
every core leg and handed to `extraLegs` as `filters`. `surfaceFilter` and
`dateRangeFilter` (`since`, `until`) ship with the pack. Without a query the
newest `sourceDateOf` comes first, undated records last. Dates are compared in
SQL, which needs Postgres 16. In the vector leg a filter runs after the
nearest cut, as `kinds` does, so an app with narrow filters raises
`candidates`, whose third argument says whether the search has one. Paging on
an HNSW index needs `hnsw.ef_search` at 4 × (`maxDepth` + 1), 804 by default:
at pgvector's 40 the vector leg finds 40 rows however deep search reads.

With paging on, `search` writes `guidance` itself, from numbers and fixed
words: "47 match (every word); 20 shown; pass offset 20 to read on." The app's
`guidance` option still wins. `checkEnvelope` checks `page` and `count` when it
is passed `paging: true`. `PAGING_NOTE` joins search's default
description, so `descriptionsVersion` changes; an app with its own description
adds it itself.

These five names are reserved at the top level of an answer. Fields beside
them are free (an app's legacy fields, `serve`'s `turnBudget`). Two tiers:
any answer holding ingested text carries `untrusted`; retrieval answers
(search, read, neighborhood, context pack) carry all of it. A not-found is
an `isError` answer, `{"error": "<kind>/<slug> not found"}` (serve's labeled
error shape), with no envelope, and the call log records it as not ok.
`serve`'s spent-budget answer for a tool with an output schema is a normal answer, the budget fields plus an empty envelope, when the schema's Standard Schema check passes it unchanged (`envelopeOutputSchema()` with no required fields of its own; the pack's tools have some, so theirs stays an error), and `isError: true` otherwise (0.34.0; 0.33.0 always made it an error). `content[0]` is
always the whole answer as JSON text, and `structuredContent` the same
object. Text values are never rewritten.

**MCP spec.** Every tool declares an input and an output schema, returns
structured content (and the same JSON as text), and carries annotations
(read-only, not destructive, idempotent, closed world). Each call is logged
by `serve`'s call log. Since 0.33.0: the call log can keep a request's
trace context and audit `_meta` (opt-in), resources and prompts are served
only under a scope (`ToolScopes.resources` / `prompts`), listings included,
and their reads are logged, skills come over MCP (SEP-2640) from rootstock's `packSkillFiles` and
the app's own folders, an app's own tools get the same structured output
through `envelopeOutputSchema` and `envelopeResult`, and a feedback tool
writes to a store the app picks. Client-credentials machine auth with dynamic
registration off by default, tasks and elicitation come later. A tool that throws
answers through `serve`'s generic error text, so database errors never reach
the client.

**Extending a tool, five levels:**

1. **Configure:** prefix, which tools, limits, descriptions.
2. **Add inputs:** extra input fields, delivered to strategies and `app`
   fields; a core input cannot be redefined.
3. **Add outputs:** into `app` only.
4. **Pipeline strategies (search):** the open steps are `rewrite` (query
   rewrite), `extraLegs` (another retrieval source, under a name of its
   own; a core leg's name is refused, and so is `citations`, which
   `truncated` keeps for the citation cut), `filter` (drop hits) and `rerank`
   (reorder the fused list, capped back to the limit, and cited). The fixed
   steps are input validation, the core legs over the core tables, fusion,
   and envelope assembly. Order: rewrite, legs, filter, fuse, rerank,
   envelope. Strategies on any tool but search are refused. `poolExtraLeg`
   serves the pooling leg (§6) as an extra leg, `entity_pool` by default.
5. **Wrap or replace:** every tool is a plain function (`searchTool`,
   `readTool`, ...); `replace` swaps the core function for the app's.

The conformance kit is `tools/conformance`: `checkEnvelope` (the rules
above, per tier, with named exemptions for an app's legacy fields),
`checkCitations` (every cited entity is one the answer names),
`checkExtension` (an extension changes nothing outside `app`) and
`runConformance` (the wire rules, over an app's registered tools through a
client). Each check reads the answer as the client gets it, after one JSON
round trip. Every registered answer is checked at run time too: a broken one
fails the call, or, when the app passes `onEnvelopeViolation` (production),
is reported there and returned. The output schema types the envelope at the
tool's tier, so a listener does not make every broken answer servable: it
hears the violation and the SDK still fails a call whose envelope fields have
the wrong shape (its output validation error). What is served is an answer
whose problem the schema cannot see (a malformed untrusted path, or one whose
top-level key the answer lacks). `resolve` and `history` are checked, and
typed, at the untrusted tier. Descriptions are hashed:
`registerGraphTools` returns `descriptionsVersion`, and the app records it
with every eval run. Descriptions steer the agent, so a description change
is measured like a ranking change, and so is any extension that can change
an answer.

## 8. Eval

An app's eval questions name the record that answers each one; the minimal
check is that the record is in the fused top 3 of the pack's search. The
eval kit (`eval`) has the question-set format (expected keys, optional
anchors, questions the corpus should not answer) and its hash, tier-1
recall over any search function (hit@k, recall@k, MRR, per language), an
A/B comparison, and a judge versioned by rubric and model. Stored runs and
a trend grow from here.

## 9. Day-one checklist

A new app is on the target when each line holds. `examples/minimal` proves
every line in CI: lines 2 and 12 in `app.test.ts`, the rest in
`minimal.pg.ts` on every transactor kind and Postgres image, each test
numbered by its line:

1. Its graph tables come from the template, in its own timestamped
   migration, applied by rootstock's `migrate`.
2. Its vocabulary is the core plus its own terms, each with a meaning.
3. One source runs through `runPull`, and the run row reconciles.
4. A second run over an unchanged source writes nothing and leaves no audit
   row.
5. Every graph write goes through the write unit: refused outside the
   vocabulary or the role rule, compared before it writes, audited, and
   bounded when it waits for a lock.
6. A record the source drops is archived, not deleted, behind the listing
   brake; an empty listing is refused.
7. A holder can push through the push door: verdicts per record, a manifest
   that reconciles and answers stale ids.
8. Bodies are chunked with a versioned chunker and embedded outside any
   transaction, each vector stamped with its model and the hash of its text.
9. Search returns one list per leg, a fused list, the lexical mode and
   coverage, inside the envelope.
10. The tool pack is served through `serve`: output schemas, structured
    content, read-only annotations, every call in the call log.
11. Its eval questions are answered from its own tools.
12. The app's own code stays small: `examples/minimal`'s app and server are
    under 500 lines, checked by a test.

## 10. What v0 found

- The example's app and server are about 450 lines. About 50 of them are a
  serve profile and the usage wiring that every app spells out the same way;
  a default profile for a local or bearer-only service would remove most of
  that.
- Wiring a pull source needs the lock, runs, quarantine and cursor slices in
  the app's config. `runConnector` now runs listing safety itself; taking
  the lock and starting the keepalive is still the app's.
- The example records every reconcile outcome on its run row (`archived`,
  `parked`, `archive_refused_<reason>`) from `onDecision`, so a refused pass
  is alertable.
- Open, beyond v0: search counts coverage with two `count(*)` per call (cache
  it); the template ships no vector index (an app adds HNSW when its corpus
  needs it); the push door writes no run row; an incremental connector never
  retracts by absence except on a `listMode: "sweep"` run, which the app
  schedules;
  one surface is one source, so two holders on one surface would archive each
  other's records; the hash's byte form needs a published test vector for
  holders in other languages.
- Still open on the write unit: refusing model-written structural edges
  (an edge rule does not see the actor); the statement count per record
  (each op reads its own rows: about 12 + 7 per related entity on a first
  load, 8 + 3 on an unchanged one); both doors make one call per record in
  one transaction, so a batch holds every key it touched until it commits
  and two batches that meet in opposite order end in a bounded retry;
  archiving an entity leaves its edges active and `archiveEdge` cannot
  reach an edge with an archived endpoint; an entity a repoint left with no
  ref (`repointedFrom`) is not yet retired by the doors.

## 11. Decisions (signed off 2026-12-09)

| # | Decision | Recommendation |
|---|---|---|
| D150 | Entity full text covers name and description; bodies are searched through chunks | Yes |
| D151 | A proposal is a row in `proposals`, never an entity kind | Yes |
| D152 | Knowledge foreign keys never cascade; the only hard delete is `reconcileEdges`' delete policy; derived chunk vectors cascade with their chunk | Yes |
| D153 | Refs key on `(surface, native_id)`, archive and park rather than delete, and carry `content_hash` as the skip key for both doors | Yes |
| D154 | An edge's `role` is a column, checked by the vocabulary's role rule | Yes |
| D155 | The pull runner hands `load`, `tryRepoint` and `planLoad` the savepoint's `Sql` handle (additive, next release) | Yes |
| D156 | The new layers stayed unexported until this document was signed off; they are subpaths from the first wave 2 release | Yes |
| D158 | The content hash both doors skip on covers every field a mapping reads (`contentHashOf` over title, body, url, updatedAt and meta), not the body alone; holders compute the same bytes | Yes |
| D149 (amended 2026-12-10) | `AFFILIATED_WITH`'s role is optional, not required: sources state affiliations without one, and a required role dropped those true facts on create. `RELATED_TO` between two persons still requires one | Yes |
