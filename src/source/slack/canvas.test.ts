import { describe, expect, test } from "bun:test";
import { CanvasMarkupError, renderCanvasBody } from "./index.ts";

const names = (id: string) => (id === "U1" ? "Ana Example" : id);
const render = (html: string) => renderCanvasBody(html, names);

describe("renderCanvasBody: every shape it accepts", () => {
  test.each([
    ["numeric entities and a self-closed br", "<p>&#x41;&#66; <br/>x</p>", "AB \nx"],
    ["a comment is stripped", "<p>a<!-- c -->b</p>", "ab"],
    [
      "an explicit close of a void tag is ignored",
      '<p><img src="x" alt="pic"></img>y</p>',
      ":pic:y",
    ],
    [
      "span and u are transparent",
      "<p><span>s</span> <u>u</u> <del>d</del> <i>i</i></p>",
      "s u ~~d~~ _i_",
    ],
    [
      "code keeps its text, folds newlines, outgrows inner backticks",
      "<p><code># x\ny</code><code>`a`</code></p>",
      "`# x y` `` `a` ``",
    ],
    [
      "an empty code span pads; a mention and a br inside code",
      "<p><code></code> <code><a>@U1</a><br>z</code></p>",
      "`  ` `@Ana Example z`",
    ],
    ["a prose backtick after a code span is kept apart", "<p><code>a</code>`b</p>", "`a` `b"],
    ["a code span after a prose backtick is kept apart", "<p>x`<code>c</code></p>", "x` `c`"],
    ["an image without alt", '<p><img src="x"> <img alt=""></p>', "[image] [image]"],
    [
      "channel and file mentions stay ids; a user mention is trimmed",
      "<p><a>#C123</a> <a>F0AB</a> <a> @U9 </a></p>",
      "#C123 F0AB @U9",
    ],
    ["a list nested directly in a list", "<ul> <li>a</li><ul><li>b</li></ul></ul>", "- a\n  - b"],
    [
      "a cell of div-wrapped lines, a br and a list",
      "<table><tr><td><div><p>a<br>b</p><p></p></div><ul><li>c</li></ul></td></tr></table>",
      "| a<br>b<br>- c |\n| --- |",
    ],
    [
      "th cells and whitespace between rows",
      "<table> <tr> <th><p>h</p></th> </tr> </table>",
      "| h |\n| --- |",
    ],
    [
      "block text, h3, blockquote, an image block and a rule",
      'stray # text<h3>three</h3><blockquote><p>q</p><p></p><ul><li>i</li></ul></blockquote><blockquote></blockquote><div><img src="/b" alt="pic"></div><hr/>',
      "stray # text\n\n### three\n\n> q\n>\n>\n>\n> - i\n\n:pic:\n\n---",
    ],
    ["a quoted > and an unquoted attribute", "<p a='x>y' class=checked>ok</p>", "ok"],
    ["tag names fold case", "<P>Upper</P>", "Upper"],
  ])("%s", (_, html, expected) => {
    expect(render(html)).toBe(expected);
  });
});

describe("renderCanvasBody: every shape it refuses", () => {
  test.each([
    ["<p>&#x110000;</p>", "numeric entity &#x110000; is not a valid Unicode code point"],
    ["<p>&#55296;</p>", "numeric entity &#55296; is not a valid Unicode code point"],
    ["<p>< x</p>", 'malformed markup at index 3: "< x</p>"'],
    ['<p a="x>', "malformed markup at index 0"],
    ["<p>x</div>", "unexpected closing tag </div>, expected </p>"],
    ["</p>", "unexpected closing tag </p> at the top level (no open tag to close)"],
    ["<p>x", "unclosed tag <p>"],
    ["<p><a>nope</a></p>", '<a> must wrap a raw @USERID, #CHANNELID or FILEID mention, got "nope"'],
    ["<p><lnk>x</lnk></p>", "<lnk> is missing href"],
    ['<p><lnk href="">x</lnk></p>', "<lnk> is missing href"],
    ["<p><ul></ul></p>", "<ul> cannot appear inline"],
    ["<ul>text<li>a</li></ul>", "<ul> has non-whitespace text outside <li>"],
    ["<table><tr><td>bare</td></tr></table>", "<td> has non-whitespace text outside <p>"],
    ["<table><tr><td><h1>x</h1></td></tr></table>", "<td> may contain only <p> lines"],
    ["<table>t</table>", "<table> has non-whitespace text outside <tr>"],
    ["<table><p>x</p></table>", "<table> child must be <tr>, got <p>"],
    ["<table></table>", "<table> has no <tr> rows (empty table)"],
    ["<table><tr></tr></table>", "<tr> at row 1 has no <td> cells (empty row)"],
    [
      "<table><tr><td><p>a</p></td></tr><tr><td><p>a</p></td><td><p>b</p></td></tr></table>",
      "table row 2 has 2 cell(s), header row has 1",
    ],
    ["<b>x</b>", "<b> is inline-only and cannot appear at block level"],
    ["<li>x</li>", "<li> is inline-only and cannot appear at block level"],
  ])("%s", (html, message) => {
    expect(() => render(html)).toThrow(CanvasMarkupError);
    expect(() => render(html)).toThrow(`slack-canvas-renderer: ${message}`);
  });
});
