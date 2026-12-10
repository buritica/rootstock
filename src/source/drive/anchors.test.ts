import { describe, expect, test } from "bun:test";
import {
  anchoredPartUrls,
  type DocHeading,
  headingsOfDocument,
  partPageRanges,
} from "./anchors.ts";

const URL = "https://docs.google.com/document/d/abc/edit";
const h = (headingId: string, text: string, tabId = "t.0"): DocHeading => ({
  tabId,
  headingId,
  text,
});
const at = (headingId: string, tabId = "t.0") => `${URL}?tab=${tabId}#heading=${headingId}`;

describe("anchoredPartUrls", () => {
  const content = [
    "Front matter",
    "Growth",
    "Growth stalled after 2008.",
    "Jobs",
    "Workers left farming.",
    "More on jobs.",
  ].join("\n\n");

  test("each part cites the heading it starts under; before the first heading, the top", () => {
    const parts = [
      "Front matter",
      "Growth\n\nGrowth stalled after 2008.",
      "Jobs\n\nWorkers left farming.",
      "More on jobs.",
    ];
    expect(anchoredPartUrls(URL, content, parts, [h("h.g", "Growth"), h("h.j", "Jobs")])).toEqual([
      URL,
      at("h.g"),
      at("h.j"),
      at("h.j"),
    ]);
  });

  test("a table of contents above the headings does not capture them", () => {
    const withToc = `Contents\nGrowth\nJobs\n\n${content}`;
    const parts = [
      "Contents\nGrowth\nJobs",
      "Front matter",
      "Growth\n\nGrowth stalled after 2008.",
      "Jobs\n\nWorkers left farming.",
    ];
    expect(anchoredPartUrls(URL, withToc, parts, [h("h.g", "Growth"), h("h.j", "Jobs")])).toEqual([
      URL,
      URL,
      at("h.g"),
      at("h.j"),
    ]);
  });

  test("a heading's text inside a sentence is not the heading", () => {
    const text = "Intro mentions Jobs here.\n\nJobs\n\nBody.";
    expect(
      anchoredPartUrls(
        URL,
        text,
        ["Intro mentions Jobs here.", "Jobs\n\nBody."],
        [h("h.j", "Jobs")],
      ),
    ).toEqual([URL, at("h.j")]);
  });

  test("a heading the export does not contain is skipped, not guessed", () => {
    const parts = ["Front matter", "Growth\n\nGrowth stalled after 2008."];
    expect(
      anchoredPartUrls(URL, content, parts, [h("h.x", "Not in the export"), h("h.g", "Growth")]),
    ).toEqual([URL, at("h.g")]);
  });

  test("the tab rides the link, and a part that cannot be located continues the previous part's section", () => {
    const text = "One\n\nA\n\nTwo\n\nB";
    expect(
      anchoredPartUrls(
        `${URL}?usp=x#old`,
        text,
        ["One\n\nA", "Two\n\nB", "ghost"],
        [h("h.1", "One", "t.a"), h("h.2", "Two", "t.b")],
      ),
    ).toEqual([at("h.1", "t.a"), at("h.2", "t.b"), at("h.2", "t.b")]);
    expect(anchoredPartUrls(URL, text, ["ghost", "One\n\nA"], [h("h.1", "One")])).toEqual([
      URL,
      at("h.1"),
    ]);
  });

  test("no headings: every part cites the top", () => {
    expect(anchoredPartUrls(URL, content, ["Front matter"], [])).toEqual([URL]);
  });
});

describe("headingsOfDocument", () => {
  const para = (style: string, text: string, headingId?: string) => ({
    paragraph: {
      paragraphStyle: { namedStyleType: style, headingId },
      elements: [{ textRun: { content: `${text}\n` } }],
    },
  });

  test("keeps TITLE and HEADING_n in order across tabs and child tabs; drops bookmarked body text", () => {
    const doc = {
      tabs: [
        {
          tabProperties: { tabId: "t.0" },
          documentTab: {
            body: {
              content: [
                para("TITLE", "Paper", "h.t"),
                para("NORMAL_TEXT", "a bookmarked paragraph", "h.b"),
                para("HEADING_2", "Growth", "h.g"),
                para("HEADING_3", "No id"),
                {},
              ],
            },
          },
          childTabs: [
            {
              tabProperties: { tabId: "t.1" },
              documentTab: {
                body: { content: [para("HEADING_1", "Annex", "h.a")] },
              },
            },
          ],
        },
      ],
    };
    expect(headingsOfDocument(doc)).toEqual([
      { tabId: "t.0", headingId: "h.t", text: "Paper" },
      { tabId: "t.0", headingId: "h.g", text: "Growth" },
      { tabId: "t.1", headingId: "h.a", text: "Annex" },
    ]);
  });

  test("an empty or odd response is no headings, not a throw", () => {
    expect(headingsOfDocument(null)).toEqual([]);
    expect(headingsOfDocument({})).toEqual([]);
    expect(headingsOfDocument({ tabs: [{}] })).toEqual([]);
  });
});

describe("partPageRanges", () => {
  // Three pages; page 2 is blank (-1). Parts: page 1 alone, then a part that
  // runs from page 3's opening to the end.
  const content = "Page one text.\n\nPage three starts.\n\nPage three continues.";
  const starts = [0, -1, 16];

  test("each part spans from the page it starts on to the page it ends on", () => {
    expect(
      partPageRanges(
        content,
        ["Page one text.", "Page three starts.\n\nPage three continues."],
        starts,
      ),
    ).toEqual([
      [1, 1],
      [3, 3],
    ]);
    expect(partPageRanges(content, [content], starts)).toEqual([[1, 3]]);
  });

  test("a part that cannot be located widens from the part before it; none before it, no range", () => {
    expect(partPageRanges(content, ["Page one text.", "ghost"], starts)).toEqual([
      [1, 3],
      [1, 3],
    ]);
    expect(partPageRanges(content, ["ghost"], starts)).toEqual([null]);
  });

  test("no page starts, no ranges", () => {
    expect(partPageRanges(content, ["Page one text."], [])).toEqual([null]);
  });
});
