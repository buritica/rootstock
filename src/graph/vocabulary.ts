/**
 * The core vocabulary (target §2): the entity kinds and edge types every
 * graph app shares, each with one written meaning. An app extends the core
 * with its own terms; it never redefines a core term. Surfaces (where a
 * record came from) are the app's alone.
 */

export interface Term {
  readonly name: string;
  readonly meaning: string;
}

export interface EdgeTerm extends Term {
  /** Written by code only, from source data; a model-proposed edge of this type is refused. */
  readonly structural: boolean;
  /** When the edge must carry a `role`: never asked, always, or only between two persons. */
  readonly role: "optional" | "required" | "between-persons";
}

// Meanings from the parity study's table (one meaning per term, taken from
// the code that writes each one).
const k = (name: string, meaning: string): Term => Object.freeze({ name, meaning });
const e = (
  name: string,
  meaning: string,
  structural: boolean,
  role: EdgeTerm["role"] = "optional",
): EdgeTerm => Object.freeze({ name, meaning, structural, role });

export const CORE_KINDS: readonly Term[] = Object.freeze([
  k("person", "A human being."),
  k("org", "An organization or team of people."),
  k("project", "A bounded undertaking with a goal. Nests through CHILD_OF."),
  k("event", "Something that happened, or will, at a time: a meeting, a call, a trip."),
  k("place", "A location."),
  k(
    "artifact",
    "A content-bearing record from a source: a document, page, file or message day. It has surface refs and chunks. Never a workflow object such as a proposal.",
  ),
]);

export const CORE_EDGES: readonly EdgeTerm[] = Object.freeze([
  e("CHILD_OF", "The source is contained in the target. Acyclic.", false),
  e(
    "INVOLVES",
    "A project or event has the target (a person or org) as a party; not an attendee.",
    false,
  ),
  e(
    "PARTICIPANT",
    "The target person was present in the source event or conversation. Written only from source data.",
    true,
  ),
  e(
    "AFFILIATED_WITH",
    "A person belongs to an org; `role` says how (employee, founder, client) when the source states it.",
    false,
  ),
  e("OWNED_BY", "The source is owned by the target person or org.", false),
  e("IS_PLACE_FOR", "The source place hosts the target.", false),
  e(
    "RELATED_TO",
    "A generic association that no other edge states; between two persons `role` names the tie. Never a workflow link.",
    false,
    "between-persons",
  ),
  e(
    "SUPERSEDED_BY",
    "The source was replaced by the target: a new version, or a merge's survivor.",
    false,
  ),
  e(
    "ABOUT",
    "The source record or event is about the target. Many per source; a single-subject rule is an app's writer policy.",
    true,
  ),
  e(
    "DERIVED_FROM",
    "Provenance: the source entity was extracted from the target record. Optional; it never means anything else.",
    true,
  ),
]);

export interface VocabularyInput {
  /** The app's kinds beyond the core, each with its meaning. */
  readonly kinds?: readonly Term[];
  /** The app's edge types beyond the core. */
  readonly edges?: readonly EdgeTerm[];
  /** Every surface the app reads from (`notes`, `chat`). At least one. */
  readonly surfaces: readonly string[];
}

export interface Vocabulary {
  readonly kinds: readonly string[];
  /** Each edge type's role rule. */
  readonly roles: Readonly<Record<string, EdgeTerm["role"]>>;
  readonly edges: readonly string[];
  readonly structuralEdges: readonly string[];
  readonly surfaces: readonly string[];
  /** Every term with its meaning, core first: what the app prints in its config golden. */
  readonly meanings: Readonly<Record<string, string>>;
}

const KIND_SHAPE = /^[a-z][a-z0-9_]{0,39}$/;
const EDGE_SHAPE = /^[A-Z][A-Z0-9_]{0,39}$/;
const SURFACE_SHAPE = /^[a-z][a-z0-9_-]{0,39}$/;

/**
 * The core plus the app's terms. Refuses a redefined core term, a duplicate,
 * a bad name or an empty meaning: a vocabulary is a contract, and a silently
 * merged duplicate is how two meanings end up under one name.
 */
export function defineVocabulary(input: VocabularyInput): Vocabulary {
  const meanings: Record<string, string> = {};
  const add = (term: Term, shape: RegExp, what: string): void => {
    if (!shape.test(term.name)) throw new Error(`vocabulary: bad ${what} name "${term.name}"`);
    if (term.meaning.trim() === "")
      throw new Error(`vocabulary: ${what} "${term.name}" has no meaning`);
    if (Object.hasOwn(meanings, term.name)) {
      throw new Error(`vocabulary: ${what} "${term.name}" is already defined`);
    }
    meanings[term.name] = term.meaning;
  };
  const kinds = [...CORE_KINDS, ...(input.kinds ?? [])];
  const edges = [...CORE_EDGES, ...(input.edges ?? [])];
  for (const k of kinds) add(k, KIND_SHAPE, "kind");
  for (const e of edges) add(e, EDGE_SHAPE, "edge");
  if (input.surfaces.length === 0) throw new Error("vocabulary: at least one surface is required");
  const surfaces = [...new Set(input.surfaces)];
  if (surfaces.length !== input.surfaces.length) throw new Error("vocabulary: duplicate surface");
  for (const s of surfaces) {
    if (!SURFACE_SHAPE.test(s)) throw new Error(`vocabulary: bad surface name "${s}"`);
  }
  return Object.freeze({
    kinds: Object.freeze(kinds.map((k) => k.name)),
    edges: Object.freeze(edges.map((e) => e.name)),
    roles: Object.freeze(Object.fromEntries(edges.map((e) => [e.name, e.role]))),
    structuralEdges: Object.freeze(edges.filter((e) => e.structural).map((e) => e.name)),
    surfaces: Object.freeze(surfaces),
    meanings: Object.freeze(meanings),
  });
}
