# Adding a source: connector, loader, job

A new source is three pieces. The host (`runConnector`, subpath `source`)
brings the run record, the lock gate, batches, the skip before fetch,
quarantine, the cursor, listing safety, outage stops and re-drives. The app
takes the run lock and starts its keepalive (see the run below).

1. **A connector** says what the source holds and fetches one record.
2. **A loader** writes one record into the app's tables. rootstock's
   `graphLoader` writes the target tables through the write unit; an app
   with its own tables writes its own.
3. **A job** in the runs config (the job is also the cursor and quarantine
   key; carry the instance in it, such as `rows:<database>`). Give each
   instance its own `surface` too, such as `wiki:<space>`: `graphLoader`'s
   `held` answers every live record of the surface, so two instances on one
   surface read each other's records as absent.

## The connector

```ts
const connector: Connector<MyRef, SourceDoc> = {
  surface: "wiki",
  capabilities: { incremental: true, canBeComplete: true },
  hashRule: fieldsV1, // or bodySha256V1, or opaque("lastEditedTime")
  cursorOf: (ref) => ref.cursor,
  async list(cursor, mode) {
    // mode "sweep": cursor is undefined; list everything.
    return {
      refs,
      complete: cursor === undefined ? true : { complete: false, reason: "from a watermark" },
      gone, // ids the source says it removed (trash, a delete event), when it says so
      // present: ids shown but not in refs (excluded, unplaceable); added to the refs' ids
      // empty: "declared" only when the source proves it is empty
    };
  },
  fetch: async (ref) => ({ externalId: ref.externalId, nativeId: ref.externalId, contentHash, title, body, url, updatedAt, meta }),
  classify: (err) => (isNotFound(err) ? "gone" : isRateLimit(err) ? "throttled" : "transient"),
  confirm: async (id) => readOne(id), // optional, one cheap read: "present" | "gone" | "unknown"
  refOf: async (id) => refFor(id), // optional, for re-drives: a ref, or null
};
```

Rules a connector keeps:

- **Completeness is the connector's to say.** Say `complete: true` only when
  absence from the listing means the source removed the record. A listing
  from a cursor, a root that listed nothing (a revoked share looks the same
  as an empty folder), or rows that could not be read are not complete. A
  connector whose `capabilities.canBeComplete` is false never says
  `complete: true`: the host fails the run at `list` if it does. `excluded`
  counts are reported, but only `complete` decides.
- **Never return a partial listing as whole.** A walk that hits its page
  ceiling throws.
- **A ref's `contentHash` is current or absent.** A stale one equal to the
  stored hash skips the record and resolves its quarantine row.
- **`list(cursorOf(r))` returns every ref after `r`**, including ties at a
  truncated timestamp.
- **An id must fit the quarantine's cap.** When even the truncated
  quarantine row can't be written, the batch rolls back and the run fails
  (`batch`) there, with a batch `Loader` as with an `OwnLoader`. An id longer
  than `maxPayloadBytes` never fits, so every run stops at that batch: raise
  the cap or keep the ref out of the listing (README, runner invariants).

## The loader

```ts
const loader: Loader<SourceDoc> = {
  surface: "wiki",
  commit: "batch",
  hashRule: fieldsV1, // the connector's rule: runConnector refuses another
  maxBatch: 25, // optional: runConnector refuses a batchSize over it
  open: (run) => ({
    existing: (ids) => storedHashes(ids), // a hash only for a fully loaded record
    load: async (doc, ctx, { sql, native }) => { /* write in the savepoint */ },
    settled: async ({ committed, ids }) => { /* release claims, flush counters */ },
  }),
  held: async () => heldRefs(), // with weight when the brake counts parts
  applyArchival: async (d, { ensureExclusive }) =>
    tx.begin(async (t) => {
      /* park d.park, unpark d.unpark, archive d.archive and d.gone */
      await ensureExclusive(); // the transaction's last statement
      return { archived, parked, unparked };
    }),
};
```

On the target tables, `graphLoader` is that loader. Pass it the connector's
rule (`hashRule: connector.hashRule`; its default is `fieldsV1`) and `tx`
(without `tx` it has no `applyArchival`, so a policy is refused up front).
A doc whose `externalId` differs from its `nativeId` is quarantined.

