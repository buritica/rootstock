/**
 * Slack canvas body renderer. Canvas content (`GET` of the canvas file's
 * `url_private`) is not mrkdwn and not clean HTML: it is Slack's
 * Quip-derived markup, one unbroken line of `h1`/`h2`/`p`/`ul`/`li`,
 * `<control>` wrapper spans around mentions and dates, a bespoke
 * `<lnk href="…">` tag for links (never `<a href>`), and `<a>@Uxxxxxxxx</a>`
 * for raw user mentions. `renderCanvasBody` is the only entry; everything
 * else here is a private parser and renderer pair. Pure: no DOM, no network.
 *
 * FAIL LOUD ON THE UNKNOWN. Canvas text is untrusted content, like message
 * text. Slack can add markup this renderer has never seen, and silently
 * stripping an unrecognised tag would silently drop whatever it carried. So
 * a tag outside the closed vocabulary throws `CanvasUnknownTagError` at
 * parse time, naming the tag; a known tag in a shape the grammar does not
 * expect (a `<b>` at block level, a `<ul>` child that is not an `<li>`, an
 * `<a>` that does not wrap a raw mention, a `<lnk>` with no `href`) throws
 * `CanvasMarkupError`: guessing at intent is how a forged canvas smuggles
 * content past a renderer. Tag names are case-folded at the tokenizer.
 *
 * VOCABULARY.
 *   - BLOCK: `div` (transparent), `h1`/`h2`/`h3` → `#`/`##`/`###`, `p` → a
 *     paragraph (an empty `<p>`, the blank-line spacer, is dropped), `ul` →
 *     one line per `<li>`, `blockquote`, `table`/`tr`/`td` → a GFM table
 *     (first row the header; a literal `|` in a cell escaped; a cell is one
 *     or more `<p>` lines, optionally in a `<div>`), and `hr` → `---`.
 *   - LIST ITEMS: `class="checked"` → `- [x] `, `class="unchecked"` →
 *     `- [ ] `, otherwise `- `: only an item that names its checkbox state
 *     renders as one. Class tokens are read from an attribute map, so order
 *     and neighbouring attributes do not matter.
 *   - VOID: `br`, `img` and `hr`, self-closed or bare (both forms appear in
 *     real captures), never sent hunting for a closing tag.
 *   - INLINE: `span`/`control`/`u` transparent (markdown has no underline;
 *     never `__…__`, which is bold in most flavours), `b` → `**…**`, `i` →
 *     `_…_`, `del` → `~~…~~`, `code` → a code span, `br` → a line break,
 *     `img` → `:alt:` when it has an `alt`, else `[image]` (never the `src`:
 *     an authenticated Slack url, useless outside a session), `a` → a raw
 *     `@USERID` mention through `names()` and `sanitizeName` (the message
 *     digest's rule), or a bare channel id (`#C…`) or file id (`F…`) left
 *     unresolved, and `lnk` → `text (url)`, the message digest's link rule.
 *   - HTML comments are stripped; an unterminated one throws.
 *
 * TOKENIZER. Quote-aware: a `>` inside a quoted attribute value cannot end
 * the tag, and a tag whose quote never closes throws. Unquoted attribute
 * values (`class=checked`) parse like quoted ones.
 *
 * ENTITIES are decoded on text leaves and attribute values only, after tag
 * matching (decoding first would let text fabricate a tag): `&lt;` `&gt;`,
 * numeric references, and `&nbsp;` `&quot;` `&apos;` `&rsquo;` `&lsquo;`
 * `&rdquo;` `&ldquo;` `&mdash;` `&ndash;`. `&amp;` always LAST, so the
 * literal text `&amp;lt;` stays `&lt;` and never becomes a live `<`. An
 * unknown entity passes through unchanged.
 *
 * MARKDOWN-FORGERY DEFENSE. This renderer turns real tags into markdown
 * structure, so literal text that looks like structure would be
 * indistinguishable once flattened. `escapeForgedMarkdown` runs on text
 * node values only (never on the structure the renderer itself writes): a
 * line-leading `#`, `-`, `*` or `>` gains a backslash, a leading `N. `
 * becomes `N\. `, and a run of three or more backticks anywhere gets a
 * zero-width space between each backtick (still readable and searchable,
 * no longer a fence). Escaping too often loses nothing; too rarely forges
 * structure. `code` text is the one exception, kept literal and fenced by
 * CommonMark's delimiter-length rule.
 */

import { sanitizeName } from "./message.ts";

/** A tag outside the closed vocabulary below — Slack shipped something new. */
export class CanvasUnknownTagError extends Error {
  override name = "CanvasUnknownTagError";
}

/**
 * A KNOWN tag used somewhere the closed grammar does not expect (wrong
 * nesting, a missing required attribute, malformed markup). Distinct from
 * `CanvasUnknownTagError` on purpose — one names "Slack added a tag this
 * renderer has never seen," the other names "this renderer knows the tag
 * but refuses to guess what an unexpected shape means."
 */
export class CanvasMarkupError extends Error {
  override name = "CanvasMarkupError";
}

/** Block-level tags — reachable from the top by unwrapping `div`s. `hr` is
 * also block-level but lives in VOID_TAGS below (it never has children). */
