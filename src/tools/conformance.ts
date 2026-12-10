/**
 * The tool conformance kit: checks an app runs in its own tests over its own
 * registered tools, core or extended, so its CI proves every answer keeps the
 * envelope (target §7). Every check returns the problems it found; empty is
 * conformant. Nothing here imports a test runner.
 */
import {
  type CheckOptions,
  checkEnvelope,
  citationKey,
  isObject,
  type Json,
  type JsonObject,
  valuesAt,
  wireObject,
} from "./envelope.ts";

export { checkEnvelope } from "./envelope.ts";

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

/** Cited entities appear in the answer; no citation repeats. Checked as the answer goes on the wire. */
export function checkCitations(value: object, o: CitationCheckOptions): string[] {
  const answer = wireObject(value);
  if (!answer) return ["the answer is not a JSON object"];
  const problems: string[] = [];
  const citations = Array.isArray(answer.citations) ? answer.citations : [];
  const named = new Set(
    o.idPaths.flatMap((p) => valuesAt(answer, p)).filter((v) => typeof v === "string"),
  );
  const seen = new Set<string>();
  for (const c of citations) {
    if (!isObject(c)) continue;
    const key = citationKey(c);
    if (seen.has(key)) problems.push(`citation ${key} repeats`);
    seen.add(key);
    if (typeof c.entityId !== "string" || !named.has(c.entityId))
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
export function checkExtension(coreAnswer: object, extendedAnswer: object): string[] {
  const core = wireObject(coreAnswer);
  const extended = wireObject(extendedAnswer);
  if (!core || !extended) return [`the ${core ? "extended" : "core"} answer is not a JSON object`];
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
  /** An object, per MCP; compared with `content[0]` as it goes on the wire. */
  readonly structuredContent?: object;
  readonly isError?: boolean;
}

export interface ConformanceCase {
  readonly tool: string;
  readonly args: JsonObject;
  readonly check?: CheckOptions;
  readonly citations?: CitationCheckOptions;
  /** The case expects an `isError` answer (a not-found, say). */
  readonly expectError?: boolean;
}

/** The answer object in `content[0]`, or the wire problem that keeps it from being read. */
function answerOf(r: ToolAnswer): { answer: JsonObject } | { problem: string } {
  const first = r.content?.[0];
  if (first?.type !== "text" || typeof first.text !== "string")
    return { problem: "content[0] is not text" };
  let answer: Json;
  try {
    answer = JSON.parse(first.text);
  } catch {
    return { problem: "content[0] is not JSON" };
  }
  return isObject(answer) ? { answer } : { problem: "content[0] is not a JSON object" };
}

/** The problems with one case's answer, unprefixed. */
function checkCase(c: ConformanceCase, r: ToolAnswer): string[] {
  if (r.isError === true) return c.expectError ? [] : ["answered isError"];
  if (c.expectError) return ["expected isError"];
  const read = answerOf(r);
  if ("problem" in read) return [read.problem];
  const { answer } = read;
  const problems: string[] = [];
  if (
    r.structuredContent !== undefined &&
    !Bun.deepEquals(wireObject(r.structuredContent), answer, true)
  )
    problems.push("structuredContent differs from content[0]");
  problems.push(...checkEnvelope(answer, c.check));
  if (c.citations) problems.push(...checkCitations(answer, c.citations));
  return problems;
}

/**
 * Calls each case through `call` (an in-memory MCP client, or the tool's
 * plain function wrapped to the same shape) and checks the wire rules:
 * `content[0]` is the whole answer as JSON text, `structuredContent` (when
 * present) is the same object, and the answer passes the envelope and
 * citation checks. Returns the problems, each prefixed with the tool.
 */
export async function runConformance(
  call: (tool: string, args: JsonObject) => Promise<ToolAnswer>,
  cases: readonly ConformanceCase[],
): Promise<string[]> {
  const problems: string[] = [];
  for (const c of cases) {
    const r = await call(c.tool, c.args);
    problems.push(...checkCase(c, r).map((p) => `${c.tool}: ${p}`));
  }
  return problems;
}
