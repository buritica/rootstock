import { expect, test } from "bun:test";
import { CORE_EDGES, CORE_KINDS, defineVocabulary } from "../../src/graph/index.ts";
import { decideArchival } from "../../src/source/index.ts";
import { archivalPolicy, config, MIGRATION, migrationText, vocabulary } from "./app.ts";

const DIR = `${import.meta.dir}`;

test("the committed migration is the template's text: an app snapshots it once", async () => {
  expect(await Bun.file(`${DIR}/migrations/${MIGRATION}`).text()).toBe(migrationText("minimal"));
});

test("2. the vocabulary is the core plus the app's one kind, and a core term cannot be redefined", () => {
  expect(vocabulary.kinds).toEqual([...CORE_KINDS.map((k) => k.name), "tool"]);
  expect(vocabulary.edges).toEqual(CORE_EDGES.map((e) => e.name));
  expect(() =>
    defineVocabulary({ kinds: [{ name: "person", meaning: "x" }], surfaces: ["a"] }),
  ).toThrow("already defined");
});

test("the default listing brake refuses a broken listing that would archive half the corpus", () => {
  const policy = archivalPolicy(config("minimal"));
  const held = Array.from({ length: 1_000 }, (_, i) => ({ nativeId: `n${i}`, missingSince: null }));
  const listed = new Set(held.slice(499).map((h) => h.nativeId));
  const d = decideArchival(held, listed, {
    complete: true,
    declaredEmpty: false,
    nowMs: 0,
    policy,
  });
  expect(d).toEqual({ kind: "refused", reason: "brake", planned: 499, held: 1_000 });
  const partial = decideArchival(held, listed, {
    complete: false,
    declaredEmpty: false,
    nowMs: 0,
    policy,
  });
  expect(partial).toMatchObject({ kind: "refused", reason: "incomplete" });
});

test("12. the whole app stays within the size budget (target §9: under 500 lines)", async () => {
  let lines = 0;
  for (const f of ["app.ts", "serve.ts"])
    lines += (await Bun.file(`${DIR}/${f}`).text()).split("\n").length;
  expect(lines).toBeLessThanOrEqual(500);
});
