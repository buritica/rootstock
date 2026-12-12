// documentText against Postgres on every transactor kind, over an app's own
// table (not the target schema): windows count characters as Postgres does,
// the policy leaves long rows' text out, and rows come back in key order.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openTestTransactor } from "../db/transactor.pg-support.ts";
import {
  type DocumentTextInput,
  type DocumentTextRow,
  documentText,
  ident,
  pageOf,
  pickDocuments,
  sql,
} from "./index.ts";

const db = openTestTransactor();
const s = `documents_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const run = async (input: Omit<DocumentTextInput, "from" | "key" | "keyType" | "body">) => {
  const f = documentText({
    from: sql`${ident(`${s}.notes`)} n`,
    key: sql`n.note_id`,
    keyType: "bigint",
    body: sql`n.content`,
    where: sql`NOT n.hidden`,
    ...input,
  });
  const rows = await db.transactor.sql.unsafe<DocumentTextRow>(f.text, f.params as unknown[]);
  return rows.map((r) => ({ key: String(r.key), length: Number(r.length), text: r.text }));
};

const LONG = `🧰${"x".repeat(48)}🧰`; // 50 characters, two of them astral

beforeAll(async () => {
  const q = db.transactor.sql;
  await q.unsafe(`CREATE SCHEMA "${s}"`);
  await q.unsafe(
    `CREATE TABLE "${s}".notes (note_id bigint PRIMARY KEY, content text, hidden boolean NOT NULL DEFAULT false)`,
  );
  await q.unsafe(
    `INSERT INTO "${s}".notes (note_id, content, hidden) VALUES
       (1, 'short note', false), (2, $1, false), (3, NULL, false), (4, 'hidden', true)`,
    [LONG],
  );
});

afterAll(async () => {
  await db.transactor.sql.unsafe(`DROP SCHEMA "${s}" CASCADE`);
  await db.close();
});

describe("documentText", () => {
  test("rows in key order, hidden and unknown keys left out, a null body is empty", async () => {
    const rows = await run({ keys: [2, 9, 4, 3, 1], maxChars: 100 });
    expect(rows).toEqual([
      { key: "2", length: 50, text: LONG },
      { key: "3", length: 0, text: "" },
      { key: "1", length: 10, text: "short note" },
    ]);
  });

  test("windows count characters, so an astral character is never split", async () => {
    const [first] = await run({ keys: [2], maxChars: 2 });
    expect(first?.text).toBe("🧰x");
    const [last] = await run({ keys: [2], offset: 48, maxChars: 10 });
    expect(last?.text).toBe("x🧰");
    expect(pageOf(last as DocumentTextRow, 48).nextOffset).toBeNull();
    const pages: string[] = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const [row] = await run({ keys: [2], offset, maxChars: 7 });
      pages.push(row?.text ?? "");
      offset = pageOf(row as DocumentTextRow, offset).nextOffset;
    }
    expect(pages.join("")).toBe(LONG);
  });

  test("the policy reads text only for the top N and the short ones", async () => {
    const rows = await run({
      keys: [2, 1],
      maxChars: 20,
      only: { firstN: 0, wholeBelowChars: 10 },
    });
    expect(rows.map((r) => r.text)).toEqual([null, "short note"]);
    const top = await run({ keys: [2, 1], maxChars: 20, only: { firstN: 1, wholeBelowChars: 10 } });
    expect(pickDocuments(top, { wholeBelowChars: 10, fullTopN: 1 }).documents).toEqual([
      { key: "2", text: LONG.slice(0, 21), length: 50, whole: false, nextOffset: 20 },
      { key: "1", text: "short note", length: 10, whole: true, nextOffset: null },
    ]);
  });
});
