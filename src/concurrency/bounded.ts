// biome-ignore format: the body is carried verbatim, so its line breaks are part of it
export interface BoundedOptions<T> {
  /** Maximum items in flight. Must be a positive integer. */
  width: number;
  /**
   * Awaited in item order BEFORE the item is dispatched: an exclusivity gate,
   * for a caller that has one. A throw aborts the pass without dispatching
   * the item.
   */
  before?: (item: T) => Promise<void>;
}

/**
 * Run `run` over `items`, at most `options.width` at a time.
 *
 * - At most `width` items are in flight, ever. A new item starts the moment
 *   one finishes, so one slow item cannot idle the others.
 * - `before` is awaited in item order, before its item is dispatched. Gating
 *   inside the worker would let up to `width` items start against a gate
 *   nobody had re-checked yet, and gating once for the whole pass would miss
 *   a gate that stops holding partway through. A gate does not see the
 *   previous item's `run` start: each `run` begins a microtask after its
 *   dispatch, so `before` of the next item can run first. A gate is not a
 *   lock between consecutive items.
 * - The first throw, from `before` or `run`, aborts the pass: nothing new is
 *   pulled, gated or dispatched after it. In-flight items are allowed to
 *   finish, because killing them mid-write leaves half-done work, and then the
 *   first error is rethrown (a nullish first throw is the exception: a later
 *   error replaces it, and a pass with none rejects with a fallback error). Callers absorb per-item failures inside `run`;
 *   what reaches here is fatal to the pass.
 * - The iterable is pulled lazily, one item per dispatch, and not at all once
 *   the pass has aborted. Its `return()` runs on the way out, before the
 *   in-flight items drain, so a generator's `finally` still gets its cleanup.
 * - A throw from the iterable itself (its `next()`) aborts the pass like a
 *   gate throw: first error wins, in-flight items finish, then it is
 *   rethrown. `return()` is not called on an iterator whose `next()` threw
 *   (a generator that threw is already closed).
 * - A slot wait adds nothing to the in-flight items: each item wakes the
 *   one waiter as it settles, so a hung item holds no growing reactions.
 * - Items are gated and dispatched in iteration order. They complete in
 *   whatever order they complete.
 */
// biome-ignore format: the body is carried verbatim, so its line breaks are part of it
export async function forEachBounded<T>(
  items: Iterable<T>,
  options: BoundedOptions<T>,
  run: (item: T) => Promise<void>,
): Promise<void> {
  const { width, before } = options;
  if (!Number.isInteger(width) || width < 1) {
    // Without this, a non-integer width would silently mean a different bound
    // (1.5 behaves as 2, zero and below as 1), and NaN no bound at all, since
    // the in-flight check never trips: the failure this function exists to
    // prevent.
    throw new Error(
      `forEachBounded: width must be a positive integer, got ${JSON.stringify(width)}`,
    );
  }

  const inFlight = new Set<Promise<void>>();
  let firstError: unknown;
  let aborted = false;
  // The loop's one slot waiter, woken by whichever item settles first.
  let wake: (() => void) | undefined;

  // MANUAL ITERATION, not `for...of`, for one reason: `for...of` pulls the
  // next item BEFORE the loop body can look at `aborted`, so an aborted pass
  // would still pay for one more pull, and a pull is not free. A generator may
  // do real work, or emit side effects, on the way to its next yield. Here the
  // check comes first and the pull second.
  const iterator = items[Symbol.iterator]();
  // True once `return()` must not run: the iterator finished, or its own
  // `next()` threw.
  let exhausted = false;
  while (!aborted) {
    let done: boolean;
    let item!: T;
    try {
      // Read inside the try: a non-object result (or a throwing `done` or
      // `value` getter) breaks the iterable just as a throwing `next()` does.
      const next = iterator.next();
      done = next.done === true;
      if (!done) item = next.value;
    } catch (nextErr) {
      // The iterable broke between items: abort like a gate refusal, so the
      // in-flight items still drain below before the error is rethrown.
      firstError ??= nextErr;
      aborted = true;
      exhausted = true;
      break;
    }
    if (done) {
      exhausted = true;
      break;
    }
    if (before !== undefined) {
      try {
        await before(item);
      } catch (gateErr) {
        // The gate refused: this item is NOT dispatched, and neither is
        // anything after it. In-flight work still finishes below.
        firstError ??= gateErr;
        aborted = true;
        break;
      }
      // The gate is awaited, and an in-flight item can reject meanwhile. This
      // item cleared its own gate, but the pass is already doomed, so
      // dispatching it now would be one more item started after the pass
      // knew better.
      if (aborted) break;
    }
    // Wrapped exactly ONCE, here at insertion. The wrapper never rejects (it
    // records the first failure and marks the pass aborted instead), and its
    // `finally` closes over `task` to evict ITSELF from `inFlight` the moment
    // it settles, then wakes the slot wait below. That self-eviction is why
    // the wait never races the set: it is one promise resolved by whichever
    // item settles first, and nothing has to find out which one finished,
    // because each entry has already removed itself before the wait resumes.
    //
    // `Promise.resolve().then(...)` rather than a bare `run(item)`: a `run`
    // that throws SYNCHRONOUSLY (before its first await, or one that is not
    // an async function at all) would otherwise escape this frame past the
    // drain below, abandoning every in-flight item instead of letting it
    // finish. Through the microtask it is just another rejection.
    const task: Promise<void> = Promise.resolve()
      .then(() => run(item))
      .catch((runErr: unknown) => {
        firstError ??= runErr;
        aborted = true;
      })
      .finally(() => {
        inFlight.delete(task);
        wake?.();
      });
    inFlight.add(task);
    // Wait for a SLOT, not for the batch: this returns as soon as any ONE
    // item finishes, so the next starts immediately rather than idling behind
    // the slowest of a fixed slice. The finishing item's own `finally` wakes
    // this wait after evicting itself, so nothing is left to identify or
    // evict here. A plain `Promise.race(inFlight)` would attach a reaction to
    // every in-flight item on every wait, and a hung item would hold all of
    // them until it settled (#28).
    if (inFlight.size >= width) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  }
  if (!exhausted) {
    // What `for...of`'s `break` did for free: tell the generator its consumer
    // is gone, so its `finally` runs. A cleanup that itself throws never masks
    // the error that aborted the pass: it is dropped, unless that error was
    // itself nullish, which `??=` lets it replace.
    try {
      iterator.return?.();
    } catch (returnErr) {
      firstError ??= returnErr;
    }
  }

  // In-flight items finish even on an aborted pass, see the doc comment.
  await Promise.all(inFlight);
  // Checked on `aborted`, not `firstError !== undefined`: a `throw undefined`
  // from a gate or a `run` leaves `firstError` undefined, and a bare
  // `if (firstError !== undefined)` would then return normally, a pass that
  // aborted reporting itself green. Other falsy throws (0, false, "") are
  // rethrown as they are. `aborted` is the fact that matters;
  // the fallback error names what went missing.
  if (aborted) {
    throw firstError ?? new Error("forEachBounded: aborted with a falsy error");
  }
}
