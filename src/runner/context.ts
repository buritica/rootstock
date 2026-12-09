import { AsyncLocalStorage } from "node:async_hooks";
import type { LoadContext } from "./types.ts";

/** The context of the `load`, `tryRepoint` or `planLoad` call in progress. */
const loads = new AsyncLocalStorage<LoadContext>();

/** Runs `f` with `ctx` as the current load context. */
export const withLoadContext = <T>(ctx: LoadContext, f: () => T): T => loads.run(ctx, f);

/**
 * The `LoadContext` of the source call this code runs under (`load`,
 * `tryRepoint` or `planLoad`, and anything they start), or undefined outside
 * one. It is the same object the call was handed, so code deep in a load can
 * meter or count without having the context threaded down to it. In a plan
 * it is the plan's context, whose calls do nothing.
 *
 * The source's `fetch` is NOT run under a context: inside it this returns
 * undefined (and `meterCurrent` does nothing), so meter a fetch's spend from
 * the load that follows it. Work a load starts and does not await keeps the
 * context after the load returns, and its calls still reach the run; once
 * the run has settled, each such call is refused and becomes a
 * `runner.settle_refused` event, never a throw.
 */
export function currentLoadContext(): LoadContext | undefined {
  return loads.getStore();
}

/**
 * `currentLoadContext()?.meter(...)`: adds tokens to the current load's run,
 * and does nothing outside a load (or in a plan). It is a no-op inside the
 * source's `fetch`, which is not wrapped in a context. Like the context's own
 * `meter`, a refusal is a `runner.settle_refused` event, never a throw: that
 * includes a call from un-awaited load work that runs after the run settled.
 */
export function meterCurrent(
  model: string,
  input: number,
  output: number,
  opts?: { estimated?: boolean },
): void {
  loads.getStore()?.meter(model, input, output, opts);
}
