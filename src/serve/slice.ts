// The serve config slice (W5 contract §8): the numbers of one serving
// profile, its limits and its probe timing, for defineRootstockConfig to
// check and print. Config and print only: createMcpService keeps its own
// options, and a consumer passes these values into them; nothing checks the
// slice against the service it describes. Its value imports are the shared
// slice pieces and serve's `errors.ts` (whose number rules the service
// applies too), neither of which loads a package, so `config` composes it
// without the MCP SDK peer. Some rules are stricter than the runtime's (a
// bucket's capacity and maxKeys are whole, its refill reaches full in finite
// time, a probe timeout is at least 1 ms): a value the runtime would take
// but that never admits a call, never prunes or never reads ready is refused
// here.

import {
  type Brand,
  bounded,
  isRecord,
  own,
  sliceBrand,
  sliceRefusals,
} from "../internal/slice.ts";
import { isNonNegativeNumber, isPositiveInteger, isPositiveNumber } from "./errors.ts";
import type { BucketLimits, ConcurrencyGroup, TurnBudgetLimits } from "./limits.ts";
import type { ProbeTiming } from "./probes.ts";
import type { Caller, ServeProfile } from "./types.ts";

type Kind = Caller["kind"];

export interface ServeSliceInput {
  /** The serving profile's id (`ServeProfile.id`). */
  id: string;
  /** `ServeProfile.bodyLimit`: bytes per caller kind, null for no rootstock cap. */
  bodyLimit: Readonly<Record<Kind, number | null>>;
  /** `ServeProfile.deadlineMs`. */
  deadlineMs: number | null;
  /**
   * The listener's idle timeout in seconds (`SERVE_HARDENING.idleTimeout`
   * when the consumer spreads it into `Bun.serve`), or null when the
   * listener is not one rootstock's numbers describe.
   */
  idleTimeout: number | null;
  /** `ServeProfile.shutdown`. */
  shutdown: ServeProfile["shutdown"];
  /** The numbers of `Limits`; the consumer's wording (`busy`, `exhausted`) stays in its code. */
  limits: {
    refusal: BucketLimits | null;
    serving: BucketLimits | null;
    perTool: Readonly<Record<string, BucketLimits>>;
    concurrency: Readonly<Record<string, Omit<ConcurrencyGroup, "busy">>>;
    turnBudget: Omit<TurnBudgetLimits, "exhausted"> | null;
    logIntervalMs: number;
  };
  /** The readiness probes' `ProbeTiming`. */
  probes: ProbeTiming;
}

// Distributes over a union, so a nullable member (`BucketLimits | null`) is
// read-only too, as the parser freezes it.
type FrozenValue<V> = V extends object ? Frozen<V> : V;
type Frozen<T> = { readonly [K in keyof T]: FrozenValue<T[K]> };

declare const serveSliceBrand: unique symbol;
export interface ServeSlice extends Frozen<ServeSliceInput> {
  readonly [serveSliceBrand]: true;
}

const PARSER = "serveSlice";

/** A key list and its Set, for the required and unknown-key checks. */
interface Keys<K extends string> {
  readonly list: readonly K[];
  readonly set: ReadonlySet<string>;
}
const keys = <const K extends string>(...list: K[]): Keys<K> =>
  Object.freeze({ list: Object.freeze(list), set: new Set<string>(list) });

const REQUIRED = keys(
  "id",
  "bodyLimit",
  "deadlineMs",
  "idleTimeout",
  "shutdown",
  "limits",
  "probes",
);
const KINDS = keys<Kind>("oauth", "bearer", "local", "none");
const SHUTDOWN = keys("drainMs", "forceMs", "poolEndTimeoutS", "flushMs");
const LIMITS = keys("refusal", "serving", "perTool", "concurrency", "turnBudget", "logIntervalMs");
const BUCKET = keys("capacity", "refillPerSecond", "maxKeys");
const GROUP = keys("tools", "max");
const TURN = keys("cap", "warnAt", "maxTurns");
const PROBES = keys("timeoutMs", "cacheTtlMs", "pendingMaxMs");
const ID = /^[a-z0-9][a-z0-9.-]*$/;
/** Bun.serve's idleTimeout: whole seconds, at most 255. */
const MAX_IDLE_TIMEOUT_S = 255;

