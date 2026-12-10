/**
 * The tool conformance kit: checks an app runs in its own tests over its own
 * registered tools, core or extended, so its CI proves every answer keeps the
 * envelope (target §7). Every check returns the problems it found; empty is
 * conformant. Nothing here imports a test runner.
 */
import { type CheckOptions, checkEnvelope, valuesAt } from "./envelope.ts";

export { checkEnvelope } from "./envelope.ts";

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export interface CitationCheckOptions {
  /**
   * Where this answer names the entities it is about, in the envelope's path
   * grammar (e.g. `fused[].entityId`, `entity.id`). Every cited entity must be
   * named at one of them.
   */
  readonly idPaths: readonly string[];
  /**
   * For a tool whose hits carry their sources inline and whose `citations` is
   * `[]` by the app's choice: the paths of those inline sources. Each must
   * reach at least one value when the answer names any entity.
   */
  readonly inlinePaths?: readonly string[];
}

/** Cited entities appear in the answer; no citation repeats. */
export function checkCitations(
  answer: Readonly<Record<string, unknown>>,
  o: CitationCheckOptions,
): string[] {
  const problems: string[] = [];
  const citations = Array.isArray(answer.citations) ? answer.citations : [];
  const named = new Set(
    o.idPaths.flatMap((p) => valuesAt(answer, p)).filter((v) => typeof v === "string"),
  );
  const seen = new Set<string>();
  for (const c of citations) {
    if (!isObject(c)) continue;
    const key = JSON.stringify([c.entityId, c.surface, c.nativeId]);
    if (seen.has(key)) problems.push(`citation ${key} repeats`);
    seen.add(key);
    if (!named.has(c.entityId as string))
      problems.push(`citation for ${String(c.entityId)} names an entity the answer does not`);
  }
  if (o.inlinePaths && citations.length === 0 && named.size > 0) {
    const reached = o.inlinePaths.some((p) => valuesAt(answer, p).length > 0);
    if (!reached) problems.push("no citations and no inline sources");
  }
  return problems;
}

/**
 * An extension (levels 2–4) keeps the core answer's meaning: every field
 * outside `app` is deep-equal between the core and the extended answer, for
 * the same input. Pass the two answers of one call made both ways.
 */
export function checkExtension(
  core: Readonly<Record<string, unknown>>,
  extended: Readonly<Record<string, unknown>>,
): string[] {
  const problems: string[] = [];
  const keys = new Set([...Object.keys(core), ...Object.keys(extended)]);
  for (const k of keys) {
    if (k === "app") continue;
    if (!Bun.deepEquals(core[k], extended[k], true))
      problems.push(`${k} differs from the core answer`);
  }
  return problems;
}

/** What one tool call answered, as an MCP client sees it. */
export interface ToolAnswer {
  readonly content?: readonly { readonly type: string; readonly text?: string }[];
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface ConformanceCase {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly check?: CheckOptions;
  readonly citations?: CitationCheckOptions;
  /** The case expects an `isError` answer (a not-found, say). */
  readonly expectError?: boolean;
}

/**
 * Calls each case through `call` (an in-memory MCP client, or the tool's
 * plain function wrapped to the same shape) and checks the wire rules:
 * `content[0]` is the whole answer as JSON text, `structuredContent` (when
 * present) is the same object, and the answer passes the envelope and
 * citation checks. Returns the problems, each prefixed with the tool.
 */
export async function runConformance(
  call: (tool: string, args: Readonly<Record<string, unknown>>) => Promise<ToolAnswer>,
  cases: readonly ConformanceCase[],
): Promise<string[]> {
  const problems: string[] = [];
  for (const c of cases) {
    const say = (p: string) => problems.push(`${c.tool}: ${p}`);
    const r = await call(c.tool, c.args);
    if (r.isError === true) {
      if (!c.expectError) say("answered isError");
      continue;
    }
    if (c.expectError) {
      say("expected isError");
      continue;
    }
    const first = r.content?.[0];
    if (first?.type !== "text" || typeof first.text !== "string") {
      say("content[0] is not text");
      continue;
    }
    let answer: unknown;
    try {
      answer = JSON.parse(first.text);
    } catch {
      say("content[0] is not JSON");
      continue;
    }
    if (!isObject(answer)) {
      say("content[0] is not a JSON object");
      continue;
    }
    if (
      r.structuredContent !== undefined &&
      !Bun.deepEquals(JSON.parse(JSON.stringify(r.structuredContent)), answer, true)
    )
      say("structuredContent differs from content[0]");
    for (const p of checkEnvelope(answer, c.check)) say(p);
    if (c.citations) for (const p of checkCitations(answer, c.citations)) say(p);
  }
  return problems;
}