```ts
const loader = graphLoader({
  spec, unit, mapping, actor, chunker, sql: tx.sql, tx,
  surface: connector.surface,
  hashRule: connector.hashRule,
});
```

## The run

```ts
const lock = await acquireRunLock(openLock, lockConfig, "wiki", lockDeps);
try {
  lock.startKeepalive();
  const report = await runConnector(
    {
      job: "wiki", mode: "incremental", connector, loader,
      policy: { archival: { graceMs: 0, wouldRefuse }, confirm: true },
      tx, runs, quarantine, cursors, lock, batchSize: 25, fetchConcurrency: 4,
      outage: breaker, // one outageBreaker({ limit }) shared by the app run's instances
      redrive: true, // at most 1,000 ids; or { max }
    },
    // confirm: true needs connector.confirm; without one the run is refused up front.
    { runs: { now, randomUUID } },
  );
} finally {
  await lock.release();
}
```

How a run ends:

- **Refused pass.** Listing safety refused (`empty`, `brake` or
  `all-vanished`): the run fails with `ListingRefusedError` (its `decision`
  says why), or, with `onRefused: "note"`, the reason goes on the run row.
  Evidence `gone` is still applied (unless the brake counted it, or, for
  `all-vanished`, unless it alone covers every held id); the message says
  what was archived. A given `onDecision` takes over: the default throw
  does not happen. On call: the error's `decision` (`planned`, `held`,
  `refused.reason`, `apply`) and the run's report hold the detail; the run
  row holds only the message, because the host counts nothing on it (count
  `decision` and `applied` in `onDecision`, as `examples/minimal` does).
  After checking the source, let one pass through with `policy.override`
  (`{ flag, given: true }` for that run; the flag is recorded on the row
  before anything is archived). `empty: "declared"` is for a source that
  proves it is empty, `allowAllVanished` for one whose every record really
  went.
- **Tripped breaker.** The run fails with `OutageStoppedError` (its `state`
  says where it tripped); `onOutage` replaces that (a hook that returns
  leaves the row `ok`: call `ctx.reason` to say why). Listing safety is
  skipped and the cursor is held, so the refs the breaker skipped are listed
  again next run. The breaker never resets: build one per app run, shared by
  that run's instances; one kept for the process's lifetime fails every
  later run. Re-driven fetches never feed it.

Listing safety's order: evidence (`gone`), completeness, grace and the
brake, confirm (a throw counts as `unknown`; it never lifts the empty
refusal, only `empty: "declared"` does), then all vanished (absence plus
evidence covering every held id; it runs on incomplete listings too).
Re-drive rides along a listing that has refs and is skipped when the
listing is empty; an id whose `refOf` throws, answers null or answers
another id is skipped, counted in the report's `redriveSkipped`, and stays
pending.

Schedule `listMode: "sweep"` now and then for an incremental source: only a
complete listing archives by absence. A sweep fetches every ref whose
listing carries no `contentHash` (Notion's don't) before it can skip it as
unchanged, so on a large source at a rate limit it can take hours. `planConnector` answers what a run
would do, writing nothing.

## Given records: webhooks and push batches

`ingestRefs` runs given refs (a webhook names a page; each is fetched
through the connector) or given docs (a push batch, already in hand) into
the same loader, as one run with its own row. Nothing is listed, no cursor
is read or written, and nothing is archived. A failure quarantines like any
run's, and a later write resolves it.

```ts
// "wiki:webhook" is declared in the runs config like any job: its lock and
// its modes, "push" among them.
const report = await ingestRefs(
  {
    job: "wiki:webhook", mode: "push", refs: [{ externalId: pageId }],
    connector, loader, tx, runs, quarantine, lock, batchSize: 1,
    screen: async (ref) => (await crawled(ref.externalId)) ? null : "not crawled",
    onFetchError: (ref, err, kind) => log.warn({ id: ref.externalId, kind, err }),
  },
  { runs: { now, randomUUID } },
);
for (const v of report.verdicts) reply(v.id, v.status, v.reason);
```

`fetchConcurrency` defaults to 1. `onFetchError` hears each fetch failure
for the app's log (a throw or rejection there is ignored). In docs mode
`screen` takes the doc.

One verdict per input, in input order:

- `indexed`: written by a committed batch.
- `unchanged`: the stored hash matched (after the fetch, or before it when
  the ref carries `contentHash`), or a rename claim took it.