const refuse = sliceRefusals(PARSER);
const brand: Brand<ServeSlice> = sliceBrand("ServeSlice", PARSER);

/** `path.` for a nested object, nothing at the top level. */
const at = (path: string): string => (path === "" ? "" : `${path}.`);

/** `raw` as an object holding exactly `keys`, each present, or the refusal. */
function exact(path: string, raw: unknown, k: Keys<string>): Record<string, unknown> {
  const r = path === "" && !isRecord(raw) ? {} : refuse.record(path, raw);
  refuse.refuseUnknownKeys(r, k.set, at(path));
  for (const key of k.list) {
    if (own(r, key) === undefined) throw refuse.required(`${at(path)}${key}`);
  }
  return r;
}

/** `v` when `test` holds (the rule serve applies at runtime), else the refusal. */
function num(path: string, v: unknown, test: (v: unknown) => v is number, expected: string) {
  if (!test(v)) throw refuse.invalid(path, expected, v);
  return v;
}
const posInt = (path: string, v: unknown) => num(path, v, isPositiveInteger, "an integer > 0");
const posNum = (path: string, v: unknown) => num(path, v, isPositiveNumber, "a finite number > 0");
const nonNeg = (path: string, v: unknown) =>
  num(path, v, isNonNegativeNumber, "a finite number >= 0");
const isNonNegativeInteger = (v: unknown): v is number =>
  isNonNegativeNumber(v) && Number.isInteger(v);
const isAtLeastOne = (v: unknown): v is number => isNonNegativeNumber(v) && v >= 1;

function orNull<T>(v: unknown, parse: (v: unknown) => T): T | null {
  return v === null ? null : parse(v);
}

/** An object of exactly `keys`, each value through `parse`, frozen. */
function numbers<K extends string, T>(
  path: string,
  raw: unknown,
  k: Keys<K>,
  parse: (path: string, v: unknown) => T,
): Readonly<Record<K, T>> {
  const r = exact(path, raw, k);
  const out = {} as Record<K, T>;
  for (const key of k.list) out[key] = parse(`${path}.${key}`, own(r, key));
  return Object.freeze(out);
}

/**
 * The bucket numbers createRateLimiter accepts, held stricter: a capacity
 * below 1 (or a fraction of one) would refuse or round down every burst, a
 * fractional maxKeys means nothing, and a refill so slow that a bucket never
 * reads full would stop the prune.
 */
function bucket(path: string, raw: unknown): BucketLimits {
  const b = exact(path, raw, BUCKET);
  const capacity = posInt(`${path}.capacity`, own(b, "capacity"));
  const refillPerSecond = posNum(`${path}.refillPerSecond`, own(b, "refillPerSecond"));
  const maxKeys = posInt(`${path}.maxKeys`, own(b, "maxKeys"));
  if (!Number.isFinite((capacity / refillPerSecond) * 1000)) {
    throw refuse.invalid(
      `${path}.refillPerSecond`,
      "large enough that a bucket refills in a finite time (capacity / refillPerSecond × 1000)",
      refillPerSecond,
    );
  }
  return Object.freeze({ capacity, refillPerSecond, maxKeys });
}

/** A map keyed by tool or group name, each entry through `entry`. */
function named<T>(path: string, raw: unknown, entry: (p: string, v: unknown) => T) {
  const m = refuse.record(path, raw);
  if (Object.hasOwn(m, "")) throw refuse.invalid(path, "keyed by non-empty names", m);
  // fromEntries defines each key as an own property, so `__proto__` stays a name.
  const out: Readonly<Record<string, T>> = Object.fromEntries(
    Object.entries(m).map(([k, v]) => [k, entry(`${path}.${k}`, v)]),
  );
  return Object.freeze(out);
}

/** Each tool in one concurrency group at most, and once within it. */
function distinctTools(groups: Readonly<Record<string, Omit<ConcurrencyGroup, "busy">>>): void {
  const seen = new Map<string, string>();
  for (const [name, g] of Object.entries(groups)) {
    for (const tool of g.tools) {
      const other = seen.get(tool);
      if (other !== undefined) {
        const where = other === name ? "twice in this group" : `also in group ${other}`;
        throw refuse.invalid(
          `limits.concurrency.${name}.tools`,
          `tools in one group only, each once (${where})`,
          tool,
        );
      }
      seen.set(tool, name);
    }
  }
}

