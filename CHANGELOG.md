# Changelog

Every published version of `@buritica/rootstock`, newest first. Each section
says what changed, who should upgrade, and what breaks or needs a migration.
Changes merged to main but not yet released go under `## Unreleased`. How a
section becomes a release is in AGENTS.md, "Docs discipline".

## Unreleased

- `examples/minimal`: opt-in rerank. `rerank.ts` (`rerankSearch(scorer, log)`) is search's `rerank` strategy: it reorders the page with any `Scorer` and hands every outcome to `log`, since the fallback is silent to the caller. Register it as `extend: { search: { strategies } }`. Test 9c runs it through `searchTool` with `httpReranker` against a fake TEI server (the page comes back in the server's order) and a failing one (fused order kept, `scorer_error`). It sits outside the 500-line day-one budget, which counts `app.ts` and `serve.ts`. No package change.

## 0.45.0 (2026-12-31)

`source/notion` gains four raw reads, so an app that keeps its own reading of Notion's JSON (its own query filters, raw page properties, a block's children, the users list) can drop its own HTTP client for rootstock's.

**Who should upgrade:** apps that call Notion's API by hand next to rootstock's client (a data source query with their own filter or sorts, raw pages, `/blocks/{id}/children`, `/users`). Others gain nothing.

**Breaking:** in types only. Code that implements the whole `NotionHttpClient` (a hand-written fake or wrapper) must add `queryRaw`, `fetchPageRaw`, `listChildrenRaw` and `listUsers` to compile. A fake typed `NotionClient`, or a `Pick` of it, needs nothing, and neither does a `notionConnector` client fake (a `Pick` of `queryEdited`, `fetchPage` and `fetchBlocks`). Nothing changes at runtime for existing callers.

**Migrations:** none (a full `NotionHttpClient` implementer adds the four methods, see Breaking).

- `source/notion`: four raw reads on `createNotionClient`'s client (`NotionHttpClient`), for an app that keeps its own reading of Notion's JSON: `queryRaw(dataSourceId, body, cursor)` sends the app's own query body (`filter`, `sorts`, `page_size`) with the cursor set by the client, `fetchPageRaw(pageId)` returns the page object unnormalized, `listChildrenRaw(blockId, cursor)` lists one page of a block's top-level children without recursing or rendering, and `listUsers(cursor)` lists one page of `/users`. `queryRaw` drops any `start_cursor` in the body, so a null cursor is page one. Each listing answers `NotionRawListing` (new type): entries that are not objects are dropped, counted in `malformed` and logged once per page (`notion.raw_malformed` with `path`, `cursor` and `droppedEntries`); a `results` that is not a list, or a `has_more` with no cursor, throws; `has_more: false` ends the listing (`nextCursor: null`) even if Notion sent a cursor. `fetchPageRaw` returns a trashed page as sent (`in_trash`) and throws when Notion's page is not an object; a 403 on `/users` names the missing "Read user information" capability. Ids go into the path encoded, as one segment; an empty id, `.` or `..` throws. Same pacing, retries, timeout and 404 (`NotionNotFoundError`) as the other calls.

## 0.44.0 (2026-12-31)

The pull runner's batch path no longer loses a ref whose quarantine row can't be written: the run fails at that batch instead, and the README now says what 1.0 promises (`rerank` and `rerank/scorers` are under it).

**Who should upgrade:** apps on `runPull`, `runConnector` with a batch `Loader`, or `ingestRefs`, so a ref with no quarantine row can no longer be skipped quietly. Others gain only docs.

**Breaking:** in behaviour only, no API change. A run that used to settle `ok` with a lost ref now fails at that batch, and keeps failing until the row fits (see the first line below). With `quota`, such a ref fails the run as `batch`, not `quota`, so a backoff keyed on `quota` doesn't fire. Before upgrading, look for listed ids near the quarantine's `maxPayloadBytes`.

**Migrations:** none.

