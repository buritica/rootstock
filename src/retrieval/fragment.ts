/**
 * A statement fragment: SQL text with `$1..$n` placeholders numbered from 1
 * within the fragment, and the values they bind. Fragments compose through
 * the `sql` tag, which renumbers each spliced fragment's placeholders, so a
 * builder can hand back a piece of a statement without knowing where it will
 * sit.
 *
 * Nothing here runs a query. Run a fragment with any client that takes text
 * and parameters (`Sql.unsafe(f.text, f.params)` on every transactor kind),
 * or map {@link toParts} onto a query builder's raw-text and bind pieces.
 *
 * Three kinds of value go into the tag:
 * - a fragment, spliced and renumbered;
 * - {@link trusted} text or an {@link ident}ifier, spliced as written;
 * - anything else, bound as one parameter, never spliced.
 *
 * Literal text in the tag and trusted text must not hold a `$<digit>`
 * placeholder of their own: the tag refuses one, which is what keeps the
 * renumbering sound.
 */
import { quoteIdentifier } from "../db/quote-identifier.ts";

const FRAGMENT = Symbol("rootstock.fragment");

/** Build one with the `sql` tag, or {@link fragment} from text and params. */
export interface Fragment {
  readonly text: string;
  readonly params: readonly unknown[];
  readonly [FRAGMENT]: true;
}

const TRUSTED = Symbol("rootstock.trusted");

/** Text spliced as written. Build it from constants, never from request input. */
export interface Trusted {
  readonly [TRUSTED]: string;
}

const PLACEHOLDER = /\$(\d+)/g;

function refusePlaceholder(text: string, where: string): void {
  if (/\$\d/.test(text)) {
    throw new Error(
      `rootstock sql: ${where} holds a $<digit> placeholder: ${JSON.stringify(text)}`,
    );
  }
}

/** Trusted SQL text: constants, operators, a column list the app wrote. */
export function trusted(text: string): Trusted {
  refusePlaceholder(text, "trusted text");
  return { [TRUSTED]: text };
}

/** An identifier (`name` or `schema.name`), each part checked and quoted. */
export function ident(name: string): Trusted {
  const parts = name.split(".");
  if (parts.length > 2) throw new Error(`rootstock sql: identifier ${JSON.stringify(name)}`);
  return trusted(parts.map(quoteIdentifier).join("."));
}

/**
 * A fragment from statement text whose `$n` placeholders each name one of
 * `params` (every one of them used), such as a statement another builder
 * returned. The brand is why an ordinary object bound as a value is never
 * mistaken for a fragment and spliced.
 */
export function fragment(text: string, params: readonly unknown[]): Fragment {
  const used = new Set<number>();
  for (const m of text.matchAll(PLACEHOLDER)) {
    const n = Number(m[1]);
    if (n < 1 || n > params.length) {
      throw new Error(`rootstock sql: $${n} has no parameter (${params.length} given)`);
    }
    used.add(n);
  }
  if (used.size !== params.length) {
    throw new Error(`rootstock sql: ${params.length - used.size} parameter(s) not in the text`);
  }
  return { text, params: [...params], [FRAGMENT]: true };
}

export function isFragment(value: unknown): value is Fragment {
  return typeof value === "object" && value !== null && FRAGMENT in value;
}

function isTrusted(value: unknown): value is Trusted {
  return typeof value === "object" && value !== null && TRUSTED in value;
}

type Building = { text: string; params: unknown[] };

function done(b: Building): Fragment {
  return { text: b.text, params: b.params, [FRAGMENT]: true };
}

function splice(into: Building, value: unknown): void {
  if (isTrusted(value)) {
    into.text += value[TRUSTED];
  } else if (isFragment(value)) {
    const offset = into.params.length;
    into.text += value.text.replace(PLACEHOLDER, (_, n: string) => `$${Number(n) + offset}`);
    into.params.push(...value.params);
  } else {
    into.params.push(value);
    into.text += `$${into.params.length}`;
  }
}

/** The tag. `sql\`a = ${x}\`` binds `x` as `$1`. */
export function sql(strings: TemplateStringsArray, ...values: readonly unknown[]): Fragment {
  const out: Building = { text: "", params: [] };
  strings.forEach((s, i) => {
    refusePlaceholder(s, "the template");
    out.text += s;
    if (i < values.length) splice(out, values[i]);
  });
  return done(out);
}

/** Fragments joined by trusted `separator` text. */
export function join(parts: readonly Fragment[], separator: string): Fragment {
  refusePlaceholder(separator, "the separator");
  const out: Building = { text: "", params: [] };
  parts.forEach((p, i) => {
    if (i > 0) out.text += separator;
    splice(out, p);
  });
  return done(out);
}

/** The empty fragment. */
export const empty: Fragment = done({ text: "", params: [] });

/**
 * The fragment as text pieces and bound values in order, for a query builder
 * that composes its own statements (map a string to its raw-text piece and a
 * `{ param }` to a bind). Placeholders are resolved by number, so a fragment
 * whose text names `$2` before `$1` maps correctly.
 */
export function toParts(
  f: Pick<Fragment, "text" | "params">,
): Array<string | { readonly param: unknown }> {
  const parts: Array<string | { readonly param: unknown }> = [];
  let last = 0;
  for (const m of f.text.matchAll(PLACEHOLDER)) {
    parts.push(f.text.slice(last, m.index));
    const n = Number(m[1]);
    if (n < 1 || n > f.params.length) {
      throw new Error(`rootstock sql: $${n} has no parameter (${f.params.length} given)`);
    }
    parts.push({ param: f.params[n - 1] });
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push(f.text.slice(last));
  return parts;
}