function group(path: string, raw: unknown): Omit<ConcurrencyGroup, "busy"> {
  const g = exact(path, raw, GROUP);
  const tools = own(g, "tools");
  if (
    !Array.isArray(tools) ||
    tools.length === 0 ||
    !tools.every((t) => typeof t === "string" && t !== "")
  ) {
    throw refuse.invalid(`${path}.tools`, "a non-empty array of tool names", tools);
  }
  return Object.freeze({
    tools: Object.freeze([...(tools as string[])]),
    max: posInt(`${path}.max`, own(g, "max")),
  });
}

function turnBudget(raw: unknown): Omit<TurnBudgetLimits, "exhausted"> {
  const t = exact("limits.turnBudget", raw, TURN);
  return Object.freeze({
    cap: posInt("limits.turnBudget.cap", own(t, "cap")),
    warnAt: num(
      "limits.turnBudget.warnAt",
      own(t, "warnAt"),
      isNonNegativeInteger,
      "an integer >= 0",
    ),
    maxTurns: posInt("limits.turnBudget.maxTurns", own(t, "maxTurns")),
  });
}

function limits(raw: unknown): ServeSlice["limits"] {
  const l = exact("limits", raw, LIMITS);
  const concurrency = named("limits.concurrency", own(l, "concurrency"), group);
  distinctTools(concurrency);
  return Object.freeze({
    refusal: orNull(own(l, "refusal"), (v) => bucket("limits.refusal", v)),
    serving: orNull(own(l, "serving"), (v) => bucket("limits.serving", v)),
    perTool: named("limits.perTool", own(l, "perTool"), bucket),
    concurrency,
    turnBudget: orNull(own(l, "turnBudget"), turnBudget),
    logIntervalMs: nonNeg("limits.logIntervalMs", own(l, "logIntervalMs")),
  });
}

/** The probe timing; `logRepeatMs` is optional and left out when absent. */
function probes(raw: unknown): ProbeTiming {
  const r = refuse.record("probes", raw);
  const repeat = own(r, "logRepeatMs");
  const { logRepeatMs: _, ...fixed } = r;
  const timing = numbers("probes", fixed, PROBES, (p, v) =>
    // A 0 ms bound answers every probe "timed out": /ready would never be 200.
    p === "probes.timeoutMs" ? num(p, v, isAtLeastOne, "a finite number >= 1") : nonNeg(p, v),
  );
  if (repeat === undefined) return timing;
  return Object.freeze({ ...timing, logRepeatMs: nonNeg("probes.logRepeatMs", repeat) });
}

/**
 * Parses the serve slice: one serving profile's body limits, deadline and
 * shutdown numbers, the listener's idle timeout, the limits' numbers and the
 * probe timing, each held to the rule createMcpService, createRateLimiter,
 * the limiters and readiness apply. Every key is required (null where the
 * profile has none). Config checks `deadlineMs` against `idleTimeout`, and
 * the probe timeout against `pendingMaxMs`; that every `perTool` and
 * `concurrency` tool exists is checked when the service is built.
 */
export function serveSlice(input: ServeSliceInput): ServeSlice {
  const raw = exact("", input, REQUIRED);
  const id = own(raw, "id");
  if (typeof id !== "string" || !ID.test(id)) {
    throw refuse.invalid("id", "a string matching [a-z0-9][a-z0-9.-]*", id);
  }
  const slice = Object.freeze({
    id,
    bodyLimit: numbers("bodyLimit", own(raw, "bodyLimit"), KINDS, (p, v) =>
      orNull(v, (n) => posInt(p, n)),
    ),
    deadlineMs: orNull(own(raw, "deadlineMs"), (v) => posInt("deadlineMs", v)),
    idleTimeout: orNull(own(raw, "idleTimeout"), (v) =>
      bounded(refuse, "idleTimeout", v, 1, MAX_IDLE_TIMEOUT_S),
    ),
    shutdown: numbers("shutdown", own(raw, "shutdown"), SHUTDOWN, nonNeg),
    limits: limits(own(raw, "limits")),
    probes: probes(own(raw, "probes")),
  }) as ServeSlice;
  return brand.mark(slice);
}