- `runner`, `source`: `runPull`'s batch path (and so `runConnector` with a batch `Loader`, and `ingestRefs`) now stops when a quarantine row can't be written even in its truncated form (`runs.record_failed`): the batch rolls back and the run fails (`batch`) there. Before, the batch committed and its cursor could pass a ref that had no row, so that ref was never retried. The own-commit path already behaved this way. Breaking in behaviour: a run that used to settle `ok` with a lost ref now fails, and keeps failing at that batch until the row fits (an id over the cap never does: raise the quarantine's `maxPayloadBytes` or keep the ref out of the listing). Each such run fetches and loads that batch again before it rolls back, so what `load` pays for outside the database is paid again; alert on consecutive failed runs. Before upgrading, look for listed ids near the cap. A transient database error on the quarantine write now stops the batch too, and clears on the next run (before, the ref was lost). Also with `quota`: a tripping ref whose row can't be written rolls its batch back (`batch`, not `quota`), and the breaker never counts it. The error names the ref (capped) and why it was being quarantined.
- `retrieval`: `textsearchRanked`'s docs said a `where` could leave a scoped list short with more rows matching. By `pg_textsearch`'s README (1.6.1) it can't: the scan keeps scoring until the limit is filled or the matches run out, so `truncated` holds with `where` too. Not tested here (the tests pin the statement only), so the docs still name `withFallback` for an app that hasn't checked it on its own index. Docs only.
- README: a **Stability** note. From 1.0 the release line follows semver; `eval`, `extract`, the push door's server half (`receivePush`, `receiveManifest`) and `reconcileListing` stay experimental, outside that promise, until an app adopts them. `rerank` and `rerank/scorers` drop their "experimental" label (README and `docs/target.md`): an app runs them, as it runs `runHolder`.

## 0.43.0 (2026-12-27)

`runHolder`: a connector runs on the holder's side of the push door, so a source only one machine can read (a folder on a laptop, a local database) follows the same contract as one the app pulls.

**Who should upgrade:** apps that push a local source with a sync loop of their own. Others gain nothing.

**Breaking:** none.

**Migrations:** none.

- `source/push`: `runHolder`, one pass of a connector whose source only this process can reach. It sends the complete listing first, then pushes the records that changed, that failed last time or that the app asks for, and stores a hash and verdict per record in the holder's own `HolderState` (with no verdict, `error`, before each batch goes, so a pass that dies mid-push still remembers what the app may hold). No body goes ahead of a manifest that owes a removal, so the app can repoint a renamed record instead of storing it twice. A first pass whose listing leaves an id unhashed sends no manifest, and the report names every record that did not land, including one the app's answer left out (`unsettled.unanswered`). New exports: `runHolder`, `memoryHolderState`, `HolderArgs`, `HolderConnector`, `HolderState`, `HolderRow`, `HolderStatus`, `HolderMark`, `HolderReport`, `HolderManifestReport`. Nothing changes for callers of `createPushClient`, and the wire is the same. See `docs/connectors.md`, "A source only a holder can reach".

## 0.42.0 (2026-12-27)

A loader that writes each record in its own transactions, so a source with documents too large for one transaction (a Drive folder, a file share) can run on the connector host.

**Who should upgrade:** apps moving a source onto `runConnector` whose records can outgrow one transaction, or whose database ends a transaction that idles during a load. Others gain nothing.

**Breaking:** type-only. `PullArgs["source"]` is now `PullSource | OwnPullSource`, and `ConnectorRunArgs["loader"]` is `Loader | OwnLoader`, so code that reads either type must handle both. Callers that pass one are unchanged, and nothing at runtime changes for them.

**Migrations:** none.

- `source`: own-commit loaders. `runConnector` and `planConnector` take an `OwnLoader` (`commit: "own"`), whose `load(doc, ctx)` writes one record in as many transactions as it needs, for a document too large for one. Records run through `fetchConcurrency` workers; after each load one short gated transaction writes the record's quarantine or resolve row and the cursor, which never passes a record that hasn't finished or whose quarantine row could not be written. The rules such a loader keeps (clear the stored hash first, store it last, gate every transaction last) are in `docs/connectors.md`, "Own-commit loaders". `ingestRefs` still refuses one. New exports: `OwnLoader`, `OwnLoaderSession`, `LoaderBase`.
- `runner`: `runPull` takes an `OwnPullSource` (`commit: "own"`), which the above is built on. New exports: `OwnPullSource`, `OwnLoadContext`.

## 0.41.0 (2026-12-25)

`ingestRefs`: a webhook's page ids or a push batch's docs run into the same `Loader` a connector's pull uses, as one run with its own row, quarantine and a verdict per record, so an app's live-update path stops being a second writer beside its crawl.

**Who should upgrade:** apps with a webhook or push path that writes the same records their pull writes (a Notion webhook that re-fetches the pages it names, for example). Others gain nothing.

**Breaking:** type-only, for code that reads `PullArgs["cursors"]`: it is now `CursorTable | null`. Callers that pass a table to `runPull` are unchanged, and nothing at runtime changes for them.

**Migrations:** none.

- `source`: `ingestRefs`, a run over given refs (a webhook's page ids, each fetched through the connector) or given docs (a push batch) into a `Loader`, with no listing, no cursor and no archiving. It writes a run row, quarantines failures, resolves rewrites, and answers one verdict per input in input order (`indexed`, `unchanged`, `skipped` with `screen`'s reason or `duplicate id`, `retry`, `error`; reasons are fixed-form). A quota stop answers `retry` for the tripping record and those after it; a `screen` throw answers `retry` for every record but duplicates and invalid ids; a fetched doc for another id or none, and an id containing NUL (counted as excluded, "invalid id"), answer `error`; a repeated doc keeps its last occurrence; a load throw defaults to `retry` on write contention, a `quota` error, a lost connection, a retryable SQLSTATE or a deployment fault (SQLSTATE classes 25, 42, 3F, 28, 0A), else `error`. `batchSize` and `fetchConcurrency` are checked before any I/O. New exports: `ingestRefs`, `IngestRefsArgs`, `IngestRefsByRef`, `IngestRefsByDoc`, `IngestConnector`, `IngestReport`, `Verdict`, `VerdictStatus`. See `docs/connectors.md`, "Given records".
- `source`: what an `ingestRefs` throw means. `ERR_ROOTSTOCK_RUNNER_INPUT` (bad input) and `ERR_ROOTSTOCK_RUNNER_START` (a job, mode or lock the runs config lacks) throw with no run row and no verdicts: a fault a retry repeats, so alert rather than retry blindly. Any other throw comes after the run row settled `threw`: treat every input as `retry`.
- `runner`: `runPull`'s `cursors` takes `null` for a run with no cursor (none read or written, whatever `cursorOf` or `nextCursor` say). The type widens to `CursorTable | null`: callers passing a table are unchanged, but code that reads `PullArgs["cursors"]` now sees `CursorTable | null` and must handle `null`.

## 0.40.0 (2026-12-23)

A BM25 leg for `pg_textsearch`, the text ranking rootstock-bench measured best (its `docs/lexical-results.md`, 2026-12-12: 68% of gold documents in the first ten results, against 52% for the best ranking without an extension), so an app whose PostgreSQL has that extension can rank its own table by BM25. Checked on PostgreSQL 18.7; the extension's prebuilt package needs 18.7 and fails to load on 18.6.

**Who should upgrade:** apps that have, or plan, a `pg_textsearch` index and want BM25 ranking. Others gain nothing; the Better Auth dev pin below changes no peer range, and its behavior comes with an app's own Better Auth 1.7.30, whatever rootstock version it runs.

**Breaking:** none. Two new exports in `retrieval` (`textsearchRanked`, `TextsearchRankedInput`); nothing existing changes.

**Migrations:** none in rootstock. The app's own migration creates its `bm25` index, after a superuser preloads and creates the extension (see the line below for the deploy order).

- `retrieval`: `textsearchRanked`, a BM25 leg over a `pg_textsearch` index (Timescale, PostgreSQL License): `<expr> <@> to_bm25query(query, 'index')` as a fragment over the app's own table, with the indexed expression repeated, an optional `normalize` wrapper on the query (accent folding), a scope after the index scan, and non-matches (score 0) dropped. Beside `bm25Query`, which speaks `lakebase_text`. Before first use: the extension preloaded (`shared_preload_libraries`, a restart), created in the database by a superuser or the owner (it is not trusted), and the index built and deployed before the code that queries it. `normalize` names an app-defined IMMUTABLE wrapper (`immutable_unaccent` over `unaccent`), the one the index uses. A scoped list can come back short with more rows matching and nothing says so. `bm25IndexesFound` cannot see this index. Checked against pg_textsearch 1.6.1 on PostgreSQL 18, where the index scan holds under a generic plan. This repo's tests pin the statement only.

- Dev pin Better Auth 1.7.30 (`better-auth`, `@better-auth/*`, and the
  `overrides` that hold `@better-auth/core` and `oauth-provider` to it). No
  peer range changes. Consumers on Better Auth 1.7.30 or later: `defineAuth`'s
  `verify` (`requireMcpAuth`) reads the signing keys in process instead of
  fetching `<baseURL>/jwks`, so an unreachable or failing `/jwks` no longer
  turns a valid token into `bodies.jwksFailure` (503) with
  `serve.auth_threw` `jwks: true`. Alerts keyed on that log line stop firing
  for this cause; the classifier is unchanged for 1.7.17 to 1.7.29.

## 0.39.0 (2026-12-21)

A model refusal keeps its HTTP status when its body can't be read, so retry policies see a 429 or 403 for what it is.

**Who should upgrade:** apps that call Gemini through `apiKeyTransport` (a 429 or 503 with a broken body is now retried by a policy that retries that status, and a 401 or 403 with a stalled body is no longer retried as a timeout), and apps on `apiKeyTransport` or the OpenAI-compatible clients that want to log why a refusal's body was unreadable (`LlmHttpError.bodyError`). Apps on `vertexTransport` or `clientTransport` only, or not on `llm`, gain nothing.

**Breaking:** one behaviour change in `llm`. A refused call through `apiKeyTransport` whose body breaks or stalls now throws `LlmHttpError` (with the status, an empty `body` and `bodyError`); before, it threw `LlmResponseError` or a transport timeout. Code that caught those for a refusal should catch `LlmHttpError`. A `RetryPolicy` that retries transport or response failures but not the refusal's status no longer retries these calls, and one with `retryAfterCapMs` fails at once when `Retry-After` is above the cap. One type change: `LlmHttpError` has a new `bodyError: string | undefined` property, so an object literal typed as `LlmHttpError` (a test fake, say) must include it; `new LlmHttpError(...)` calls still compile.

**Migrations:** none.

- `llm`: `apiKeyTransport` keeps a refusal's HTTP status when its body breaks or stalls: it throws `LlmHttpError` with that status and an empty `body`. Before, it threw `LlmResponseError` or a transport timeout. Your `RetryPolicy` now sees these failures as `status`, so a 429 or 503 is retried if you retry that status, a 401 or 403 is not retried as a timeout, and `retryAfterCapMs` applies. A call whose own `deadlineMs` fires during the read still fails with `LlmDeadlineError`.
- `llm`: `LlmHttpError.bodyError` says why a refusal's body could not be read, scrubbed, from `apiKeyTransport` and the OpenAI-compatible clients. It is undefined when the body was read, even if empty.

## 0.38.0 (2026-12-17)

Notion reads that survive malformed JSON, and meeting notes without their raw transcript when an app asks for that.

**Who should upgrade:** apps on `source/notion`, since a malformed block or rich-text entry no longer fails a page's read, and apps that want a meeting's notes but not its raw transcript (`blocks.transcripts: "skip"`). Others gain nothing.

**Breaking:** one type and three behaviour changes, all in `source/notion` and all on malformed input. `NotionOmission` gains `"transcript"`, so an exhaustive `switch` over it needs that case. A run whose `plain_text` is not a string now renders "" (it rendered a number, or `[object Object]`), and an `href` that is not a string no longer renders as a link; a page that held such a run reads differently, so its content hash changes and it is rewritten and re-embedded the next time it is fetched. A block whose type is named like a prototype key (`toString`) now renders its own text or an unsupported marker, never a function's source. A listing whose `results` is present but not a list now throws a plain `Error` in `fetchBlocks`, `queryEdited` and `searchDataSources`, which the connector classifies transient (an absent `results` still reads as none); before, `null` read as an empty listing, a string read as empty in `fetchBlocks`, as malformed rows in `queryEdited` and threw in `searchDataSources`, and an object threw a `TypeError`.

**Migrations:** none. Pages re-hash only where Notion sent malformed rich text, on their next fetch.

- `source/notion`: malformed block and rich-text JSON no longer fails a page's read, and a malformed listing no longer reads as empty. `fetchBlocks` skips a listing entry that is not an object with a non-empty string `id` and `type`. Rich text reads a non-array as no runs, drops runs that are not objects, and reads a non-string `plain_text` as "" and a non-string `href` as no link; table `cells` that are not lists read as no cells; a mention needs a string user id; a block's payload is read only from its own property and only when it is an object. Each of these used to throw a `TypeError` or render a number or `[object Object]`. Each page logs what it skipped or repaired once, as `notion.blocks_malformed` (`droppedEntries`, `lossyBlocks`). A `results` that is not a list now throws a plain `Error` (`… returned a results that is not a list`) in `fetchBlocks`, `queryEdited` and `searchDataSources`, which the connector classifies transient, so a broken response never replaces a page's body or moves a watermark past rows it never listed. `searchDataSources` skips rows with no string `id` and logs `notion.data_sources_malformed` (`droppedRows`), and its titles go through the same rich-text reading. A type named like a prototype key (`toString`) leaves an unsupported marker instead of rendering a function's source (`bodyOf` reads heading prefixes from own keys only). Not covered: a malformed page property (`relation`, `rollup`) still throws, and `query`, `searchPages` and `listDataSources` still throw on a null row.
- `source/notion`: `blocks.transcripts: "skip"` leaves a Notion AI meeting's raw transcript container unread (no request, no `Transcript` heading) and keeps its notes, when the `transcription` block names that container (otherwise it is read, unlabelled, as before); a visible-omissions body gets one `TRANSCRIPT_OMITTED_MARKER` line (`_[meeting transcript not read]_`, new export) with the new `NotionOmission` reason `"transcript"`. Turning it on changes only pages fetched afterwards: a watermark listing re-fetches edited rows only, so existing meetings keep their transcripts until a sweep (a listing from no cursor), which re-hashes, and so re-embeds, every meeting page. Default `"read"`, so nothing changes for a caller that leaves it out. **Breaking (types only):** an exhaustive `switch` over `NotionOmission` needs a `"transcript"` case.

## 0.37.0 (2026-12-17)

The connector host: a connector now only lists and fetches, an app-owned loader writes, and rootstock runs the batches, quarantine re-drives, an outage stop and listing safety (one ordered pipeline before anything is archived). The pull runner also reports the quarantine rows each run resolves.

**Who should upgrade:** apps that run a Notion or Drive connector, or their own pull adapter, and want listing safety, re-drives and an outage stop from rootstock instead of their own code (`docs/connectors.md` has the recipe); apps that count resolved quarantine rows; every `runPull` user (one pending-quarantine read per run instead of a query per batch). Apps that call `graphPullSource` directly must act on the Breaking items even without the new host. Apps that use neither `source` connectors nor `runner` gain nothing.

**Breaking:** `Connector` changed shape (see the `source` entry below): `canBeComplete`, required `hashRule` and `cursorOf`, `list(cursor, mode)` answers `complete`, `fetch` returns a `SourceDoc`. `notionConnector` and `driveConnector` report the new listing facts, and an empty Drive root now makes the listing incomplete rather than counting as excluded. A connector's `list` gets `undefined`, not `null`, when no cursor is stored. `LoaderSession.settled` and `outageBreaker`'s `onTrip` return `void | Promise<void>`. `graphPullSource` checks each doc's hash with the connector's `hashRule`, reads completeness from the listing (a non-empty `excluded` no longer makes it incomplete) and lists the refs' ids plus `present`. In `runner`: `PullCounts.resolved` is required and `RunnerEvent` gains `runner.resolved` (types); a `cursorOf` that answers `undefined` now keeps the stored cursor instead of failing the batch, a row the app quarantines during a run is not resolved by that run, and `runner.resolve_failed`'s `count` covers only ids with a pending row (behaviour; see the `runner` entries below).

**Migrations:** none.

- `source`: the connector host (`docs/connectors.md`). `runConnector` runs a `Connector` into a `Loader` under `runPull`, with listing safety as one ordered pipeline after the last batch (`decideListing`: evidence, completeness, grace and a weighted brake, optional confirm, all vanished, then `applyArchival`), sweeps (`listMode: "sweep"`: the connector lists from no cursor and the run stores none), quarantine re-drives (`redrive`, through `refOf`) and a shared `outageBreaker` driven by `classify`'s `FailureKind`. `planConnector` answers the plan and the arithmetic without writing. `graphLoader` is the target-table loader; `graphPullSource` is now built on it. Hash rules: `fieldsV1`, `bodySha256V1`, `opaque(name)`. New exports from `source`: `runConnector`, `planConnector`, `decideListing`, `outageBreaker`, `graphLoader`, `fieldsV1`, `bodySha256V1`, `opaque`, `FAILURE_KINDS`, `ListingRefusedError`, `OutageStoppedError` and their types. The host refuses up front (`ERR_ROOTSTOCK_RUNNER_INPUT`) a loader whose `hashRule` names another rule than the connector's, a `batchSize` over the loader's `maxBatch`, and a policy whose loader lacks `held` or `applyArchival`; it fails the run at `list` on a listing that says `complete: true` from a connector whose `capabilities.canBeComplete` is false. A refused listing-safety pass fails the run with `ListingRefusedError` (`onRefused: "note"` puts the reason on the run row instead); evidence `gone` is still applied (unless the brake counted it, or, for `all-vanished`, unless it alone covers every held id) and the message says what was archived. A tripped `outageBreaker` fails the run with `OutageStoppedError` (`onOutage` replaces that), skips listing safety and holds the cursor, so the refs it skipped are listed again next run. A given `onDecision` takes over the refusal: the default throw does not happen. Listing safety: `present` adds to the refs' ids, never replaces them; all-vanished counts evidence too and runs on incomplete listings as well; only `empty: "declared"` lifts the empty refusal (confirm does not); a `confirm` that throws counts as `unknown`. Re-drive (`redrive: true` caps at 1,000) rides along a listing that has refs and is skipped when the listing is empty; an id whose `refOf` throws, answers null or answers another id is skipped and counted in the report's `redriveSkipped`. Re-driven fetches never feed the outage breaker. `policy.confirm: true` with a connector that has no `confirm` is refused up front. The host writes no counters to the run row: count `decision` and `applied` in `onDecision`. Give each instance its own `surface`: `graphLoader`'s `held` answers every live record of it. `graphLoader` takes `hashRule` (default `fieldsV1`; with `runConnector` pass `connector.hashRule`), quarantines a doc whose `externalId` differs from its `nativeId`, has `applyArchival` only when given `tx` (so a policy without `tx` is refused up front), and archives trashed or gone rows under their own reason.
- **Breaking** (`source`, `source/notion`, `source/drive`): `Connector` changed shape. `capabilities.completeListing` is `canBeComplete`; `hashRule` and `cursorOf` are required; `list(cursor, mode)` takes the list mode and must answer `complete` (true, or `{ complete: false, reason }`), and may answer `present`, `gone` and `empty: "declared"`; `fetch` returns a `SourceDoc` (a `SourceRecord` with `externalId`). The host enforces `canBeComplete`: a connector that says `false` and answers `complete: true` fails the run. `graphPullSource`'s `listingSeen` now reads `complete` from the listing (still false from a cursor of an incremental connector, or when `capabilities.canBeComplete` is false), so a non-empty `excluded` no longer makes a listing incomplete by itself (the connector says completeness); its `listed` is the refs' ids plus `present`. `graphPullSource` now checks each doc's hash with `connector.hashRule` before writing it, so a connector whose refs hash another way than its declared rule gets every record quarantined ("content hash does not match"): declare the rule it uses. Also a connector's `list` gets `undefined`, not `null`, when no cursor is stored. `LoaderSession.settled` and `outageBreaker`'s `onTrip` may be async: their return type is `void | Promise<void>`, so an expression-bodied callback that returns a value no longer compiles. `notionConnector` reports trashed rows in `gone`, says a watermark listing or one with malformed rows is not complete, and adds `classify`, `confirm` and `refOf` (`NotionTrashedError` is the trash refusal). `driveConnector` no longer counts a root that listed nothing as excluded: the listing says it is not complete instead, so `listed` drops by one per empty root.
- `runner`: a `cursorOf` that answers `undefined` leaves the stored cursor as it is (it used to fail the batch).
- `runner`: `PullReport` (and `PullCounts`) gain `resolved`, the pending quarantine rows the run resolved; it is outside `listed`'s balance. `runner.batch_committed` gains `resolved`, and a new event `runner.resolved` `{job, runId, batch, written, unchanged}` fires after a batch commits with the ids it resolved and why (loaded by the batch, or found matching what is stored). `runs.resolved` is unchanged. `runPull` now reads the job's pending quarantine rows once before the first batch (every pending row of the job, reason text included) and asks the database per batch only about ids that can resolve, so a run with no pending rows pays no per-batch quarantine query until it quarantines an id itself; if that read fails, each batch asks as before. That read assumes nothing but the run writes the job's quarantine rows while the run holds its lock: a row an app writes with `quarantine`/`quarantineSafe` during a run is not resolved by that run, even when a batch writes or finds its id unchanged, and waits for a later run that lists the id again (with a cursor source, until the id changes). `runner.resolve_failed`'s `count` is now the ids step 3 asked about, which no longer includes ids with no pending row. **Breaking (types only):** `PullCounts.resolved` is required, so code that builds a `PullCounts` by hand, or compares a whole report or `batch_committed` event with deep equality, needs the new field; an exhaustive `switch` over `RunnerEvent` needs a `runner.resolved` case.

## 0.36.0 (2026-12-15)

The pull runner clears a quarantined record when a later run lists it again and finds it stored and current, not only when that run writes it.

**Who should upgrade:** apps that run `runPull` and also write the same records another way, such as a push door or webhook path, whose quarantine rows otherwise stay pending forever. A row clears only when its id is listed again, so with a cursor source, rows already stuck behind the cursor before the upgrade stay pending: resolve those once with `resolveQuarantine`. Pull-only apps mostly see no change. Apps that don't use `runner` gain nothing.

**Breaking:** none in the API, but two contracts now decide whether a real failure stays visible: `existing` must return a hash only for a fully loaded doc, and a ref's `contentHash` must be the source's current hash. A partly written doc reported with its hash, or a stale listing hash, now resolves a pending row that should have stayed pending. Behaviour change: pending quarantine rows resolve on unchanged sightings, so counts of pending rows drop, `runs.resolved` fires for them too, and a test that expects a row to stay pending across an unchanged run must now expect `resolved`.

**Migrations:** none.

- `runner`: `runPull` now resolves a pending quarantine row when the run finds that id **unchanged** (skipped before the fetch, repointed, or equal after the fetch), not only when it writes it. The stored copy matches the source, so the earlier failure is moot. The row clears only when its id is listed again: a cursor source that never relists an id behind its cursor leaves rows quarantined before the upgrade pending until that id changes (resolve those with `resolveQuarantine` if they are moot). This is what clears a row when another writer, such as a push door, stored the doc after a pull run quarantined it. Before this change such a row stayed pending forever, because every later run skipped the doc. An id quarantined earlier in the same run is never resolved by an unchanged sighting (a stale listing hash in a later batch), only by a write; that guard does not cross runs, so a ref's `contentHash` must be the source's current hash, never a stale one. **Behaviour change:** apps that count pending quarantine rows will see fewer of them. Any stored copy that `existing` reports with a matching hash clears the row, including one the app wrote itself, so `existing` must return a hash only for a fully loaded doc. A `tryRepoint` claim resolves the row without running `load`. `runner.resolve_failed`'s `count` now includes the unchanged ids, and the `runs.resolved` event fires for unchanged sightings too. A test that expects a row to stay pending across an unchanged run must now expect `resolved`. No API or migration change.

## 0.35.0 (2026-12-15)

Vector search over an app's own tables, with the pgvector settings named per statement, and Slack refusals that say which error Slack sent, with opt-in retries for transient ones.

**Who should upgrade:** apps moving their own vector queries onto rootstock (`vectorCutLeg`, `withFallback`), apps with an HNSW index whose LIMIT can pass `hnsw.ef_search` (40 by default: the scan returns at most that many rows), and apps on `source/slack` that want transient `ok:false` errors retried. Others gain nothing yet.

**Breaking:** none in the API. One serialized shape changes: every `ok:false` `SlackApiError` now carries Slack's error word as an own enumerable `code` (and `needed` when Slack names one), so `JSON.stringify`, pino's `err` serializer and spreads of such an error gain those keys; goldens or snapshots that serialize one change. Its `name` and messages are unchanged.

**Migrations:** none.

- `source/slack`: `createSlackClient` takes `transientErrors`, a set of `ok:false` error words retried like a 5xx with the transient backoff and budget (default none, so retries are unchanged for a caller that leaves it out). List words only for reads: a write retried on `fatal_error` may land twice. Each retry logs `slack.upstream_error` `{method, code, attempt, backoffMs}`, a separate event from `slack.upstream_5xx`, so alerts keyed on `upstream_5xx` do not see it; once the budget is spent the last `SlackApiError` is thrown unchanged, with no log line for the final attempt. Every `ok:false` `SlackApiError` now carries Slack's error word as an own enumerable `code`, and `needed` when Slack names one (it sends one on `missing_scope`), whether or not the caller sets `transientErrors`: `JSON.stringify`, pino's `err` serializer and spreads of such an error gain those keys. Apps whose goldens or snapshots serialize a thrown `ok:false` refusal should expect them. Its `name` and messages are unchanged; other refusals (4xx, 5xx, `paginate`) keep the same keys.
- `retrieval`: `vectorCutLeg` and `withFallback`, a vector leg over an app's own tables. The app writes the statement (a `vectorRanked` cut inside its own outer statement); the leg runs it under the pgvector settings the app names (`efSearch`, `iterative`, `maxScanTuples`, none by default) as SET LOCAL (`set_config(..., true)`) in a transaction the app supplies from its ctx, and answers `asked`, `returned` and the settings as its side. In a caller's own transaction the settings last for the rest of it: later statements there, a fallback on the same handle included, run under them. `iterative` and `maxScanTuples` need pgvector 0.8: before that, once the vector library is loaded on the connection (the usual pooled case), `set_config` of `hnsw.iterative_scan` fails (`hnsw` is a reserved prefix) and the leg throws; `efSearch` works on 0.7. `withFallback` runs a second leg (an exact query) with the same take when the app's `when` says the first answer may be short (`when` is required for a side without an `incomplete` key, `vectorCutLeg`'s included); its side says `fellBack`, `doubted` (`when` said the first answer may be short) and `incomplete` (what search's `truncated` reads). Additive; nothing existing changes.

## 0.34.0 (2026-12-15)

The turn budget's spent answer is a normal answer again on a structured tool whose output schema is the bare envelope, so agents stop reading it as a failed call there.

**Who should upgrade:** apps that run a turn budget on their own tools with `envelopeOutputSchema()` and no required fields of their own. The tool pack's tools (search, read and the rest) have required fields, so they still answer `isError`; others gain nothing.

**Breaking:** one answer changes shape. A tool whose output schema passes the budget fields plus an empty envelope unchanged now gets `isError` unset instead of `true`, with `structuredContent`; a client or test that keyed on `isError` for the spent budget must read `turnBudget.exhausted` instead, and a dashboard that counts `isError` should count `TurnBudgetExhausted` in the call log. Other schema tools answer as in 0.33.0. No API changes.

**Migrations:** none.

- `serve`: the turn budget's spent answer for a tool with an output schema is again a normal (non-error) answer when the budget fields plus an empty envelope (`citations: []`, `coverage: null`, `truncated: {}`, `untrusted` with no fields) pass that tool's schema unchanged (its Standard Schema check, as the MCP SDK runs it, with no key stripped and no default filled), as they do for `envelopeOutputSchema()` with no required fields of its own; the same object is the text and `structuredContent`. Any other schema (one with a required field of its own, as every tool-pack tool has, a strict `z.object` that would strip the budget fields, a raw shape, an async validator) still gets `isError: true` (0.33.0's behaviour). Agents no longer read the spent budget as a failed call. Apps that reworded their spent-budget message around the error can drop that.

## 0.33.0 (2026-12-14)

The MCP features release: the rest of the 2026-07-28 surface as a library apps extend. A default-deny gate scopes resources, prompts and skills; skills come over MCP (SEP-2640); cache hints; a feedback tool with a store the app picks; structured output for apps' own tools; opt-in request metadata (including draft SEP-2817's `userIntent`) in the call log.

**Who should upgrade:** apps that want server skills, a feedback tool, cache hints, structured output on their own tools, or `userIntent` and trace context in the call log; every app at its next bump, since the gate is the safe default for any resource or prompt an app adds later.

**Breaking:** none for the three apps, which register no resources, prompts or custom request handlers. An app that does: each resource, template and prompt now needs a scope in `ToolScopes.resources` / `ToolScopes.prompts`, or it is not served, and a request method rootstock does not know answers `MethodNotFound`. A turn-budget refusal of a tool with an output schema is now `isError: true` (tools without one answer as before). `tools` now loads `@modelcontextprotocol/server` at import (0.32.0 used only its types), so an app that imports `tools` without that optional peer installed must add it. Dashboards that count `mcp_calls` rows as tool calls will also count resource and prompt reads, once an app serves any.

**Migrations:** one, additive: `20261214050000_mcp_feedback.sql` creates `rootstock.mcp_feedback`. It applies with rootstock's migrations on the app's next deploy, so deploy the bump before registering the feedback tool.

- `serve`: a default-deny gate on every MCP request other than `tools/call`. Resources, resource templates and prompts an app registers are removed for a caller who lacks the scope `ToolScopes.resources` (URI prefix → scope, compared after URL canonicalisation, longest prefix wins) or `ToolScopes.prompts` (name → scope) gives them; with neither map, none is served (nobody registers any today). Every listing of resources, templates, prompts and skills, and every directory page, drops the entries the caller may not read, whatever callback or handler listed them, and completion answers only for a prompt or template the caller may use; a percent-escaped spelling of a narrower prefix needs that prefix's scope too. A denied read answers exactly like a missing one. Under `toolThrow: "generic"` a resource, prompt, listing or completion throw answers "Internal error"; the read's record keeps its class and message, and a throw nobody records is logged as `serve.request_threw` (an error event). `resources/read`, `skills/get`, `resources/directory/read` and `prompts/get` are recorded in the call log as `resource:<registered name>`, `skills/get`, `resources/directory/read` and `prompt:<name>` (so `mcp_calls` gains rows that are not tool calls), never charged to the turn budget. A method rootstock does not know is refused (`MethodNotFound`, `serve.method_refused`).
- `serve`: skills over MCP (SEP-2640, `io.modelcontextprotocol/skills`). `loadServeSkills(layers, { log, prefix?, ttlMs? })` loads one catalog from rootstock's and the app's skill folders (`memorySkillFiles`, or the SDK's `nodeSkillFiles`); a folder in two layers is refused. `createMcpService({ skills })` attaches it per request when the caller holds the scope `ToolScopes.resources` gives its base URI (`skill://`); a catalog no prefix covers is refused at startup.
- `serve`: `cacheHints` (`ttlMs` per cacheable method, always `cacheScope: "private"`; `server/discover` left out on purpose) and `RECOMMENDED_CACHE_HINTS`. `registerFeedbackTool(server, { store, name?, description?, maxChars? })` with generic default wording; the tool's name must be in `toolScopes.tools`. `instructions` functions also get the caller. `usageWiring({ keepRequestMeta: true })` (with `keepArgs`) keeps a call's `_meta` `io.modelcontextprotocol/aiInvocation` (SEP-2817, a draft) and trace context under `extra.requestMeta`; a handler's own `setExtra` keys stay beside it. SDK diagnostics from the per-request server go to `serve.sdk_warning` (SDK 2.5.0 and later; 2.4.0 does not hand them over). A turn-budget refusal of a tool with an output schema is now `isError: true`, so validating clients accept it.
- `tools`: `envelopeOutputSchema` and `envelopeResult` for an app's own tools; `packSkillFiles` is rootstock's skill for the tool pack.
- `usage`: `postgresFeedbackStore`. Migration `20261214050000_mcp_feedback.sql` (additive) creates `rootstock.mcp_feedback`.
- Dev dependency `@modelcontextprotocol/server` 2.5.0; the peer range stays `>=2.4.0 <3`. `serve` now loads `zod`, and `tools` the MCP SDK, at import.

## 0.32.0 (2026-12-13)

Requires Bun 1.4.4 or later; no code change for apps already on it.

**Who should upgrade:** every app, at its next bump; mycel, sendas-graph and dian-tax-rag already build on Bun 1.4.4. Nothing else changes from 0.31.0.

**Breaking:** Bun 1.4.4 or later (`engines.bun` was `>=1.3`). CI's oldest-Bun jobs run 1.4.4 and everything else 1.4.5. An app still on Bun 1.3 moves its image to 1.4.4 before adopting this release. Bun does not enforce `engines`, so nothing stops an install on an older one. On Bun 1.3, concurrent queries on one Bun.SQL client could stall.

**Migrations:** none.

## 0.31.0 (2026-12-13)

The document-corpus release: a transcript, a PDF or a deck stays an ordinary document, and what differs goes through generic, opt-in pieces: chunk positions (anchors and deep links), per-chunk and per-segment languages, re-cuts on a chunker bump, OpenAI-format model clients, an eval kit and experimental extraction with evidence (`docs/corpora.md`), proven end to end by `examples/corpus`, a synthetic EN/ES/PT corpus of timed talks.

**Who should upgrade:** apps that serve a corpus of long documents with positions (timed transcripts, paged PDFs) or in several languages; apps that want to call OpenAI-compatible embedding, chat or rerank servers (llama-server, vLLM, OpenAI) instead of Gemini; anyone measuring retrieval with a frozen question set; the bench. An app that wants none of these can stay on 0.30.0.

**Breaking:** none. Every addition is optional: a spec without `chunks` makes the same template, SQL and answers, and `Chunker.cut` and `writeChunks` only gain optional arguments. `extract` is experimental and may change in a minor release.

**Migrations:** none from rootstock. An app that turns on `chunks` options in a new graph gets them in its template migration; one that turns them on in an existing graph follows `docs/corpora.md` ("Turning options on later"). Extraction needs the table `extractionSchemaSql` makes, in the app's own migration. On Bun 1.3, concurrent queries on one Bun.SQL client can stall; Bun 1.4 is fine.

### Added

- `graph`: opt-in chunk columns in the template, `chunks: { anchors, language }`. A mapping's `chunk` (and `writeChunks`' new sixth argument) may carry `segments` and `lang`; passage hits carry `passage.anchor`; with `language`, each `tsv_<code>` stems only its own language's chunks. `segmentChunker({ maxChars, maxSpan? })` cuts on segment boundaries (`Chunker.cut` gains an optional second argument), with `joinSegments`, `checkSegments`, `anchorOf`, `chunkSetHash`. Segments may carry `lang`: the chunker splits where it changes, and an undeclared code (`"und"`) stores null (`segmentLangOf`). `recutChunks(tx, spec, chunker, { limit, after?, input? })` is the re-cut pass for a chunker bump; text that did not move keeps its vectors.
- `llm`: `openAiEmbedder` and `openAiChat` over OpenAI-compatible `/embeddings` and `/chat/completions`, with `OPENAI_DEFAULT_RETRY` and `readEmbeddings`. `rerank/scorers`: `httpReranker` `shape: "documents"`, the `/v1/rerank` shape of llama-server, vLLM, Jina and Cohere.
- `tools`: `PackDeps.anchorLink` adds `passage.link` to anchored search hits (listed as untrusted); `templateLink` (token names configurable, e.g. `{start_s}`), `perEntityTemplateLink`, `PackDeps.anchorTemplate` (each document's own deep-link template), `mediaFragmentLink`, `pageLink`, `linkPassages`. `eval` (new subpath): `parseQuestionSet`, `questionSetHash`, `runRecall`, `compareRecall`, `hitsToRanked`, `chatJudge`, `runJudged`, `readVerdict`.
- `extract` (new subpath, experimental): `extractDue` runs generate, quote check, verify, and writes accepted claims with their evidence (quote, offset, anchor) on every edge, kept apart per extractor `name` and replaced per `version`; per-chunk due state with backoff, dead after `maxAttempts`, `redriveExtractions`, usage metered on the run; `extractionSchemaSql`, `extractionCensus`, `unsupportedClaimEdges`.

## 0.30.0 (2026-12-13)

The search and answer-contract release: a vector leg an HNSW index can serve, search in pages and with filters, server instructions and a versioned answer contract, and opt-in pieces for the quality bench (pooling leg, per-document cap and fusion, rerank).

**Who should upgrade:** apps whose vector leg is slow on a large table (with an HNSW index on the embeddings, `halfvec_cosine_ops`, it took about 30 ms instead of 5 s on 719k vectors); apps that want to tell MCP clients how to answer (`serve` `instructions`, `tools` `answerContract`), or to page and filter search; the bench, for the opt-in pooling leg, `perDocument`, `fuseByDocument` and `rerank`. An app that wants none of these can stay on 0.29.0.

**Breaking:** three narrow cases. (1) `graph`: `vectorLeg` now takes the nearest `candidates` vectors first and filters after, so a narrow kind filter, or many archived or stale rows, can leave its list short where it used to be full; the side's `incomplete` and `truncated.vector` say so, and `candidates` and `hnsw.ef_search` raise it. Its SQL text changes, so goldens that freeze it change. (2) `tools`: the pack's output schemas name the new optional `guidance` and citation `sourceDate` fields, so a frozen `tools/list` changes; a tool that answers its own top-level `guidance` must rename it unless it is a one-line string within 300 bytes. (3) `tools`: code that calls an `extraLegs` strategy itself must pass the new third argument (the call's `kinds`). Everything else is opt-in and off by default. Migrations: none. Search date filters need Postgres 16.

### Changed

- `graph`: `vectorLeg`, `search`'s vector leg, takes the nearest
  `candidates(take, kinds, filtered)` vectors (default `take * 4`), then filters, so an
  HNSW index the app adds (`halfvec_cosine_ops`) can serve it: the leg took
  about 30 ms, was 5 s, on 719k vectors. **A narrow kind filter, or many
  archived or stale rows, can now leave the list short, index or not:** the
  side's `incomplete` and `truncated.vector` say so. Raise `candidates` (leg,
  `SearchOptions`, `PackDeps`) and `hnsw.ef_search`. No migration.

### Added

- `serve`: `instructions` (text, or a function of the caller's headers), sent on
  `initialize` and `server/discover`, at most `maxInstructionBytes` (3900); a
  function's bad result is not sent and logs `serve.instructions_failed` (error).
- `tools`: `answerContract`, one versioned text on how to answer, for a client's
  prompt or, through `contractInstructions`, `serve`'s `instructions`. Optional
  envelope fields: `guidance` (pack option, 300 bytes) and a citation's
  `sourceDate` (`PackDeps.sourceDateOf`). All opt-in, no migration; but the pack's
  output schemas name both fields, so a frozen `tools/list` changes. Breaking only
  for a tool that answers its own top-level `guidance`: rename it unless it is a
  one-line string under that size.
- `tools`: search in pages (`PackDeps.paging`: `offset`, `count`, `page`, a
  `guidance` line) and search filters (`PackDeps.filters`, with `surfaceFilter`
  and `dateRangeFilter`; an empty query lists what passes). Off by default:
  search is then byte for byte what it was. Paging reads `maxDepth` (200) rows
  per leg on every search, so it can reorder the first page: measure it first.
  Dates need Postgres 16. No migration, nothing breaks. `graph`: a `filter` on
  `search` and every leg, `listEntities`, `countMatches`.
- `retrieval`: `perDocument(leg, { doc, perDocument?, fetch?, cap? })` wraps any
  `runLegs` leg so at most `perDocument` rows (default 1) per document reach
  its list: it asks the leg for `fetch(take)` rows (default `take * 4`) and
  keeps each document's first rows in the leg's order. Its side is
  `{ inner, incomplete, asked, returned }`, `incomplete` when the over-fetch was full and fewer
  than `take` rows survived. A leg with a lower cap of its own (an HNSW scan
  stops at `hnsw.ef_search`, 40 by default) must be given it as `cap` for
  `incomplete` to see it, unless its side says so (`vectorLeg`); a leg that filters after such a scan can still come
  back short unseen, so turn on iterative scans or raise the setting. `fuseByDocument(lists, { doc, k?, weights?,
  limit?, perDocument?, row? })` fuses named lists by document with reciprocal
  rank fusion; a document's rank in a list counts documents, not rows, and each
  fused document carries its best rows across the lists (above one, `row`
  names a chunk so two legs' copies count once). Pass `undefined` for a leg
  that did not run. Neither changes `search` or the tool pack; the bench
  measures them first.
- `rerank` (new subpath): `rerank(items, { query, scorer, candidate, depth?,
  timeoutMs?, combine?, timers, now?, signal? })` reorders the first `depth`
  items (default 100) of a ranked list by one `Scorer` call and returns
  `{ items, scores, outcome }`. All or nothing: a thrown or rejected scorer,
  the deadline (default 1,500 ms, on injected `Timers`), the caller's abort,
  a wrong count, a non-finite score or a `combine` that throws returns the
  input list unchanged with `outcome.applied: false` and the reason
  (`scorer_error` and `bad_scores` with their error, `timeout`, `aborted`).
  The deadline wins against a scorer that ignores its signal, and the signal
  aborts on the deadline, the caller's abort and a failure, so the calls a
  failed scorer still had going stop. `moves(before, after, n)` lists
  position changes for shadow logging. Types `RerankCandidate`, `Scorer`,
  `RerankOptions`, `RerankOutcome`, `RerankResult`, `RerankMove`,
  `RerankCombineInput`, `RerankFailure`, `RerankRefusal`. Opt-in: the tool pack does not call
  it, and no app's answer changes. Experimental and unmeasured: the bench
  decides whether it stays (and becomes a pack strategy) or is removed.
- `rerank/scorers` (new subpath): `httpReranker` with shape `tei` (Text
  Embeddings Inference `/rerank`; batches of `maxBatch`, default 32, scores
  stitched back in candidate order; `RerankHttpError` with the status) and
  `jevScorer` (one Jev `noul` relevance question per pair, scored by P(yes),
  `concurrency` default 16 per rerank; an unusable answer, timeout, 5xx or
  dropped connection asked once more, anything else not; `onRetry` reports
  each retry, the client's own included; `JevPairError` names the candidate).
  Either one stops its remaining requests when one fails. Give the Jev client
  a `retry`: its `timeoutMs` does not apply here, and the AI SDK's default
  retries wait longer than the default deadline.
- `retrieval`, `graph`, `tools`: an opt-in entity pooling leg. `entityPoolLeg`
  matches pages to the query, pools the documents they link and ranks the
  pool, over reads the app injects; `pooledLinks` builds the link read.
  `graphPoolLeg` is the leg over the target tables, and `poolExtraLeg` serves
  it from the pack's `search` as `entity_pool`. Nothing runs it by default.
  For it, an `extraLegs` strategy may answer a `Leg` (`{ items, truncated }`)
  that reports its own cut, and takes a third argument with the call's
  `kinds`; plain lists behave as before. Breaking only for code that calls an
  `extraLegs` strategy itself: pass the third argument. No migration.

## 0.29.0 (2026-12-12)

The follow-ups release: tracing and abort for search legs, stricter envelope checks, a light `severity` subpath, a lock fence that cannot overwrite another run, a clock-proof queue ack, and Drive version stamps.

**Who should upgrade:** apps that run `runLegs`/`searchPipeline` and want
tracing spans or cancellation; apps that ship rootstock events to a log
backend without loading the MCP SDK (`severity`); every app on the run lock
or work queue (the fence and ack fixes close real races, #41 and #39); apps
that pull a large Drive corpus with `driveConnector` and want unchanged files
and text-less scans skipped (`stamps`, opt-in); apps on unpdf 2.

**Breaking:** three narrow cases. (1) `tools`: an untrusted path that names a
top-level field the answer lacks is now a violation, so a registered tool
fails the call (or tells `onEnvelopeViolation`) where it used to mark
nothing; answer `null` for a field you sometimes leave out, or list the path
only when the field is there. Run your envelope conformance tests before
adopting. (2) `lock`: the fence statement text changes, so goldens that
freeze it change. (3) `source/drive`: a hand-written full `DriveHttpClient`
must add `scanTextless`. Nothing else changes without the new options.
Migrations: none.

- `retrieval`: `runLegs` takes `around(stage, fn)`, a wrapper per leg and step
  (tracing spans), and `signal`, an `AbortSignal`: already aborted, the run is
  refused before any stage; aborted mid-run, no further stage starts, the
  running stages get the signal as their last argument
  (`LegStrategy.run(ctx, take, signal?)`, `StepStrategy.step(ctx, signal?)`)
  and the run rejects with the signal's reason once they settle (it still
  never answers while a stage it started runs). `searchPipeline` takes
  `around`, and the function it returns takes `{ signal }` per call, passed to
  `prepare` and `finish` too. New types `StageWrapper`, `PipelineCall`. The
  built-in graph legs ignore the signal. Without either option nothing
  changes.
- `tools`: an untrusted path whose top-level key the answer lacks is now a
  violation (`untrusted path "x.y" names "x", which the answer does not
  have`): `checkEnvelope` and the conformance kit report it, and a registered
  tool fails the call or tells `onEnvelopeViolation`, as for any other
  violation. A typo there used to mark nothing untrusted, silently. Deeper
  keys are not checked (they may be optional). Breaking for an app that lists
  a path for a top-level field it sometimes leaves out (or sets `undefined`):
  answer `null` instead, or list the path only when the field is there.
- `tools`: `searchTool` refuses an extra leg named `citations` (it throws, as
  for a core leg's name): its `truncated` key would overwrite
  `truncated.citations`, the citation cut.
- `tools`: `onEnvelopeViolation` is documented for what it does: it hears
  every violation, but the SDK's output schema still fails a call whose
  envelope fields have the wrong shape; only problems the schema cannot see
  (a malformed or unknown untrusted path) are served. No behaviour change.
- New subpath `severity`: `eventSeverity` and `ERROR_EVENTS`, loading no
  package (`serve` loads the MCP SDK). `serve` and `usage` still re-export
  both.
- Peer range: `unpdf` is `^1.8.1 || ^2.0.0` (the calls `office-extract` makes,
  `getDocumentProxy` and `extractText`, pass its tests on unpdf 2.1.0 and
  2.2.3).
- `lock`: the fence (L2) writes the fencing row only while its backend holds
  the advisory key (`pg_locks` for `pg_backend_pid()`), so a session that
  lost the key between its try-lock and its fence no longer overwrites the
  row of the run that took the lock in that gap (#41). L2 now always answers
  one row, `pid` and `fenced`; the acquire refuses `CONN` when the fence ran
  on another backend (as before, now without writing) or wrote nothing on
  its own (new message, `actualPid` equal to `expectedPid`). The statement
  text changes: goldens over the fence statement change. No migration.
- `lock`: `ERR_ROOTSTOCK_LOCK_MALFUNCTION` carries `answerField`
  (`"locked" | "pid"`, also in `details`; type `MalfunctionField`) so a
  non-boolean `locked` and an unreadable pid after `locked === true` can be
  told apart (#41). `answer` still holds the raw value of that column. The
  pid case has its own message.
- `lock` tests: `stall.pg.ts` S3 waits (bounded) for the other backend to
  free the lock after its close instead of reading `pg_locks` once (#97).
- `queue`: `ack` deletes a row on its claimed `version` alone. The
  wall-clock `updated_at <= claimed_at` term is gone, so a server clock that
  steps back between an enqueue and a claim no longer turns an untouched
  row's ack into a release (and a rerun). Rows an enqueue touched after the
  claim still release, as before. Breaking: no. Migration: none (the
  `version` column shipped in 0.8.0). Relies on the rule 0.8.0 set: every
  writer of the table runs rootstock 0.8.0 or later; a pre-0.8 enqueuer does
  not bump `version`, and its coalesce into a claimed row would now be
  deleted by the ack instead of caught by the time check (#39).
- `source/drive`: `driveConnector({ stamps })`, opt-in version stamps through
  a `DriveStampStore` (`read(ids)`, `write(id, stamp)`) the app keeps. The
  listing puts a file's last fetched content hash on its ref when the file
  lists as it did then (every listed field, `modifiedTime` and the new
  `md5Checksum` among them, and the `headings` option), so the runner's skip
  before fetch counts it `unchanged` without downloading it; the stored hash
  still decides. A stamp is written only for an outcome a refetch of the same
  version cannot change: text (except a Google Doc with no headings, which a
  failed Docs read looks like), `unreadable`, or a text-less scan; never for
  a file listed with neither `modifiedTime` nor `md5Checksum`. Off by
  default because it needs the app's storage and lowers the run's `fetched`
  count and model reads. The stamp does not cover the client's
  configuration: clear the store after adding a reader, raising a
  limit, or changing the extractor (an `unpdf` major, say) or anything else that
  changes the record a fetch builds, or unchanged files keep their old text.
- `source/drive`: `scanTextless(file)` on the client, true once after a PDF
  with no text layer and no model reader for it (none, or over
  `maxScanPdfBytes`) answered null. Its record's `meta.content` stays
  `"none"`, so hashes do not change; with stamps it is no longer downloaded
  every run.
- `source/drive`: listings ask Drive for `md5Checksum` and `DriveFile` carries
  it when Drive reports one. It is not in a record's fields or hash. Breaking
  only for a hand-written `DriveHttpClient` implementation (not a
  `driveConnector` client fake, where it is optional): it must add
  `scanTextless`. No migration.

## 0.28.0 (2026-12-12)

Whole-document reads: `read` pages a long body, and `search` can hand back short results whole and the top N in full.

**Who should upgrade:** apps that serve the default tool pack and want agents
to read whole documents (the rootstock bench app first), and apps that want
the same reads on their own tables through `retrieval`'s `documentText`.
Apps that use only the envelope helpers (mycel, sendas-graph) see no change.

**Breaking:** only for an app that extends `read` with its own `offset`
input (registration now refuses it) or replaces `read` without its own
description. `search` answers are unchanged unless `PackDeps.documents` is
set; `read` answers gain a `page` field. The pack's descriptions version
changes because `read`'s description changed. No migration.

### Added

- `tools`: whole-document reads (plan item Q2). `read` takes an optional
  `offset` and answers one window of `limits.bodyMaxChars` with
  `page: { offset, chars, length, nextOffset }`, so an agent reads a long
  body page by page; its description says so (the pack's descriptions
  version changes). `PackDeps.documents` (`wholeBelowChars`, `fullTopN`,
  `budgetChars`; off by default) makes `search` answer `documents`: short
  fused hits whole and the top N in full, in rank order, within the budget,
  with `truncated.documents` and `documents[].text` marked untrusted; the
  search description gains `DOCUMENTS_NOTE` when it is on.
- `retrieval`: `documentText` (a window of any table's text column by key,
  optionally only for the top N and short rows), `pickDocuments`, `pageOf`,
  `charLength`, `checkDocumentPolicy`, so an app on its own tables gets the
  same reads.
- `graph`: `readEntity` takes `{ bodyWindow: { offset, maxChars } }` and then
  reports `bodyLength`.

### Changed

- `read`'s body cut now happens in SQL (`substr`), not after fetching the
  whole body; the text it answers at offset 0 is the same. `read` answers a
  new `page` field. The unexported `truncateBody` helper is gone.
- Breaking for an app that extends `read` with an input named `offset`: it is
  a core input now, so registration refuses it; rename yours. An app that
  `replace`s `read` should pass its own `description`, since the default one
  now promises `page.nextOffset`.
- With `PackDeps.documents` set, `search` refuses an extra leg named
  `documents` (its `truncated` key is taken).

## 0.27.0 (2026-12-10)

Search as a pipeline of strategies: rootstock runs the legs, apps supply them.

**Who should upgrade:** apps that run their own search legs and want the
limit + 1 cut, serial or concurrent order and typed per-leg sides from one
place (mycel and sendas-graph adopt it next), and apps building on the target
tables that want the default legs one by one. Apps that call `search` or the
tool pack see no change.

**Breaking:** no. `search` answers exactly as before (same statements in the
same order: entities, passages, the coverage count, vector). The one
observable difference is the error for a non-integer or negative `limit`: it
is now `cutLeg`'s "rootstock cutLeg: limit must be a non-negative integer, got …",
thrown before any statement. No migration.

### Added

- `retrieval`: `runLegs(ctx, stages, { limit, order })` and
  `searchPipeline({ prepare, legs, order, finish })`, with the types
  `LegStrategy`, `StepStrategy`, `Stage`, `LegAnswer`, `LegAnswers`,
  `LegSide`, `LegOrder`, `Prepared`, `RunLegsOptions`, `SearchPipeline`.
  Each leg is asked for `limit + 1` rows and cut with `cutLeg`; a leg that
  answers `null` is absent; steps run between legs in serial order only and
  hand their result on through the run's ctx (`prepare` returns a fresh one
  per call), never a variable shared across calls. A stage name that looks
  like an integer (key order is run order), a step under `concurrent` order
  and a bad limit are refused before any statement runs. `concurrent` waits
  for every leg to settle, then throws the first failure in declared order;
  on a pooled Sql it can hold one connection per leg at once.
- `graph`: the default search legs as built-in strategies,
  `entityLexicalLeg(spec, lexical?)`, `passageLexicalLeg(spec, lexical?)`
  (side `LexicalSide` `{ mode }`) and `vectorLeg(spec, embedder,
  onEmbedError?)` (side `VectorSide` `{ queryEmbedded, embedError? }`, the
  error set when the embed failed; null without an embedder; a wrong-width embedder throws when
  the leg runs). Each is built from what stays fixed for a pipeline and reads
  the per-query `db`, `query` and `kinds` from the run's ctx
  (`GraphLegInput`), so a `searchPipeline` built once with them runs any
  query. `search` now runs them through `runLegs`.

## 0.26.0 (2026-12-10)

One result envelope for MCP tools, settled for the tools an app owns as well
as the pack's, and a conformance kit (`tools/conformance`).

**Who should upgrade:** apps adding the envelope to their own tools, and any app
that registers the pack's tools (`registerGraphTools`). Apps that use neither get nothing new.

**Breaking:** yes, for pack callers: a registered pack tool answers a
not-found as `isError`; an extension answer without `coverage` now fails the
check; citations are deduped, capped and reordered, so goldens over tool
answers change. Type-only: `checkEnvelope` takes any `object`. No migration.

### Changed and added

- `tools`: the envelope (target §7) settled for app-owned tools as well as the
  pack's. Builders `shapeCitations`, `untrusted`, `emptyEnvelope`, and
  `RESERVED_NAMES`, `ENVELOPE_SCHEMA`. Citations are deduped and capped
  (`PackDeps.citations`, default 3 per entity and 50 in all; an entity's first
  is never cut; a cut sets `truncated.citations`), and may carry app keys. The
  untrusted notice is the app's (`PackDeps.notice`). `checkEnvelope` checks
  structure, not the notice's text, takes a tier (`untrusted` or `full`) and
  named exemptions, and requires `coverage` to be present.
- `tools`: a registered pack tool answers a not-found as `isError`,
  `{"error": "<kind>/<slug> not found"}` (it answered a null subject).
  Breaking for a client that read `entity: null`; the call log and metrics now
  count a not-found as not ok. `resolve` and `history` are checked at the
  `untrusted` tier, the rest at `full`, and their output schemas follow. `resolve` lists at most 5 candidates
  and says so in `truncated.candidates`. `registerGraphTools` takes
  `onEnvelopeViolation` to report a broken answer and return it (the output
  schema still fails a call whose envelope fields have the wrong shape);
  without it the call fails, as before. Breaking for an extension (`replace`,
  `appFields`) whose answer has no `coverage`, or an empty notice: it now
  fails the check (the app's own notice text is now allowed). Expect consumer goldens over tool answers to change
  (citations deduped, capped and reordered; `truncated.citations` on every
  answer). Output schemas type the envelope and leave the
  tool's own fields open.
- New subpath `tools/conformance`: `checkCitations`, `checkExtension`,
  `runConformance` (and `checkEnvelope`).
- `tools`: the checks read an answer as it goes on the wire, after one JSON
  round trip (`wireObject`): an `undefined` field is not there to check, and an
  answer that does not serialize to a JSON object is a problem. New `Json` and
  `JsonObject` types for that surface. Type-only: `checkEnvelope` now takes
  any `object` (it took `Record<string, unknown>`), and `ToolCitation`'s app
  keys are `Json`. `Envelope.app` and `ToolExtension` are unchanged.

## 0.25.0 (2026-12-10)

Model reads that wait out throttles: `source/drive`'s `pacedModelClient`.

**Who should upgrade:** apps that read text-less scans or figures with a
model (`vertexReader`, `readWithVertex`, `chunkedPdfReader`). A long scan is
read in page ranges, several at once, and one 429 used to fail the whole
document and waste the ranges already paid for. Other apps get nothing new.

**Breaking:** none. No migration. Nothing changes until an app wraps its
model client in `pacedModelClient`.

### Added

- `pacedModelClient(client, { limiter, sleep, ... })` (`source/drive`): wraps
  a `ModelClient` so every call (each range, each halving, each fallback
  model) spends a token from one bucket, waits out a throttle (429 or
  `RESOURCE_EXHAUSTED`; `Retry-After` when sent, else 15 s, at most 60 s)
  without spending an attempt, and retries a 5xx, a timeout or a reset with
  backoff. A 400, 403 or 404 is rethrown on the first try, so `vertexReader`
  still moves past a missing model. Budgets default to `MODEL_READ_BUDGETS`
  (3 attempts, 8 throttle waits); `onRateLimit` and `onTransient` feed the
  app's log. Also `isModelRateLimit` and `MODEL_RATE_LIMIT_WAIT_MS`.

### Changed

- `fetchModelClient`'s non-2xx error now carries `status` and
  `response.{status,headers}` (same message), so `errorStatus`,
  `retryAfterHeader` and `pacedModelClient` can read it.

## 0.24.0 (2026-12-10)

The holder's half of the push door (`source/push`), for a process that reads
a source only it can reach and pushes to an app's push door.

**Who should upgrade:** a holder process that pushes records or listings to
an app's `receivePush`/`receiveManifest`. Other apps get nothing new.

**Breaking:** none. No migration.

### Added

- `source/push` (#93) (new subpath): the holder's half of the push door.
  `createPushClient` sends records (`pushRecords`) and the complete listing
  (`pushManifest`, with `emptied` and extra listing fields) to an app's
  `receivePush`/`receiveManifest`, never throws, and answers each failure as
  `unknown`, `unreachable`, `refused`, `invalid` or `rejected`.
  `batchRecords` splits a list inside the ceilings. Additive; nothing to
  migrate.

## 0.23.0 (2026-12-10)

`AFFILIATED_WITH`'s role is optional in the core vocabulary (D149 amended).

**Who should upgrade:** apps that write affiliations through the write unit
from sources that state no role (a structured "Company" field, model
extraction). Other apps get no change.

**Breaking:** none for a caller. Behaviour change: a `relate` of an
`AFFILIATED_WITH` with no role used to be refused with "needs a role" and
now writes the edge. An app that relied on that refusal to drop role-less
affiliations must drop them itself. No migration.

### Changed

- `graph`: `AFFILIATED_WITH`'s `role` is optional, so the write unit
  accepts an affiliation a source states without a role (#87).
  `RELATED_TO` between two persons still requires one, and a stated blank
  role is still refused there.

## 0.22.0 (2026-12-10)

Two more sources on the source contract (`source/drive`, `source/slack`) and
the shared Jev client in `llm`.

**Who should upgrade:** apps moving their Drive or Slack ingest or their Jev
calls onto rootstock. Apps that use none of these get nothing new; the
`office-extract` change is safe without `pdf-lib` installed.

### Added

- **`source/drive`** (#81): the Google Drive connector on the source contract.
  `createDriveClient` (listing with pagination and repeated-token guards that
  throw rather than return a partial listing, a breadth-first folder walk with
  exclusions and skips, the changes feed, metadata by id, Docs headings, and
  content for Google-native exports, plain text, PDF and OOXML through an
  injected extractor), paced and retried through `retry`'s envelope;
  `fetchTransport`; model reads of text-less scans and figures
  (`vertexReader`, `readWithVertex`); `anchoredPartUrls` and
  `partPageRanges`; and `driveConnector`, every file under its roots as one
  complete listing. A root that lists zero files makes the listing
  incomplete, so it archives nothing. Bodies over the byte or character caps
  are refused, never truncated.
- **`office-extract`**: `chunkedPdfReader` reads long scans in page ranges.
  `pdf-lib` is a new optional peer, loaded on the first read, so an app that
  imports `office-extract` without it still starts.
- **`source/slack`** (#85): Slack on the source contract's building blocks.
  `createSlackClient` (reads only; 429 and `ok:false ratelimited` waited as
  long as Slack asks, 5xx retried, other refusals thrown as `SlackApiError`),
  `toMessage`, `composeDayDigests` (one digest per channel per UTC day),
  `renderCanvasBody`, `readSlackFile` and `readSlackEvent`. Storage, queueing,
  part packing and the HTTP mount stay with the app; there is no channel-day
  connector yet.

- **`llm`**: `jevClient` (#88), one client for the AI SDK's decision-model
  `experimental_evaluate`, which is injected, so rootstock gains no
  dependency. Question helpers `choice`, `score` and `noul`,
  `validateJevRequest`, `normalizeAnswer` with recovery of a partial
  response (one bad answer costs one question), `readMarketCost`, and
  retries through the client's own `RetryPolicy` or the SDK's.
  `httpStatusOf` also reads `statusCode`; the Gemini clients are unaffected.

No breaking changes, no migrations: no existing subpath changes behaviour.

## 0.21.0 (2026-12-10)

Shared graph reads (#83): the `neighborhood` walk, `incidentEdges` and
`contextPack` with an `around` hook, so two apps can read the graph the same
way.

**Who should upgrade:** apps moving their graph reads onto `graph`, and any
app that uses the default `tools` pack's neighborhood or context pack. Apps
that do not import `graph` or `tools` get nothing new.

### Added

- `neighborhood(sql, spec, rootId, { depth, maxNodes, nodeAttrs? })`: the root
  and every node within 1 or 2 hops over active edges in both directions,
  built hop by hop, plus the induced subgraph over the kept nodes.
  `nodeAttrs` copies chosen attrs keys onto nodes.
- `incidentEdges(sql, spec, id, { perGroup, neighborAttrs?, rank? })`: an
  entity's own edges, newest first, cut in SQL per (edge type, direction);
  `rank(direction)` lets an app add a group key, sort keys and a cap. Null for
  an archived or missing entity.
- `contextPack` takes `around`, which replaces the default depth-1
  neighborhood; its options are checked before the read, and it reports
  `bodyLength`.

### Breaking (0.x minor)

- `neighborhood` keeps the first `maxNodes` by (distance, slug, id) with the
  induced edges, so the default tool pack returns a different node set and
  order than 0.20.0.
- `NeighborhoodNode` and `NeighborhoodEdge` gain a required `attrs`.
- `ContextPack` is generic.
- Bodies are cut by code points, not UTF-16 units (`truncateBody`, `read`
  and `context_pack` now cut at the same place). A body with characters
  outside the Basic Multilingual Plane can come back longer than before.

No migrations.

## 0.20.0 (2026-12-10)

`llm` (#82): one Gemini client for `generateContent` and `embedContent`.

**Who should upgrade:** apps replacing their own Gemini client. Every policy
value is the caller's, so adopting it is a behaviour-neutral swap when the
app passes its current retry numbers. Apps that keep their own client can
skip this version.

### Added

- Transports: `apiKeyTransport` (the key in `x-goog-api-key`, trimmed, and
  scrubbed from every error), `vertexTransport` and `clientTransport` over a
  request client the caller authenticates, so rootstock loads no auth
  library.
- `geminiClient` with a `RetryPolicy` as data (`maxRetries`, `backoffMs`,
  `retryable`, optional `retryAfterCapMs`), `classifyFailure` (this module's
  errors and gaxios-style ones), and a per-call `deadlineMs` that bounds the
  whole call.
- `onUsage`: called once per successful call with input and output tokens
  (output counts candidates plus thinking), attempts and latency.
- `tryGenerate` and `tryEmbed` return `{ ok, attempts }` instead of
  throwing.

Additive. No breaking changes, no migrations.

## 0.19.0 (2026-12-10)

`embed` and `embed/conformance` (#78): the embedding bookkeeping layer
(Stage E). Also source-door fixes (#77).

**Who should upgrade:** apps that store vectors and want one stale-vector
rule, guarded writes and a rewrite ceiling; any app on `source` 0.18.0 (the
#77 fixes change what a push marks as failed).

### Added

- `embed` config slice (`embedSlice`): one entry per vector table (source,
  key, scope, stamp columns, set or row shape, chunking, ceiling), wired into
  `config`.
- `stalePredicate`: the one SQL text for which vectors are stale and why
  (`missing`, `hashDrift`, `modelDrift`, `chunkingDrift`, `incomplete`,
  `unstamped`).
- `census`: read-only counts by reason in one REPEATABLE READ snapshot.
- Guarded writes, `guardedReplaceSet` and `guardedUpsertRow`: stamp exactly
  what was embedded and refuse a write whose source moved; a unique
  violation returns `conflict: true`; an atomic set rolls back fully on
  refusal.
- Run-start guards `assertVectorColumn` and `assertHashFunction`, and
  `rewriteCeiling` (a cap with an override flag).
- `embed/conformance`: DB-backed cases an app runs against its own tables.
- `graph`: `defaultEmbedTable(spec, ceiling)` describes the default
  `chunk_embeddings` table.
- `db`: `connectionLost` is exported and also covers 25P03 and 57P05.

### Changed

- `source` push verdicts retry only transient SQLSTATEs (serialization,
  deadlock, lock and resource waits, timeouts). A failure that belongs to the
  deployment rather than the record (lost connection, dead transaction,
  schema or privilege mismatch: classes 25, 42, 3F, 28, 0A) now fails the
  whole push instead of marking records `error` or retrying forever.
- When a mapping moves a ref to another entity, `loadRecord` archives the
  entity it left unless the same call still upserts it, so a renamed record
  is no longer searchable twice.

No breaking API changes. No rootstock migrations; the embed tables are the
app's own.

## 0.18.0 (2026-12-09)

The write unit (#73) as the shared write path, and `graph`, `source` and
`tools` published as package subpaths.

**Who should upgrade:** apps moving their graph writes onto `writeUnit`, and
apps that want `graph`, `source` or `tools` as subpaths (before 0.18.0 they
were only in the repo). Apps that import none of the three can skip it.

### Added

- `writeUnit(spec, options).apply(tx, actor, ops)`: every graph write checked
  against the vocabulary, taken under one sorted set of transaction advisory
  locks, compared before it is written, and audited with its undo payload.
  New ops `updateEntity`, `unarchiveEntity`, `archiveEdge`; `attrs` merge in
  the database with `attrsUnset`; `touch` to write and audit even when nothing
  changed.
- Options: `edgeRules` (`acyclicRule` ships, none on by default),
  `extensions` (an app's own ops in the same locks, transaction and audit),
  `bodyPatch` (a reverse patch in the audit row) and `labels`.
- `acquireLocks` and `keysOf` for a caller that composes several writes in
  one transaction.
- `db`: `withDrizzleTransaction`, a transaction handle over a drizzle
  transaction the app opened itself.

### Breaking (0.x minor)

- `reconcileListing` emits `archiveEntity` with `unlessActiveRefs` under the
  unit's own guards, instead of counting other refs before the lock.
- `lockKeysOf` is gone (use `unit.keysOf`); a `relate` whose `sourceRef` names
  no active ref is refused; an extension op answers `applied`.
- The unit refuses a transaction that is not READ COMMITTED and a handle that
  is not inside a transaction. Every create maps a unique violation to
  `WriteContentionError`.
- An `apply` call is not atomic on its own: after any throw the caller must
  roll back.

No rootstock migrations. An app moving onto the unit adds the target columns
its schema lacks first (see `docs/target.md`).

## 0.17.2 (2026-12-09)

`source/notion` (#72): the Notion connector on the source contract.

**Who should upgrade:** apps that pull Notion. Additive; no existing subpath
changes.

### Added

- `createNotionClient`: every call a read, paced by your bucket, 429s waited
  and 5xx retried through `retry`'s envelope; HTTP call, clock and timeout
  signal injected.
- A depth-first block walk that labels AI meeting notes and keeps going past
  refused or unshared subtrees, with visible omission markers by default
  (`omissions: "silent"` drops them), plain or Markdown markup, and
  `bodyWithAnchors`.
- The property normalizer and readers (`titleOf`, `sourceStatusOf`, `dateOf`,
  `aiSummaryOf`, `propertiesBody`).
- `notionConnector`: one data source listed by last edit from a watermark,
  records hashed with `contentHashOf`.

## 0.17.1 (2026-12-09)

`serve`'s transport (JSON) entry serves 2026-07-28 MCP requests (#70).

**Who should upgrade:** every app that serves MCP over the transport entry
and wants clients on the 2026-07-28 protocol. Before this, those requests got
`400 Unsupported protocol version`.

### Fixed

- A request the SDK does not treat as 2025-era, and that claims a later
  revision (in the body envelope or the `MCP-Protocol-Version` header), goes
  to a modern-only handler in JSON mode. Every 2025-era answer keeps its
  order and bytes, and the profile deadline still bounds the answer.
- The SDK prints one `console.warn` per process when that handler is built.

No breaking changes, no migrations.

## 0.17.0 (2026-12-09)

Platform close-out: follow-ups across `serve`, `runner`, `migrate`,
`concurrency` and `queue`, plus the target layers and shared retrieval
builders.

**Who should upgrade:** every consumer. Five behaviours change on a plain
bump (below), and the README's "Upgrading to 0.17.0" section says what to
check for each.

### Changed on a plain bump

- `serve`: `/ready` fails closed when a gating probe gives no answer (D116).
- `runner`: a drain stops at the first lock-release failure (D118).
- `migrate`: filename and rootstock trackers refuse sources not sorted by id.
- `concurrency`: `forEachBounded` drains in-flight items when the iterable
  throws.
- `serve`: OAuth scopes resolve after the serving check.

### Added (opt-in)

- `serve`: `logRequestId`, `jwksCacheMs`, probe `logRepeatMs`, `probePool`,
  `eventSeverity` and `ERROR_EVENTS`, `cimdFetch`.
- `migrate`: `migrationsReader`, `isMigrationReady`.
- `runner`: `BeforeSettleContext.reason`, `currentLoadContext` and
  `meterCurrent`, `PULL_BOUNDS`, plan-only sources, `quota: { breaker }`.
- `queue`: `importCursors`.
- `retrieval` (#71): lexical builders (`tsquery`, `allThenAny`,
  `lexicalRanked`), vector builders (`vectorRanked`, `groupByBest`), SQL
  fragments, and the BM25 strategy (`bm25Scoped`, `decideBm25`).
- The graph target v0 (`graph`, `source`, `tools`) and `examples/minimal`
  in the repo (#68); they became package subpaths in 0.18.0.
- `release.yml` publishes only commits on main.

No migrations.

## 0.16.0 (2026-11-20)

callLogRetentionStatus and renderCallLogMetrics (additive)

- `callLogRetentionStatus({ sql, table, retention, slackDays? })` reads both
  ends of `created_at` on the database clock and reports `overdue` when the
  oldest row was more than `keepDays` + 2 days old when the newest was
  written: the lag grows only while pruning keeps failing.
- `renderCallLogMetrics({ prefix, table, counts, status? })` renders the call
  log's counters, and with a status `_retention_overdue`,
  `_retention_lag_seconds`, `_oldest_row_age_seconds` and `_keep_seconds`.
  Alert on `retention_overdue == 1`, paired with an `absent()` rule.

## 0.15.0 (2026-11-20)

runner beforeSettle hook, Run.recordOverride

New
- runPull accepts `beforeSettle(ctx)`: called once after every batch committed
  and the buckets balance, lock gated, row still running. `await
  ctx.override(flag)` writes the flag to the running row before the act it
  allows; `ctx.count`, `ctx.meter`, `ctx.ensureExclusive` (call it inside the
  hook's transaction before commit). Never called on a failed run.
- `Run.recordOverride(flag)`: writes one override flag to the running row at
  once, so a run killed before it settles still shows it.
- Events `runner.before_settle_started` / `runner.before_settle_finished`
  (outcome, ms, the hook's error). Hook-path failures settle with phase
  `before-settle`.

Breaking (0.x minor)
- `Run` gains a required `recordOverride(flag): Promise<boolean>`: hand-written
  Run fakes stop typechecking.
- `PullFailure` gains `{ kind: "before-settle" }`: exhaustive switches (a
  custom `reasonOf`) need the case. `runner.pull_finished.failure` can carry it.
- `RunnerEvent` gains the two before_settle events.
- `runs.record_failed.operation` gains `"override"`.
- `RunnerErrorCode` gains `ERR_ROOTSTOCK_RUNNER_NOT_RUNNING`.
- `runPull` now always passes an options object to `run.finish`.

Advisory
- Brake callers: `await run.recordOverride(flag)` before the act the flag
  allows; `run.override` holds the flag in memory until the run settles.

## 0.14.0 (2026-11-20)

call log retention (breaking)

postgresCallLog prunes its table: rows older than keepDays (7 to 3650) are deleted by the writer, a pass an hour, 1,000 rows a step, at most 20 steps a pass, a minute between passes while a backlog lasts, skip locked across processes. New counters pruned() / pruneFailures(); events usage.call_log_pruned, usage.call_log_prune_failed, usage.call_log_prune_clock_failed.

Breaking: usageSlice requires callLog.retention ({ keepDays } or null) and postgresCallLog requires retention (plus clock when not null). null keeps 0.13 behaviour. Printed configs gain usage.callLog.retention. A table you name needs a unique id and an index on created_at.

## 0.13.1 (2026-11-18)

an unreachable auth server is a JWKS failure

serve's /mcp auth step now answers an auth server it cannot reach with the
profile's bodies.jwksFailure, the same answer it already gave when the
auth server returned an HTTP error or an empty key set. Before, it answered
bodies.internal.

"Unreachable" is what the verifier (Better Auth 1.7.17's requireMcpAuth)
throws when fetching <baseURL>/jwks fails:
- "JWKS fetch failed": the connection was refused or reset, the name did
  not resolve, or TLS failed (Better Auth 1.7.17 throws this where 1.7.8
  swallowed the network error into a 401 challenge). Bun 1.4 and later.
- On Bun 1.3, fetch rejects with a plain Error that Better Auth passes
  through unwrapped: Bun's codes ConnectionRefused (refused or unresolvable)
  and FailedToOpenSocket, and a reset (ECONNRESET with Bun's "The socket
  connection was closed unexpectedly" message). A bare errno code is not
  matched, so a database driver's ECONNREFUSED stays bodies.internal. A TLS
  failure on Bun 1.3 still answers bodies.internal (Bun 1.4 wraps it as
  "JWKS fetch failed"). On Bun 1.3 these codes name no URL, so a custom
  verify's own failed fetch is labelled jwks too.
- jose's JWKS timeout (Better Auth's 5 s race), matched by its code
  ERR_JWKS_TIMEOUT, not its class name, so a minified bundle still matches.

Response bytes that move, by bodies.jwksFailure (from bodies.internal's bytes):
- 503-retry: 503, "Service Unavailable", text/plain; charset=utf-8,
  retry-after: 5.
- 500-empty: 500, no body, no headers (no change when bodies.internal is
  empty-500; otherwise the body and content-type go).
- jsonrpc-500: 500, {"jsonrpc":"2.0","error":{"code":-32603,"message":
  "Internal server error"},"id":null}, application/json;charset=utf-8.
Every other auth throw (including JWKSInvalid, a 200 that is not a key set)
still answers bodies.internal.

Log: serve.auth_threw for these throws now carries jwks: true as well as
authUnreachable: true (0.13.0 logged authUnreachable alone). jwks without
authUnreachable still means the auth server answered with an HTTP error or
an empty set. Alerts keyed on jwks: true will also fire on an unreachable
auth server; key on authUnreachable to tell them apart. The refusal bucket
is still charged for every auth throw.

On Bun 1.4 and later, 0.13.0 already answered refused and reset this way
through "JWKS fetch failed"; on Bun 1.3 they move from bodies.internal to
bodies.jwksFailure in this release.

No consumer code or configuration change. A consumer's adoption PR shows
its goldens unchanged except on this error path, where the change is the
intended one. A new test drives the real Better Auth verifier against a
refused, a reset, an erroring and a stalled /jwks, so an upstream patch that
changes these texts fails rootstock's suite.

## 0.13.0 (2026-11-18)

two serving fixes (F4, F5)

Breaking change: ServeProfile gains required field toolThrow
("message" | "generic"). A typed profile without it no longer compiles,
and createMcpService and installSeams refuse one at build
(ERR_ROOTSTOCK_SERVE_CONFIG). installSeams' `profile` is now
Pick<ServeProfile, "unknownTool" | "toolThrow">, so stdio servers pass it
too. To upgrade, add toolThrow to every ServeProfile literal and to the
profile you pass installSeams; serveSlice does not carry it.

F5: a tool handler's throw no longer has to reach the client
- toolThrow "generic": a throw out of a tool handler is answered with
  {"error":"<tool> failed"}, isError: true, decided where the handler
  throws (an aroundCall hook sees that result too). "message": the SDK's
  isError result with the error's message as its text, the 0.12 bytes.
- The call record keeps the thrown error's message, and its class as
  classified, when usage wiring is present; with no sink, a throw under
  "generic" logs serve.tool_threw {tool, errorClass, message}.
- Not rewritten: a ProtocolError the handler throws (its message still
  reaches the client, including one rethrown from an upstream MCP
  server), a result the handler returns (even with isError), rootstock's
  refusals (per-tool rate limit, busy, scope guard, turn budget, the
  spend ceiling), the SDK's rejections before any handler (unknown tool,
  invalid params) and its output-validation error.
- createMcpService keeps a frozen copy of the profile it validated.

F4: a request whose URL cannot be parsed is refused, not a 500
- Bun hands fetch a bare path in req.url when it cannot build an absolute
  URL: HTTP/1.0 with no Host header, or a Host that does not parse
  (HTTP/1.1 without Host gets Bun's own 400). handle used to throw in
  new URL(req.url) and answer bodies.internal. It now uses URL.parse.
- With a hostCheck: that check's refusal on every path and face, before
  any method answer, logged as the throttled serve.host_refused with
  reason "unroutable".
  "404-text" answers 404 "Not Found"; "sdk-403" answers the SDK's 403
  for that Host header ("Missing Host header" when there is none).
- With hostCheck false: the profile's notFound with the refusal bucket
  charged, as an unknown path; never handed on, even under passUnknown.
  No new profile field.
- Consumers: parse req.url in your own fetch with URL.parse, not
  new URL (the README example does).

## 0.12.0 (2026-11-16)

serve, serve/auth, usage

Breaking change: none (all additive; minor bump for new subpaths).

New subpaths
- `serve`: createMcpService (one handle(req) for an MCP server over HTTP,
  every per-server choice in a ServeProfile), the registerTool seam and
  currentCall handle, installSeams for stdio, limits (rate buckets,
  per-tool buckets, concurrency groups, turn budget), liveness, cached
  readiness probes, SERVE_HARDENING and a draining shutdown.
- `serve/auth`: defineAuth, Better Auth as an MCP OAuth resource server
  (JWT, MCP and CIMD plugins, magic link or Google sign-in, listed
  redirects, rate limiter always on), and checkAuthSecret.
- `usage`: postgresCallLog, prometheusToolMetrics, createSpendCeiling with
  postgresSpendStore (rootstock or day-user-tokens shape), usageWiring and
  errorClassOf. The SpendCharger interface has an optional idle(); the
  shipped ceiling implements it, and shutdown waits for it within flushMs
  before the pool ends.

`runs`
- Exports priceTokens, unpricedNote and type TokenCost; `record` prices
  through priceTokens (runs goldens unchanged).

Golden ids
- The capability vocabulary lists `serve.http` and `serve.stdio`. Adoption
  PRs drop their goldens/serve-support.ts shim on this release.

Migrations (both additive)
- 20261116220000_mcp_calls.sql: rootstock.mcp_calls and its indexes.
- 20261116220001_spend.sql: rootstock.spend.
- They apply on every database rootstock migrates, auth databases
  included, at the first `apply --deploy` after the bump. A rolled-back
  image reports the database ahead and keeps serving.
- A consumer test that pins the applied migration list gains these two ids.
- A consumer with its own public.mcp_calls also gets an empty
  rootstock.mcp_calls beside it; nothing writes there unless the app points
  postgresCallLog at it.

Config
- defineRootstockConfig takes optional `serve` (serveSlice: body limits,
  deadline, idle timeout, shutdown, limit and probe numbers) and `usage`
  (usageSlice: call log table and buffer, keepArgs/keepOutput, spend unit,
  ceiling and store). Each prints only when given, so a config without them
  prints byte-identically. New built-in invariants: serve-deadline-idle,
  serve-probe-timeout, usage-spend-prices. The slices are config and print
  only: the app passes their values to createMcpService itself.

Peers (all optional): @modelcontextprotocol/server >=2.4.0 <3,
better-auth, @better-auth/mcp and @better-auth/cimd >=1.7.17 <1.8,
zod ^4.5.4. An optional peer that is installed must still satisfy its
range even where serve is unused, so an app on better-auth below 1.7.17
gets a peer warning until it bumps.

## 0.11.0 (2026-11-15)

runner (pull runner, plan mode, queue drain)

New subpath @buritica/rootstock/runner: runPull (fetch outside the transaction, one batch transaction per batch with its cursor, quarantine, quota breaker, run record), planPull (writes nothing) and drainQueue (per-source lock, archival cap, contention brake, interrupt, fatal stop).

Breaking (queue): extendClaim now extends whenever the claim's token still holds. "changed" now means "extended, and new work arrived since the claim, so the ack will release rather than delete". It used to mean "not extended". queue.claim_extended gains `changed: boolean`. Every enqueuer of the table must run rootstock >= 0.8.0. Nothing else breaks.

## 0.10.0 (2026-11-13)

bm25Query candidate budget

bm25Query takes an optional `budget` input and its result gains a `setBudget`
field (`{ text } | null`): a `set local` statement to run before the query, since
the lakebase_bm25 index caps candidates before SQL `limit`. Additive for callers.

Breaking on 0.x (minor bump): code that constructs a `Bm25Query` literal by hand
must add `setBudget: null`.

## 0.9.0 (2026-11-12)

retrieval subpath

New subpath `@buritica/rootstock/retrieval`: `bm25Query` builds a top-K BM25
statement for a lakebase_bm25 index (the lakebase_text Postgres extension), and
`reciprocalRankFusion` merges ranked lists by position. Additive; no breaking
changes.

## 0.8.0 (2026-11-10)

runs and accounting, queue claim fence, lock block mode (Stage D, D1)

New subpath `@buritica/rootstock/runs`:
- a run record (startRun, finish/discard, runsSnapshot, pruneRuns),
- an accounting identity and integer micro-dollar cost,
- quarantine (quarantine, quarantineSafe, pendingQuarantine, resolveQuarantine),
- freshness verdicts (verdictFor, pushVerdictFor),
- a proportional brake, a windowed budget, a scope guard and a consecutive breaker,
- a runs slice in defineRootstockConfig with three built-in invariants
  (runs-lock-table, runs-job-locks, runs-stale-heartbeat).
Three additive migrations: rootstock.runs, rootstock.quarantine, and two
columns on rootstock.work_queue (version, claim_token).

Breaking on 0.x (minor bump):
- queue: claim rows gain `claim: { token, version }`; ack, fail and the new
  extendClaim take it and refuse without it. ack and fail take a
  `Transactor | TxSql` scope instead of a bare Sql. The queue slice gains the
  required `ackLockTimeoutMs`. depth's buckets are disjoint (`claimed` counts
  only unexpired claims). A consumer's own queue table needs the two new
  columns (`version bigint NOT NULL DEFAULT 0`, `claim_token uuid`) before
  the bump deploys; start that migration with SET lock_timeout = '5s'.
- Texts: the lock's WAIT text changes for both wait modes.
- Event unions widen. LockEvent gains lock.fence_missing,
  lock.probe_stalled and lock.connection_check_unavailable, and
  lock.wait.mode widens to "poll" | "block". QueueEvent gains
  queue.ack_contended and queue.claim_extended, and queue.lost.operation
  widens to "ack" | "fail" | "extend". Exhaustive switches need new cases.
- LockSession gains an optional destroy(); the two shipped session helpers
  implement it, and a hand-built session without it falls back to close().
  A wrapper that spreads a shipped session and overrides only close is
  skipped on a block-mode abort: wrap destroy too.
- RootstockLockError.details for ABANDONED carries waitedMs.
- Nothing else breaks. A config without `runs` prints byte-identically to
  0.7.0's apart from the queue slice's new key.

Contract amendments in this release (w4d §20):
- A1/A4: quarantineSafe runs each attempt in its own savepoint and falls
  back only on payload-shaped failures.
- A9/A18/A35: a running row whose fence has not beaten for
  staleHeartbeatSeconds reads interrupted. The config holds the bound at
  >= 6 x probeStallSeconds + endTimeoutSeconds + 1 + 2 x heartbeatSeconds
  (426 for 30/60/5), so a run that survives a lock recovery never reads red,
  and the age is read on the database's clock. Start the lock's keepalive
  for every run.
- A36: runs.lockTable defaults to the lock slice's table.
- A37: call ensureExclusive at least once every staleHeartbeatSeconds in a
  long phase; the keepalive does not beat through a stalled session alone.
- A11: a refused finish records NULL buckets and reconciled.
- A13/A24/A25: finish retries its write up to twice, each after
  deps.sleep(1000), on a connection-class failure (RunsDeps.sleep is
  optional). A retry that finds no running row reads the run's own row back,
  so a write that committed before the connection dropped counts as written.
- A26: a partial index keeps pruning fast after a large history copy.
- A14/A28: lone UTF-16 surrogates in scope and excludedReasons refuse
  INPUT, and excludedReasons is held to maxScopeBytes.
- A15/A34: block mode needs PostgreSQL 14+. On a server that refuses
  client_connection_check_interval with 22023 (anything but Linux), it
  waits without the check.
- A31/A33: an abort that lands during the fence gives the lock back and
  refuses ABANDONED; a stalled restore or an unhonoured lock_timeout ends the
  session with destroy().
- A38: over Bun.SQL before Bun 1.4.4, a block-mode abort refuses
  ABANDONED only once lock_timeout fires or the lock is granted:
  close({ timeout: 0 }) waits for the in-flight statement there.
- A22/A23: no `runs` key prints when the slice is absent; tables print as
  { schema, name }.

Rollback: 0.8.0's migrations are additive, and 0.7.x code ignores the new
tables and columns. Fix forward on 0.8.x.

## 0.7.0 (2026-11-07)

a stalled lock probe recovers on a fresh session (#41, #42)

A gate probe that hangs past probeStallSeconds now closes the stalled
session, opens a fresh one, ends the run's own stalled backend when
pg_locks and the fencing row show it still holding the lock, and claims
there, instead of refusing UNVERIFIABLE at once.

Breaking on 0.x (minor bump):
- LockEvent gains lock.session_replaced, lock.stalled_backend_terminated,
  lock.terminate_failed, recovery_refused.stalledPid, and the end_failed
  phase "recovery". Exhaustive switches over LockEvent need new cases.
- acquireRunLock's open is called once per stalled recovery too, so it
  must return a session on a new client on every call.
- A gate call can block for about 6 x probeStallSeconds + endTimeoutSeconds.

## 0.6.0 (2026-11-06)

run lock, work queue and cursors (W4 Stage C)

- New subpath `lock`: a fenced run lock on a dedicated single-connection
  session (try-lock then a fence with a pid check, a keepalive with a stall
  guard), `ensureExclusive()` to gate every write phase, poll-mode waits, a
  bounded `release()`, named lock groups, and lock-session helpers for
  postgres.js and Bun.SQL.
- New subpath `queue`: a durable work queue (debounced, coalescing enqueue;
  `SKIP LOCKED` claims that reclaim expired claims; ack, fail with a backoff
  ladder and dead-letter, `retryDead`, `listDead`, `depth`) and cursor tables
  in text or jsonb mode.
- Config: lock and queue slices, and the `lock-profile-single` invariant.
- Migrations (additive): `rootstock.run_locks`, `rootstock.work_queue`,
  `rootstock.cursors`. The lock needs a direct database endpoint, not a
  pooler; the README lists the grants an app role needs.

## 0.5.1 (2026-11-06)

order check and status use apply order (#36)

Fixed:
- checkMigrationOrder: for an sql-folder source, a new file must sort after
  main's newest file by name, the order files apply in. A renamed file keeps
  its old numbered name as its key, so 0.5.0 let a file stamped before main's
  newest renamed file pass, and it would apply mid-history on a fresh
  database. A rename made on the branch is judged in the branch's order; a
  stale branch (stale-base) is still judged by main's names.
- migrationStatus: a source's outOfOrder list uses the same apply order.
- A non-integer drizzle key is refused with ERR_ROOTSTOCK_MIG_SRC instead of
  a bare SyntaxError; one rule (any safe integer, negative included) for the
  order check and status.

Behaviour note: older-than-main can now fire on a branch that passed under
0.5.0. The finding codes and OrderFinding shape are unchanged; the
older-than-main detail text changed. outOfOrder stays informational.

## 0.5.0 (2026-11-04)

migration safety (W4 Stage B)

New: applyMigrations, migrationStatus, renderMigrationStatus, migrateCli,
drizzleJournal(From), sqlFolder(From), drizzleTracker, filenameTracker,
checkMigrationOrder, gitMainReader, timestampRenames, assertThrowawayDb,
slice.accepted.

Breaking (0.x minor):
- migrateSlice: `ahead` is gone. rootstockMigrationStatus.red always counts
  ahead (D48).
- applyRootstockMigrations no longer runs as one transaction: each file
  commits on its own, so a failure leaves earlier files applied and a re-run
  continues. Its AHEAD text changed; ApplyReport.ahead is always empty
  (deprecated); alreadyApplied includes files another applier ran first.
- rootstockMigrationStatus now reads through the shared engine: a malformed
  schema_migrations refuses with ERR_ROOTSTOCK_MIG_TRACKER_SHAPE, and a slice
  acceptance of exactly a (recorded, current) pair hides that tamper.
- MarkerRule takes { baseline?, legacy?: { prefix, through } }.
- Wrapper callers can now get ERR_ROOTSTOCK_MIG_ISOLATION (non read-committed
  default isolation).

## 0.4.0 (2026-10-23)

#30 contract follow-ups (0.x minor bump, breaking text/order changes). Slice parsers share one core: unknown keys are refused first, non-objects refuse with 'must be an object', NaN/Infinity print as-is. Transactor: ERR_ROOTSTOCK_* error codes, TransactorHooks (onWait, onRollback), and an unclaimed failed savepoint now fails its scope.

## 0.3.0 (2026-10-22)

W4 Stage A (db, migrate, concurrency, config). 0.x minor: new subpaths ./db, ./migrate, ./concurrency, ./config; breaking per 0.x rules.

## 0.2.1 (2026-10-20)

`golden`: the capability ids `db.migrate`, `concurrency.map` and `config`
(additive), so consumer goldens can name the data-layer modules before they
exist.

## 0.2.0 (2026-10-15)

retry and slack (W3)

retry: pacedRetry (backoff curve and success/exhaustion hooks injected),
retryAfterMs, createTokenBucketPacer, isRateLimitExhausted,
mentionsRateLimitExhausted. slack: paginateSlackCursor. Every clock, timer
and I/O is injected. Proven byte-neutral against the consumers' transport
goldens on the release candidate.

## 0.1.1 (2026-10-14)

transport.retry and transport.slack capability ids (additive)

## 0.1.0 (2026-10-13)

first shared capabilities

Subpaths: golden (hardened harness), hash, chunking-version, normalize,
slugify, split, webhook-verify, office-extract, grounding-quote.

Breaking vs 0.0.1 (harness): a throwing golden case exits 3 (was 1) with
an ABORT line; capture fails closed if git errors.

Proven byte-neutral against every consumer's goldens on the release candidate
(DO-NOT-MERGE consumer PRs). Notion signature check is strict by design.

## 0.0.1 (2026-10-03)

golden harness