const BLOCK_TAGS = new Set(["div", "h1", "h2", "h3", "p", "ul", "table", "hr", "blockquote"]);
/** Inline tags — legal only inside a block's own content. */
const INLINE_TAGS = new Set(["span", "control", "b", "i", "u", "del", "code", "a", "lnk", "img"]);
/**
 * The full closed vocabulary `assertKnownTag` checks against. `tr`/`td` are
 * neither block nor inline in the usual sense — they are legal only as the
 * direct structural children of `table`/`tr` respectively (mirroring how
 * `li` is legal only inside `ul`), so they get the same explicit addition
 * `li`/`br` already do rather than joining either set above.
 */
const KNOWN_TAGS = new Set([...BLOCK_TAGS, ...INLINE_TAGS, "li", "br", "tr", "td", "th"]);
/**
 * Void elements — never have children, never need (or get) a closing tag,
 * self-closing slash or not. `br`/`img` are inline; `hr` is the one BLOCK-level
 * void element — see the header's VOID ELEMENTS note for why both bare and
 * self-closed forms of each matter.
 */
const VOID_TAGS = new Set(["br", "img", "hr"]);

function assertKnownTag(tag: string): void {
  if (!KNOWN_TAGS.has(tag)) {
    throw new CanvasUnknownTagError(
      `slack-canvas-renderer: unknown canvas markup tag <${tag}> — the ` +
        `renderer only recognizes a closed vocabulary (${[...KNOWN_TAGS].sort().join(", ")}); ` +
        `extend it deliberately if Slack has shipped a new one, never fall through silently`,
    );
  }
}

/** The named entities this file decodes, beyond `lt`/`gt`/`amp` — see the
 * file header's ENTITY UNESCAPE note. An entity not in this map (and not
 * `lt`/`gt`/`amp`/a numeric reference) passes through unchanged. */
const NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  nbsp: "\u0020", // ASCII space, not U+00A0 — see the file header's ENTITY UNESCAPE note
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  mdash: "—",
  ndash: "–",
};
const NAMED_ENTITY_RE = new RegExp(`&(${Object.keys(NAMED_ENTITIES).join("|")});`, "g");

/**
 * `String.fromCodePoint` THROWS RangeError on > 0x10FFFF and produces lone
 * surrogates for D800-DFFF — an uncontrolled crash (or garbage) from a
 * malformed numeric entity like `&#x110000;` in an untrusted canvas body.
 * Refuse both as the controlled markup error every other malformed shape
 * gets.
 */
function codePointOrThrow(codePoint: number, source: string): string {
  if (
    !Number.isInteger(codePoint) ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    throw new CanvasMarkupError(
      `slack-canvas-renderer: numeric entity ${source} is not a valid Unicode code point`,
    );
  }
  return String.fromCodePoint(codePoint);
}

/**
 * Entity unescape, text/attribute leaves only — see the file header's
 * ENTITY UNESCAPE and DECODE ORDER notes for the full reasoning. `&amp;` is
 * ALWAYS last, no matter how many entities precede it.
 */
function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      codePointOrThrow(Number.parseInt(hex, 16), `&#x${hex};`),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      codePointOrThrow(Number.parseInt(dec, 10), `&#${dec};`),
    )
    .replace(NAMED_ENTITY_RE, (_, name: string) => NAMED_ENTITIES[name] as string)
    .replace(/&amp;/g, "&");
}

/** Zero-width space — see the file header's MARKDOWN-FORGERY DEFENSE note
 * on why a backtick FENCE is broken this way rather than backslash-escaped. */
const ZERO_WIDTH_SPACE = "​";

/**
 * Neutralize markdown-structural tokens in USER TEXT — see the file
 * header's MARKDOWN-FORGERY DEFENSE note for the full reasoning and the
 * deliberate coarseness ("column zero of this text node," not "column zero
 * of the final assembled line"). Applied to text node values only, never to
 * the literal markdown this renderer itself emits for real `<h1>`/`<li>`/etc.
 */
