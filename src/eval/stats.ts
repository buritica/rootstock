/** Shared by the recall and judged reports. */

export const round = (n: number) => Math.round(n * 10_000) / 10_000;

/** `summarize` over each language's outcomes, keyed by language (`-` for none), sorted. */
export function perLanguage<O extends { readonly lang: string | null }, S>(
  outcomes: readonly O[],
  summarize: (os: readonly O[]) => S,
): Record<string, S> {
  const langs = [...new Set(outcomes.map((o) => o.lang ?? "-"))].sort();
  return Object.fromEntries(
    langs.map((l) => [l, summarize(outcomes.filter((o) => (o.lang ?? "-") === l))]),
  );
}
