# Adding a source: connector, loader, job

A new source is three pieces. The host (`runConnector`, subpath `source`)
brings the run record, the lock gate, batches, the skip before fetch,
quarantine, the cursor, listing safety, outage stops and re-drives.

1. **A connector** says what the source holds and fetches one record.
2. **A loader** writes one record into the app's tables. rootstock's
   `graphLoader` writes the target tables through the write unit; an app
   with its own tables writes its own.
3. **A job** in the runs config (the job is also the cursor and quarantine
   key; carry the instance in it, such as `rows:<database>`).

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
      // present: ids shown but not loaded (excluded, unplaceable), when there are any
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
  as an empty folder), or rows that could not be read are not complete.
- **Never return a partial listing as whole.** A walk that hits its page
  ceiling throws.
- **A ref's `contentHash` is current or absent.** A stale one equal to the
  stored hash skips the record and resolves its quarantine row.
- **`list(cursorOf(r))` returns every ref after `r`**, including ties at a
  truncated timestamp.

## The loader

```ts
const loader: Loader<SourceDoc> = {
  surface: "wiki",
  commit: "batch",
  maxBatch: 1, // when one load's locks must not interleave with another's
  open: (run) => ({
    existing: (ids) => storedHashes(ids), // a hash only for a fully loaded record
    load: async (doc, ctx, { sql, native }) => { /* write in the savepoint */ },
    settled: ({ committed, ids }) => { /* release claims, flush counters */ },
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

## The run

```ts
const report = await runConnector(
  {
    job: "wiki", mode: "incremental", connector, loader,
    policy: { archival: { graceMs: 0, wouldRefuse }, confirm: true },
    tx, runs, quarantine, cursors, lock, batchSize: 25, fetchConcurrency: 4,
    outage: breaker, // one outageBreaker({ limit }) shared by the app run's instances
    redrive: true,
  },
  { runs: { now, randomUUID } },
);
```

Schedule `listMode: "sweep"` now and then for an incremental source: only a
complete listing archives by absence. `planConnector` answers what a run
would do, writing nothing.

## Not built yet

Own-commit loaders (a record written in several transactions), a run over
given records for webhooks and push batches (`ingestRefs`), the holder side
(`runHolder`), and the conformance kits.