function escapeForgedMarkdown(text: string): string {
  const lineEscaped = text
    .split("\n")
    .map((line) => {
      const leading = /^\s*/.exec(line)?.[0] ?? "";
      const rest = line.slice(leading.length);
      const escaped = rest.replace(
        /^(?:([#*>-])|(\d+)(\. ))/,
        (_m, token: string | undefined, num: string | undefined, dot) =>
          token !== undefined ? `\\${token}` : `${num}\\.${(dot as string).slice(1)}`,
      );
      return leading + escaped;
    })
    .join("\n");
  // Any run of 3+ backticks, ANYWHERE (a fence can open mid-line) — broken
  // by interleaving a zero-width space so the glyphs survive but the run is
  // no longer consecutive to a markdown fence-opener.
  return lineEscaped.replace(/`{3,}/g, (run) => run.split("").join(ZERO_WIDTH_SPACE));
}

interface ElementNode {
  type: "element";
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
}
interface TextNode {
  type: "text";
  value: string;
}
type Node = ElementNode | TextNode;

interface Cursor {
  readonly s: string;
  i: number;
}

const TAG_NAME_RE = /^[a-zA-Z][\w-]*/;
const ATTR_RE = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null = ATTR_RE.exec(raw);
  while (m !== null) {
    const name = m[1] as string;
    const value = (m[2] ?? m[3] ?? m[4] ?? "") as string;
    attrs[name] = decodeEntities(value);
    m = ATTR_RE.exec(raw);
  }
  return attrs;
}

interface TagScan {
  kind: "open" | "close" | "self-close";
  /** Case-folded (see the file header's tokenizer note). */
  tag: string;
  attrsRaw: string;
  /** Index just past the tag's closing `>`. */
  end: number;
}

/**
 * Quote-aware scan of ONE tag starting at `s[i] === "<"` (see
 * the file header's TAG TOKENIZER note). Walks character by character
 * tracking quote state, so a `>` inside a quoted attribute value cannot end
 * the tag early. Returns `null` for anything that is not a well-formed tag
 * (no tag-name character after `<`/`</`, or a quote/tag that never closes
 * before the fragment ends) — the caller turns that into a loud
 * `CanvasMarkupError` naming the position, never a guessed repair.
 */
function scanTag(s: string, i: number): TagScan | null {
  let pos = i + 1;
  let closing = false;
  if (s[pos] === "/") {
    closing = true;
    pos += 1;
  }
  const nameMatch = TAG_NAME_RE.exec(s.slice(pos));
  if (nameMatch === null) return null;
  const rawName = nameMatch[0] as string;
  const tag = rawName.toLowerCase(); // case-fold: HTML tag names are case-insensitive
  pos += rawName.length;
  const attrsStart = pos;
  let quote: string | null = null;
  while (pos < s.length) {
    const ch = s[pos];
    if (quote !== null) {
      if (ch === quote) quote = null;
      pos += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      pos += 1;
      continue;
    }
    if (ch === ">") break;
    pos += 1;
  }
  if (pos >= s.length) return null; // ran off the end: unterminated tag/quote
  let attrsEnd = pos;
  let kind: TagScan["kind"] = closing ? "close" : "open";
  if (kind === "open" && s[attrsEnd - 1] === "/") {
    kind = "self-close";
    attrsEnd -= 1; // exclude the self-close marker from attrsRaw
  }
  return { kind, tag, attrsRaw: s.slice(attrsStart, attrsEnd), end: pos + 1 };
}

/**
 * Stack-based parse of one canvas fragment into an element tree. Every open
 * tag must close with the SAME tag before its parent does — a mismatched or
 * unclosed tag throws `CanvasMarkupError` rather than guessing a repair,
 * because a parser that silently reshuffles a malformed tree is a parser
 * that can silently reshuffle CONTENT.
 */
function parseNodes(c: Cursor, stopTag: string | null): Node[] {
  const nodes: Node[] = [];
  while (c.i < c.s.length) {
    if (c.s[c.i] !== "<") {
      const text = readText(c);
      if (text !== null) nodes.push(text);
      continue;
    }
    if (c.s.startsWith("<!--", c.i)) {
      skipComment(c);
      continue;
    }
    const scan = scanTag(c.s, c.i);
    if (scan === null) {
      throw new CanvasMarkupError(
        `slack-canvas-renderer: malformed markup at index ${c.i}: ${JSON.stringify(c.s.slice(c.i, c.i + 40))}`,
      );
    }
    c.i = scan.end;
    if (scan.kind !== "close") nodes.push(parseElement(c, scan));
    else if (closesParent(scan.tag, stopTag)) return nodes;
  }
  if (stopTag !== null) {
    throw new CanvasMarkupError(`slack-canvas-renderer: unclosed tag <${stopTag}>`);
  }
  return nodes;
}

/** The text up to the next tag, entities decoded; null when there is none. */
function readText(c: Cursor): TextNode | null {
  const next = c.s.indexOf("<", c.i);
  const raw = next === -1 ? c.s.slice(c.i) : c.s.slice(c.i, next);
  c.i = next === -1 ? c.s.length : next;
  return raw.length > 0 ? { type: "text", value: decodeEntities(raw) } : null;
}

/** Past one `<!-- … -->`. */
function skipComment(c: Cursor): void {
  // Comments are stripped SILENTLY — see the file header's TAG
  // VOCABULARY note on why this is not a vocabulary hole.
  const close = c.s.indexOf("-->", c.i + 4);
  if (close === -1) {
    throw new CanvasMarkupError(
      "slack-canvas-renderer: unterminated HTML comment — refusing to " +
        "silently drop the rest of the document",
    );
  }
  c.i = close + 3;
}

/**
 * Whether a closing tag closes the element being parsed (`stopTag`). The
 * close of a void element is ignored; any other mismatch throws.
 */
function closesParent(tag: string, stopTag: string | null): boolean {
  if (tag === stopTag) return true;
  // Real captures show Quip serializing `<img ...></img>`
  // — an explicit closing tag for a void element. Void opens never
  // push onto the stack, so their closes match nothing; browsers
  // ignore them, and so do we. Every OTHER mismatched close below
  // stays loud.
  if (VOID_TAGS.has(tag)) return false;
  throw new CanvasMarkupError(
    `slack-canvas-renderer: unexpected closing tag </${tag}>` +
      (stopTag === null ? " at the top level (no open tag to close)" : `, expected </${stopTag}>`),
  );
}

/** One opening (or self-closing) tag, the cursor just past it, → its element. */
function parseElement(c: Cursor, scan: TagScan): ElementNode {
  assertKnownTag(scan.tag);
  const attrs = parseAttrs(scan.attrsRaw);
  // Void elements (br) never have children and never wait for a closing
  // tag, self-closed or not — see the file header's VOID ELEMENT note.
  if (scan.kind === "self-close" || VOID_TAGS.has(scan.tag)) {
    return { type: "element", tag: scan.tag, attrs, children: [] };
  }
  return { type: "element", tag: scan.tag, attrs, children: parseNodes(c, scan.tag) };
}

/**
 * One text leaf, as appended after `out` (the inline string so far): escaped
 * unless inside `<code>`, and kept apart from a closing backtick already in
 * `out`.
 */
function renderTextLeaf(value: string, out: string, codeMode: boolean): string {
  // CommonMark splits the document into BLOCKS on blank lines BEFORE
  // it ever parses an inline code span — a literal blank line surviving
  // inside `<code>` content lets whatever follows it become a NEW block,
  // parsed as live markdown outside the backtick span entirely (a forged
  // "\n\n# fake heading" inside <code> rides straight through as a real
  // heading, in a downstream reader, despite never being escaped as text
  // — codeMode intentionally skips escapeForgedMarkdown for real code).
  // CommonMark's OWN code-span rule is the fix, not a special case: "line
  // endings are converted to spaces" before the span's content is used,
  // so a literal newline can never reach a block boundary from inside one.
  const rendered = codeMode ? value.replace(/\r\n|\r|\n/g, " ") : escapeForgedMarkdown(value);
  // Adjacent-backtick collision, half (b) — see the full rule at
  // `renderCodeSpan`'s half (a). A prose text leaf whose OWN escaped
  // value starts with a backtick, landing right after another span's
  // closing backtick, would read as one longer contiguous backtick run
  // to a markdown parser and merge two things that were never meant to
  // touch. `codeMode` is excluded: a `<code>` span's own text is real
  // code content, not a second span boundary, and already gets its own
  // separating logic in `renderCodeSpan`.
  return !codeMode && out.endsWith("`") && rendered.startsWith("`") ? ` ${rendered}` : rendered;
}

/**
 * One `<code>` span from its rendered content (`inner`, rendered in
 * codeMode), as appended after `out`, the inline string so far.
 */
function renderCodeSpan(inner: string, out: string): string {
  // Real structure from a real tag: this content is code, not prose,
  // so — uniquely among inline tags — its OWN text leaves are NOT run
  // through `escapeForgedMarkdown` (see the file header's
  // MARKDOWN-FORGERY DEFENSE note): that defense exists to stop TEXT
  // from masquerading as structure, and a `<code>` span already IS
  // structure, so escaping its content would just corrupt the code
  // the author actually wrote (a leading `#` in a shell snippet is
  // not a forged heading). `codeMode: true` carries that "don't
  // escape my text" instruction down through the SAME recursive
  // `renderInline`, rather than a separate collector, because a real
  // capture nests a mention inside `<code>`
  // (`<code>In progress <control><a>@U…</a></control></code>`, used
  // as an inline status annotation) — that mention still needs
  // resolving through `names`/`sanitizeName`, the same as anywhere
  // else. What still applies is CommonMark's OWN rule for inline code
  // spans: the delimiter run must be longer than any backtick run
  // inside the RENDERED content, so a snippet that itself contains
  // backticks can never prematurely close the span it is rendered
  // into — the code-content analogue of the fence-breaking done for
  // forged prose text.
  // ONE choke point for the blank-line breakout: text leaves, <br>, AND attribute-derived emissions (an
  // <img alt> or <lnk href> carrying a quoted newline) all flow into
  // this assembled string — normalizing HERE covers every present and
  // future source at once, instead of per-site whack-a-mole. CommonMark
  // converts a code span's line endings to spaces; so do we, for the
  // whole span, unconditionally.
  const raw = inner.replace(/\r\n|\r|\n/g, " ");
  const longestRun = Math.max(0, ...(raw.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  // CommonMark pads with one space on each side when the content
  // itself starts or ends with a backtick (or is empty) — otherwise
  // the fence and the content's own leading/trailing backtick would
  // read as one longer, mismatched delimiter run.
  const pad = raw.startsWith("`") || raw.endsWith("`") || raw.length === 0;
  const rendered = pad ? `${fence} ${raw} ${fence}` : `${fence}${raw}${fence}`;
  // Adjacent-backtick collision, half (a). Two
  // sibling `<code>` spans back to back — or a `<code>` span landing
  // right after prose text that itself ends in a literal backtick —
  // produce two fence strings with nothing between them
  // (`` `a` `` immediately followed by `` `b` ``). To a markdown
  // reader that is just one longer, contiguous run of backticks:
  // CommonMark's code-span rule opens on the FIRST backtick run it
  // sees and closes on the next run of the SAME length, with no
  // concept of "two spans" in between, so `` `a``b` `` reads back as
  // ONE span containing "a``b" rather than two spans "a" and "b". The
  // minimal fix is a single separating space whenever this span would
  // otherwise start flush against a backtick already in `out` — it
  // costs nothing visually (markdown collapses the extra space) and
  // guarantees two independent delimiter runs. Half (b) of this same
  // rule lives in `renderTextLeaf`, for the mirror case: a
  // prose backtick landing right after a span's CLOSING backtick.
  return out.endsWith("`") ? ` ${rendered}` : rendered;
}

/** An `<a>`'s trimmed rendered content (`inner`) → the mention it wraps. */
function renderMention(inner: string, names: (userId: string) => string): string {
  const userMatch = /^@([A-Z0-9]+)$/.exec(inner);
  if (userMatch !== null) {
    const userId = userMatch[1] as string;
    return `@${sanitizeName(names(userId), userId)}`;
  }
  // Channel mention: Quip emits these as `<a>#C…</a>`, the
  // same raw-text-wrapper convention as a @USERID mention, just a
  // different sigil. The optional leading backslash below is not
  // something Quip ever wrote — it is OUR OWN `escapeForgedMarkdown`
  // (already applied above, since a leading "#" is one of the
  // markdown-structural characters that function escapes on a text
  // node) showing back up here, and has to be tolerated rather than
  // treated as forgery. Channel-NAME resolution (`C0000000000` →
  // `#general`) is a seam this renderer does not have — no
  // `channels.info` lookup is wired in — so the mention renders as
  // its bare, unresolved ID: a bounded, documented limitation,
  // id-visible exactly like an unresolved @USERID falls back to its
  // raw id above. Rendering a live, unescaped "#…" here is only safe
  // to the extent the downstream reader is a CommonMark/GFM-class
  // markdown consumer: ATX headings require a space after the `#`
  // (`#C0000000000` has none, so it can never open one), which is
  // exactly the rule this safety argument leans on — a looser dialect
  // that treats a bare leading `#` as a heading marker regardless of
  // spacing would need this re-checked.
  // Caveat: this tolerance is necessarily one-directional. A
  // canvas author who somehow typed a LITERAL backslash immediately
  // before a raw "#C…" mention (not something any real capture has
  // shown) would be indistinguishable here from our own escape
  // artifact — both take this same branch and both render with the
  // backslash stripped.
  const channelMatch = /^\\?(#C[A-Z0-9]+)$/.exec(inner);
  if (channelMatch !== null) {
    return channelMatch[1] as string;
  }
  // File mention: Quip wraps a
  // bare Slack FILE id, `<a>F0000000000</a>`, no sigil at all —
  // unlike `@U…`/`#C…` there is no punctuation character for
  // `escapeForgedMarkdown` to ever touch, so no backslash tolerance
  // is needed here. Same bounded limitation as the channel case: no
  // `files.info` lookup is wired in, so it renders as its bare,
  // unresolved id.
  const fileMatch = /^(F[A-Z0-9]+)$/.exec(inner);
  if (fileMatch !== null) {
    return fileMatch[1] as string;
  }
  throw new CanvasMarkupError(
    `slack-canvas-renderer: <a> must wrap a raw @USERID, #CHANNELID or FILEID mention, got ${JSON.stringify(inner)}`,
  );
}

/**
 * An `<img>` → `:alt:`, or `[image]` without one. Meaning over pixels — see
 * the file header's VOID ELEMENTS/INLINE notes. `alt` is untrusted,
 * text-derived content: escaped the same as any other text leaf (unless a
 * parent `<code>` put us in codeMode), never the `src` (proxied,
 * authenticated, useless outside a live Slack session).
 */
function renderImage(alt: string | undefined, codeMode: boolean): string {
  return alt !== undefined && alt.length > 0
    ? `:${codeMode ? alt : escapeForgedMarkdown(alt)}:`
    : "[image]";
}

/** A `<lnk href>` → `text (href)`, the message digest's link rule. */
function renderLink(
  node: ElementNode,
  names: (userId: string) => string,
  codeMode: boolean,
  cellMode: boolean,
): string {
  const href = node.attrs.href;
  if (href === undefined || href.length === 0) {
    throw new CanvasMarkupError("slack-canvas-renderer: <lnk> is missing href");
  }
  const text = renderInline(node.children, names, codeMode, cellMode).trim();
  return `${text} (${href})`;
}

/**
 * Inline content → one string. `names`/`sanitizeName` convention: see the
 * file header's TAG VOCABULARY note on `a`. TEXT nodes run through
 * `escapeForgedMarkdown` — see the file header's MARKDOWN-FORGERY DEFENSE
 * note; element-derived output (`**…**`, the block prefixes added in
 * `collectBlocks`/`renderList`) is never touched.
 *
 * `codeMode` is on for exactly one thing: text leaves inside a `<code>`
 * span. See `renderCodeSpan` for the full reasoning; it is threaded
 * through every recursive call (not just kept local to `code`'s own
 * handling) because a real capture showed a `<code>`
 * wrapping a `<control><a>@U…</a></control>` mention, not bare text — so
 * `<code>` needs the SAME mention/link/nesting machinery every other inline
 * tag gets, just with its own text left unescaped.
 *
 * `cellMode` is on for exactly one thing too: rendering inside a `<td>`
 * (threaded down from `renderTableCell`, same shape as `codeMode`) — see the
 * `br` case below for why a table cell needs a different line-break token
 * than everywhere else.
 */
function renderInline(
  nodes: readonly Node[],
  names: (userId: string) => string,
  codeMode = false,
  cellMode = false,
): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += renderTextLeaf(node.value, out, codeMode);
      continue;
    }
    switch (node.tag) {
      case "span":
      case "control":
        out += renderInline(node.children, names, codeMode, cellMode);
        break;
      case "b":
        out += `**${renderInline(node.children, names, codeMode, cellMode)}**`;
        break;
      case "i":
        out += `_${renderInline(node.children, names, codeMode, cellMode)}_`;
        break;
      case "u":
        // Markdown has no underline. Render the children UNSTYLED — content
        // kept, styling deliberately dropped — rather than reaching for
        // `__…__`, which is markdown BOLD in most flavors and would forge a
        // different kind of emphasis the source never asked for. See the
        // file header's VOCABULARY GAPS CLOSED note.
        out += renderInline(node.children, names, codeMode, cellMode);
        break;
      case "del":
        out += `~~${renderInline(node.children, names, codeMode, cellMode)}~~`;
        break;
      case "code":
        out += renderCodeSpan(renderInline(node.children, names, true, cellMode), out);
        break;
      case "br":
        // Inside a table cell, a raw "\n" would break the one-line GFM row
        // invariant (`renderTable` joins one row per source line) — GFM's
        // conventional in-cell line break is the same literal "<br>" string
        // `renderTableCell` already uses to join multiple `<p>` "lines"
        // within one cell, so a `<br>` reaches for that same joiner here
        // rather than a real newline.
        //
        // Inside a CODE span, a raw "\n" reopens the block-splitting breakout
        // the text-leaf normalization closes (two <br>s = a blank line = the
        // span splits into blocks and everything after is live markdown):
        // same CommonMark rule as text leaves, a code
        // span's line endings become spaces. codeMode outranks cellMode —
        // a space is row-safe too.
        out += codeMode ? " " : cellMode ? "<br>" : "\n";
        break;
      case "img":
        out += renderImage(node.attrs.alt, codeMode);
        break;
      case "a":
        out += renderMention(renderInline(node.children, names, codeMode, cellMode).trim(), names);
        break;
      case "lnk":
        out += renderLink(node, names, codeMode, cellMode);
        break;
      default:
        // A BLOCK tag (div/h1/h2/h3/p/ul) or <li> reached where only inline
        // content is legal — the vocabulary is known, the position is not.
        throw new CanvasMarkupError(
          `slack-canvas-renderer: <${node.tag}> cannot appear inline (inside p/li/h1/h2/h3/lnk/a/b)`,
        );
    }
  }
  return out;
}

/**
 * One `<ul>` → one list block. Every child must be a `<li>` (whitespace-only
 * text between tags is tolerated) —
 * anything else is markup this renderer does not know how to place inside a
 * list without guessing.
 */
function renderList(ul: ElementNode, names: (userId: string) => string, depth = 0): string {
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  for (const child of ul.children) {
    if (child.type === "text") {
      if (child.value.trim().length === 0) continue;
      throw new CanvasMarkupError(
        "slack-canvas-renderer: <ul> has non-whitespace text outside <li>",
      );
    }
    if (child.tag === "ul") {
      // Real captures show Quip serializing nested lists as
      // <ul> DIRECTLY inside <ul> — not wrapped in an <li> the way HTML
      // canon suggests. Render as a two-space-indented sublist; anything
      // else inside a list stays loud below.
      lines.push(renderList(child, names, depth + 1));
      continue;
    }
    if (child.tag !== "li") {
      throw new CanvasMarkupError(
        `slack-canvas-renderer: <ul> child must be <li>, got <${child.tag}>`,
      );
    }
    // Split into whitespace-separated class tokens rather than a substring
    // test: "unchecked".includes("checked") is true, so a naive substring
    // check would render every unchecked item as checked. A name→value
    // ATTRS MAP (not a positional read) means this is unaffected by
    // attribute order or by extra, unrecognized attributes sitting next to
    // `class` — see the file header's LIST ITEM CHECKBOX note.
    const classes = new Set((child.attrs.class ?? "").split(/\s+/).filter(Boolean));
    // See the file header: only an EXPLICIT checkbox class renders as a
    // checkbox — an ordinary bullet never grows a box that was never there.
    const marker = classes.has("checked") ? "- [x] " : classes.has("unchecked") ? "- [ ] " : "- ";
    lines.push(`${indent}${marker}${renderInline(child.children, names).trim()}`);
  }
  return lines.join("\n");
}

/**
 * One `<td>`'s content → one cell string. Real captures show Quip wraps EVERY cell's content in
 * its usual per-line `<p class="line">`, the same wrapper a top-level
 * paragraph gets — a `<td>` is not special, it is just another container
 * Quip happens to put a `<p>` inside. So a `<td>` here accepts one or more
 * `<p>` "lines" (multiple `<p>`s in one cell join with a literal `<br>`,
 * since a raw newline would break the pipe-table row), optionally wrapped in
 * a transparent `<div>`. An EARLIER version of this function also accepted
 * bare inline content directly under `<td>` (no `<p>` wrapper) — that shape
 * was never observed in a real capture, existed only for hand-written test
 * fixtures, and contradicted the file's own closed-grammar doctrine (a shape
 * this renderer accepts but Slack has never actually sent is exactly the
 * kind of guess "fail loud on the unknown" exists to rule out), so it is
 * gone: bare text or an inline tag directly under `<td>` now throws
 * `CanvasMarkupError` like any other unexpected shape. Anything else — a
 * `<ul>`, a nested `<table>`, another heading — is still out of scope for
 * this closed table grammar and throws too, the same "closed grammar, loud"
 * refusal `renderList` already applies to `<ul>` children that are not
 * `<li>`.
 */
function renderTableCell(td: ElementNode, names: (userId: string) => string): string {
  const lines: string[] = [];
  const walk = (nodes: readonly Node[]): void => {
    for (const node of nodes) {
      if (node.type === "text") {
        if (node.value.trim().length === 0) continue;
        throw new CanvasMarkupError(
          "slack-canvas-renderer: <td> has non-whitespace text outside <p> — bare inline content directly under <td> is out of scope for this closed table grammar, only <p> lines (optionally <div>-wrapped)",
        );
      }
      if (node.tag === "div") {
        // Transparent, mirroring collectBlocks's own <div> handling.
        walk(node.children);
        continue;
      }
      if (node.tag === "p") {
        // A real Quip "line" — its own entry in the cell. `cellMode: true`
        // (see the file header's `cellMode` note on `renderInline`) makes a
        // `<br>` inside this paragraph render as the literal "<br>" string
        // instead of a raw "\n" — a real newline here would break the
        // one-line-per-row GFM invariant `renderTable` depends on.
        lines.push(renderInline(node.children, names, false, true).trim());
        continue;
      }
      if (node.tag === "ul") {
        // A list inside a cell (2026-10-15, #publications canvas): one line
        // per item, joined with the literal "<br>" like multiple <p> lines.
        lines.push(...renderList(node, names).split("\n"));
        continue;
      }
      throw new CanvasMarkupError(
        `slack-canvas-renderer: <td> may contain only <p> lines (optionally wrapped in <div>), got <${node.tag}> — deeper block nesting, or bare inline content directly under <td>, is out of scope for this closed table grammar`,
      );
    }
  };
  walk(td.children);
  return lines.filter((line) => line.length > 0).join("<br>");
}

/**
 * Filter a node list down to element children of exactly one expected tag —
 * shared by `renderTable`'s two identical validation shapes (`<tr>` under
 * `<table>`, `<td>` under `<tr>`), which duplicated this check verbatim
 * before this extraction. A whitespace-only text child is tolerated and
 * dropped (Quip's own formatting whitespace between tags); non-whitespace
 * text or an element of the wrong tag throws `CanvasMarkupError` naming what
 * was expected — the same "closed grammar, loud" refusal every other shape
 * mismatch in this file gets, never a silent skip or a guessed repair.
 *
 * `renderList`'s `<ul>`/`<li>` validation is deliberately NOT folded into
 * this helper: its nested-`<ul>`-directly-inside-`<ul>` tolerance (see the
 * note at `renderList`) makes it a genuinely different shape, and
 * forcing it through a two-case helper would cost more clarity than the
 * duplication it would remove.
 */
function expectChildren(
  children: readonly Node[],
  tag: string | readonly string[],
  parentLabel: string,
): ElementNode[] {
  const tags = typeof tag === "string" ? [tag] : tag;
  const label = tags.map((t) => `<${t}>`).join(" or ");
  const out: ElementNode[] = [];
  for (const child of children) {
    if (child.type === "text") {
      if (child.value.trim().length === 0) continue;
      throw new CanvasMarkupError(
        `slack-canvas-renderer: ${parentLabel} has non-whitespace text outside ${label}`,
      );
    }
    if (!tags.includes(child.tag)) {
      throw new CanvasMarkupError(
        `slack-canvas-renderer: ${parentLabel} child must be ${label}, got <${child.tag}>`,
      );
    }
    out.push(child);
  }
  return out;
}

/**
 * One `<table>` → one GFM markdown table. Every direct child must be a
 * `<tr>`, every `<tr>` child a `<td>` — the same "closed grammar, loud"
 * refusal `renderList` already applies to `<ul>`/`<li>`, via `expectChildren`
 * above. The first `<tr>` becomes the header row; the `| --- |` separator
 * GFM requires is derived from its column count; every later `<tr>` is a
 * body row. Cell content is handled by `renderTableCell` above.
 *
 * Three shapes throw rather than render, per the same closed-grammar, loud
 * doctrine as everywhere else in this file: a `<table>` with no `<tr>` rows
 * (would otherwise render `""` and vanish SILENTLY behind
 * `renderCanvasBody`'s own empty-block filter — a table Slack sent turning
 * into nothing, with no signal); a `<tr>` with no `<td>` cells (would
 * otherwise render the degenerate `|  |`, a row of nothing that reads as
 * real content); and a body row whose cell count does not match the
 * header's (a ragged table is not valid GFM — most renderers either drop the
 * extra cells or pad the short row with blanks, silently reshuffling data
 * that was never meant to move columns).
 */
function renderTable(table: ElementNode, names: (userId: string) => string): string {
  const trs = expectChildren(table.children, "tr", "<table>");
  if (trs.length === 0) {
    throw new CanvasMarkupError(
      "slack-canvas-renderer: <table> has no <tr> rows (empty table) — " +
        'rendering it as "" would let it vanish silently behind the ' +
        "empty-block filter in renderCanvasBody",
    );
  }
  const rows: string[][] = trs.map((tr, trIndex) => {
    // Slack renders a table's header row with <th> cells; same shape as <td>.
    const tds = expectChildren(tr.children, ["td", "th"], "<tr>");
    if (tds.length === 0) {
      throw new CanvasMarkupError(
        `slack-canvas-renderer: <tr> at row ${trIndex + 1} has no <td> cells (empty row) — rendering it would produce the degenerate "|  |"`,
      );
    }
    return tds.map((td) =>
      // A literal `|` in the cell's own rendered text would silently open a
      // column no author typed — escaped for the same reason a forged
      // markdown-structural character or a literal backtick fence is
      // neutralized elsewhere in this file (see the file header's
      // MARKDOWN-FORGERY DEFENSE note), just scoped to the one character
      // that is structural inside a table row rather than a whole document.
      renderTableCell(td, names).replace(/\|/g, "\\|"),
    );
  });
  const header = rows[0] as string[];
  const body = rows.slice(1);
  body.forEach((cells, i) => {
    if (cells.length !== header.length) {
      throw new CanvasMarkupError(
        `slack-canvas-renderer: table row ${i + 2} has ${cells.length} cell(s), header row has ${header.length} — ragged tables are not valid GFM`,
      );
    }
  });
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...body.map((cells) => `| ${cells.join(" | ")} |`),
  ];
  return lines.join("\n");
}

/**
 * Block-level nodes → one markdown string per block, in document order.
 * `div` is transparent (Quip wraps list groups and sections in one for
 * styling this renderer has no use for) — recursing into it is what lets a
 * `<ul>` nested three `<div>`s deep still surface as a top-level block.
 * A bare TEXT node at block level (no wrapping `<p>`) runs through
 * `escapeForgedMarkdown` too — see the file header's MARKDOWN-FORGERY
 * DEFENSE note; without it, stray top-level text reading `# fake heading`
 * would become its own indistinguishable-from-real block.
 */
function collectBlocks(
  nodes: readonly Node[],
  names: (userId: string) => string,
  out: string[],
): void {
  for (const node of nodes) {
    if (node.type === "text") {
      const trimmed = escapeForgedMarkdown(node.value).trim();
      if (trimmed.length > 0) out.push(trimmed);
      continue;
    }
    switch (node.tag) {
      case "div":
        collectBlocks(node.children, names, out);
        break;
      case "h1":
        out.push(`# ${renderInline(node.children, names).trim()}`);
        break;
      case "h2":
        out.push(`## ${renderInline(node.children, names).trim()}`);
        break;
      case "h3":
        out.push(`### ${renderInline(node.children, names).trim()}`);
        break;
      case "p":
        out.push(renderInline(node.children, names).trim());
        break;
      case "ul":
        out.push(renderList(node, names));
        break;
      case "blockquote": {
        // A container of blocks (2026-10-15, #publications canvas: p, ul and
        // div inside), so render the inner blocks and quote every line.
        const inner: string[] = [];
        collectBlocks(node.children, names, inner);
        const quoted = inner
          .join("\n\n")
          .split("\n")
          .map((l) => (l.length > 0 ? `> ${l}` : ">"))
          .join("\n");
        if (inner.length > 0) out.push(quoted);
        break;
      }
      case "img":
        // An embedded image block (2026-10-15, #publications canvas:
        // `<div><img src="/collab-slack-blob/…"></div>`), rendered exactly as
        // the inline form is, as its own paragraph.
        out.push(renderInline([node], names).trim());
        break;
      case "hr":
        // A block-level VOID element: never has children, so
        // there is nothing to recurse into, only the marker to emit.
        out.push("---");
        break;
      case "table":
        out.push(renderTable(node, names));
        break;
      default:
        // b/i/u/del/code/span/control/a/lnk/br/img/li/tr/td reached at
        // block level — every one of these is inline-only or table-internal.
        throw new CanvasMarkupError(
          `slack-canvas-renderer: <${node.tag}> is inline-only and cannot appear at block level`,
        );
    }
  }
}

/**
 * Render one canvas's Quip-derived HTML fragment (from `GET file.url_private`)
 * into a markdown-ish body. Throws `CanvasUnknownTagError` for markup outside the closed
 * vocabulary and `CanvasMarkupError` for known markup used in an unexpected
 * shape — both loud, both named, per the file header.
 *
 * Empty paragraphs (Quip's blank-line spacer between sections) render as
 * empty blocks and are filtered before joining, so they contribute nothing
 * rather than a run of blank lines that would drift on every re-render.
 */
export function renderCanvasBody(html: string, names: (userId: string) => string): string {
  const cursor: Cursor = { s: html.trim(), i: 0 };
  const roots = parseNodes(cursor, null);
  const blocks: string[] = [];
  collectBlocks(roots, names, blocks);
  return blocks.filter((block) => block.length > 0).join("\n\n");
}