- `skipped`: `screen` gave a reason (counted as excluded on the row under
  that reason; a NUL in it becomes U+FFFD), or the id repeats another
  input. Refs keep the first occurrence; docs keep the last, the newest in
  a push.
- `retry`: a fetch failure the connector classifies `transient`,
  `throttled` or `exhausted`; a batch that rolled back; a run that stopped
  before the record settled (lost lock, a quota stop: the breaker's batch
  commits through the tripping record, and every record after it answers
  `retry`); a `screen` throw (every record but duplicates and invalid ids,
  those it already screened out included, since a retry screens them
  again; the row reads "list failed: ingestRefs: screen threw"); a
  committed batch whose counts disagree with an inferred `unchanged`
  (reason "verdict unknown"); or a load throw that is write contention, a
  `quota` error (reason "quota", tripping or not), a lost connection, or a
  SQLSTATE a later attempt outlives (`40001`, `40P01`, `55P03` and the rest
  `receivePush` retries) or that is the deployment's fault (classes `25`,
  `42`, `3F`, `28`, `0A`, which `receivePush` fails whole on), or
  `loadVerdict` said so.
- `error`: any other fetch failure (`gone`, `denied`, `bad-record`), a
  fetched doc for another id or none (quarantined), an id containing NUL
  (left out of the run, counted as excluded under "invalid id"), or any
  other load throw (`loadVerdict` can answer `retry` instead; a throwing or
  malformed `loadVerdict` falls back to the default, its reason ending
  " (loadVerdict failed)").

Reasons are fixed-form and never carry an error's own text. Bad input
throws before any I/O: both or neither of `refs` and `docs`, an empty id,
a `batchSize` or `fetchConcurrency` outside `PULL_BOUNDS`, a non-batch
loader or a `batchSize` over its `maxBatch`, and, for refs only, a loader
that does not fit the connector (surface, hash rule). Docs mode has no
connector, so nothing checks the hash rule: a producer must hash pushed
docs under the loader's rule.

`ingestRefs` can throw with no verdicts:

- `ERR_ROOTSTOCK_RUNNER_START` (or `ERR_ROOTSTOCK_RUNNER_INPUT`): there is
  no run row. `startRun` refused, for instance a job, mode or lock the runs
  config does not declare: a configuration fault every retry repeats.
  Alert; don't retry blindly.
- Any other error after the row settled `threw` (such as a failed read of
  the job's pending quarantine rows): answer every input `retry`.

The job and its lock:

- The job is the pull's own (its quarantine rows then resolve on either
  path) or its own, `<job>:webhook`, declared in the runs config with its
  lock and the mode you pass, like any job. On the pull's own job, webhook
  runs sit in its run history: a freshness check on that job should filter
  by mode, or use `<job>:webhook`.
- Take the same lock the pull job takes, so a webhook and a crawl never
  interleave. A crawl can hold it for hours: a webhook worker that finds it
  busy answers the sender `retry` (or 202 and queues the refs) rather than
  block past the sender's HTTP timeout.
- One `ingestRefs` call per held lock at a time: concurrent calls must not
  share one `RunLock` handle.

An own-commit loader is refused: it runs under `runConnector` only.

## Own-commit loaders

A record too large for one transaction (a document split into thousands of
parts) takes an `OwnLoader`: `commit: "own"`, and a `load(doc, ctx)` that
opens its own transactions. `runConnector` and `planConnector` take one
wherever they take a `Loader`.

```ts
const loader: OwnLoader<Doc> = {
  surface: "files",
  commit: "own",
  open: (run) => ({
    existing: (ids) => storedHashes(ids), // null while a load is half done
    load: async (doc, ctx) => {
      await tx.begin(async (t) => { /* clear the stored hash */ await ctx.ensureExclusive(); });
      for (const part of partsOf(doc))
        await tx.begin(async (t) => { /* write part */ await ctx.ensureExclusive(); });
      await tx.begin(async (t) => { /* store doc.contentHash */ await ctx.ensureExclusive(); });
    },
  }),
};
```

The run can die between any two of the load's commits, so a loader keeps
these rules:

- **Clear the hash first, store it last.** Otherwise a source that goes back
  to its earlier version matches a half-written record, which is then
  skipped as unchanged for good. A loader may skip the clear only when the
  source's hash never returns to an earlier value (an edit time).
