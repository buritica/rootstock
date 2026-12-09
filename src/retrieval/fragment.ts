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

export interface Fragment {
  readonly text: string;
  readonly params: readonly unknown[];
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

export function isFragment(value: unknown): value is Fragment {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Fragment).text === "string" &&
    Array.isArray((value as Fragment).params)
  );
}

function isTrusted(value: unknown): value is Trusted {
  return typeof value === "object" && value !== null && TRUSTED in value;
}

function splice(into: { text: string; params: unknown[] }, value: unknown): void {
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
  const out = { text: "", params: [] as unknown[] };
  strings.forEach((s, i) => {
    refusePlaceholder(s, "the template");
    out.text += s;
    if (i < values.length) splice(out, values[i]);
  });
  return out;
}

/** Fragments joined by trusted `separator` text. */
export function join(parts: readonly Fragment[], separator: string): Fragment {
  refusePlaceholder(separator, "the separator");
  const out = { text: "", params: [] as unknown[] };
  parts.forEach((p, i) => {
    if (i > 0) out.text += separator;
    splice(out, p);
  });
  return out;
}

/** The empty fragment. */
export const empty: Fragment = { text: "", params: [] };

/**
 * The fragment as text pieces and bound values in order, for a query builder
 * that composes its own statements (map a string to its raw-text piece and a
 * `{ param }` to a bind). Placeholders are resolved by number, so a fragment
 * whose text names `$2` before `$1` maps correctly.
 */
export function toParts(fragment: Fragment): Array<string | { readonly param: unknown }> {
  const parts: Array<string | { readonly param: unknown }> = [];
  let last = 0;
  for (const m of fragment.text.matchAll(PLACEHOLDER)) {
    parts.push(fragment.text.slice(last, m.index));
    const n = Number(m[1]);
    if (n < 1 || n > fragment.params.length) {
      throw new Error(`rootstock sql: $${n} has no parameter (${fragment.params.length} given)`);
    }
    parts.push({ param: fragment.params[n - 1] });
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push(fragment.text.slice(last));
  return parts;
}