- **`ctx.ensureExclusive()` is the last statement of every transaction.** A
  refusal ends the run `lost-lock`, even when the load catches it.
- **Loading the same doc twice is safe.** A half-loaded record is loaded
  again from the start.

What differs from a batch run:

- `fetchConcurrency` is the number of records in flight, each fetched and
  then loaded by one worker, so a slow record holds up no other and only
  that many docs are in memory. Several loads run at once: a loader that
  can't take that is run with 1. `batchSize` is only how many ids
  `existing` is asked about at a time.
- After each record's load, one short transaction writes its quarantine or
  resolve row and the cursor. The cursor covers the longest finished run of
  records from the start of the listing, so a record that finishes early
  never moves it past a slower one.
- A load that throws is quarantined; what it had already committed stays.
  When even the truncated quarantine row can't be written
  (`runs.record_failed`), the run fails (`batch`) there, so the cursor never
  passes a record with no row.
- `settled` hears each load, not each batch. `tryRepoint` is not available.
- The outage breaker and the quota breaker count "in a row" in the order
  records finish.
- If the runner's own transaction for a record fails, the run fails
  (`batch`) with that record loaded but not counted, and the next run finds
  it unchanged. `runner.batch_rolled_back` is never emitted; the run's
  report and row carry the failure.

## A source only a holder can reach

Some sources live where the app can't go: a folder on someone's machine, a
local database. The process that can read one is its holder. It runs the same
connector with `runHolder` (`@buritica/rootstock/source/push`) in place of
`runConnector`, and the loading happens in the app, behind the push door.

```ts
const report = await runHolder({
  connector: notesFolder,
  toRecord: (doc) => ({ id: doc.externalId, contentHash: doc.contentHash, updatedAt: doc.updatedAt, body: doc.body }),
  client: createPushClient({ baseUrl, token, http: fetch, timeoutSignal: (ms) => AbortSignal.timeout(ms) }),
  state,
  now: () => Date.now(),
  manifestEveryMs: 10 * 60_000,
  maxRecords: 400,
});
```

One pass:

1. The connector lists. Every ref carries its current hash (a ref without one
   throws). An id in `present` with no ref is there but was not looked at, and
   stays in the manifest at the hash the state holds. That is how a pass that
   checks only a few changed files still sends the complete listing.
2. In a listing that may be sent, a state row the listing no longer has is a
   removal. It is marked owed, then forgotten.
3. The manifest goes out when a removal is owed, on a first pass, or when
   `manifestEveryMs` has gone by. An incomplete listing sends none. An empty
   one goes out only when the connector declares the source `empty`. On a
   first pass, a listing with a `present` id it gives no hash for sends none
   either: with no state, that id may be one the app holds, and leaving it out
   would read as its removal.
4. The records to push are the changed ones, the ones whose last verdict was
   `retry` or `error`, and whatever the app's `stale` list asks for. On a first
   pass `stale` is the whole answer, and the rest is recorded as held without
   a push.
5. Bodies are fetched and pushed a batch at a time. A batch's rows are stored
   with no verdict (`error`) before it goes and with the app's verdicts when it lands,
   so every id the app may hold has a row even if the pass dies in between. A
   failed batch ends the pass.

No body goes ahead of a manifest that owes a removal: if that manifest fails,
the pass sends nothing more. A renamed record's new id then never arrives
while the app still thinks the old one is current, so the app can repoint it
instead of storing it twice. An incomplete listing can't report a removal at
all. When it names a `gone` id the state still has, bodies wait too.

`HolderState` is the holder's own store: a row per id (hash, last verdict,
time) and two marks. Run one pass at a time over it. A small source whose
connector hashes every id it lists can pass `memoryHolderState()` each time
and let the manifest do the work. Every pass is then a first pass, so a
listing that leaves an id unhashed would send nothing.

`runHolder` alerts nobody. The report says what the manifest answered, which
records landed, and which didn't and why (`held`, `deferred`, `unread`,
`oversize`, `unsent`, `unanswered`). An incremental caller looks at those ids again next
pass, `oversize` ones only once they shrink.

## Not built yet

The push door rebuilt on `ingestRefs` (`receivePush` keeps its own path, and
no app calls it today), and the conformance kits.
