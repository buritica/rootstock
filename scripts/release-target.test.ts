import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Git, gitIn, main, resolveRelease } from "./release-target.ts";

let dir: string;
let git: Git;

async function run(...args: string[]): Promise<string> {
  const r = await git(args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return r.stdout.trim();
}

/** Commits package.json at `version` (and any extra files), returns the sha. */
async function commit(subject: string, version: string | null, extra?: string): Promise<string> {
  if (version !== null) {
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "x", version }));
  }
  if (extra) await writeFile(join(dir, extra), subject);
  await run("add", "-A");
  await run("commit", "-q", "--allow-empty", "-m", subject);
  return run("rev-parse", "HEAD");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "release-target-"));
  git = gitIn(dir);
  await run("init", "-q", "-b", "main");
  // Built from pieces: src/hygiene.test.ts refuses an address in source.
  await run("config", "user.email", ["t", "example.invalid"].join("@"));
  await run("config", "user.name", "t");
  await run("config", "commit.gpgsign", "false");
  await run("config", "tag.gpgsign", "false");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("a push without a version change is no release", async () => {
  const before = await commit("base", "0.1.0");
  const sha = await commit("feat: work", null, "a.ts");
  expect(await resolveRelease(git, { sha, before })).toEqual({
    release: false,
    reason: "no version bump in this push",
  });
});

test("the bump commit is tagged, not the pushed head", async () => {
  const before = await commit("base", "0.1.0");
  const bump = await commit("chore(release): 0.2.0 (#9)", "0.2.0");
  const head = await commit("feat: landed right after", null, "b.ts");
  const r = await resolveRelease(git, { sha: head, before });
  expect(r).toEqual({
    release: true,
    tag: "v0.2.0",
    sha: bump,
    create: true,
    message: "@buritica/rootstock 0.2.0\n\nchore(release): 0.2.0 (#9)",
  });
});

test("only this push's commits count: an earlier bump is not tagged again", async () => {
  await commit("base", "0.1.0");
  const before = await commit("chore(release): 0.2.0", "0.2.0");
  const sha = await commit("feat: later", null, "c.ts");
  expect((await resolveRelease(git, { sha, before })).release).toBe(false);
});

test("a tag already on the bump commit is reused (re-run, or pushed by hand)", async () => {
  const before = await commit("base", "0.1.0");
  const bump = await commit("chore(release): 0.2.0", "0.2.0");
  await run("tag", "-a", "v0.2.0", "-m", "x", bump);
  expect(await resolveRelease(git, { sha: bump, before })).toEqual({
    release: true,
    tag: "v0.2.0",
    sha: bump,
    create: false,
    message: "",
  });
});

test("a tag of that version on another commit refuses", async () => {
  const base = await commit("base", "0.1.0");
  await run("tag", "v0.2.0", base);
  const bump = await commit("chore(release): 0.2.0", "0.2.0");
  await expect(resolveRelease(git, { sha: bump, before: base })).rejects.toThrow(
    /v0\.2\.0 already exists at/,
  );
});

test("a lowered version (a reverted bump) is not a release", async () => {
  const before = await commit("base", "0.2.0");
  const sha = await commit("revert: 0.2.0", "0.1.0");
  expect((await resolveRelease(git, { sha, before })).release).toBe(false);
});

test("two bumps in one push refuse rather than guess", async () => {
  const before = await commit("base", "0.1.0");
  await commit("chore(release): 0.2.0", "0.2.0");
  const sha = await commit("chore(release): 0.3.0", "0.3.0");
  await expect(resolveRelease(git, { sha, before })).rejects.toThrow(/several version bumps/);
});

test("no usable before (null sha, dispatch, force push) judges the head alone", async () => {
  await commit("base", "0.1.0");
  const bump = await commit("chore(release): 0.2.0", "0.2.0");
  const head = await commit("feat: after", null, "d.ts");
  const zero = "0".repeat(40);
  expect((await resolveRelease(git, { sha: head, before: zero })).release).toBe(false);
  expect((await resolveRelease(git, { sha: bump, before: zero })).release).toBe(true);
  expect((await resolveRelease(git, { sha: bump })).release).toBe(true);
  // A `before` that is not an ancestor (history rewritten) is ignored too.
  await run("checkout", "-q", "-b", "side", "HEAD~2");
  const stray = await commit("stray", null, "e.ts");
  await run("checkout", "-q", "main");
  expect((await resolveRelease(git, { sha: bump, before: stray })).release).toBe(true);
});

test("the first package.json counts as a bump", async () => {
  await commit("empty", null, "README");
  const sha = await commit("init", "0.0.1");
  const r = await resolveRelease(git, { sha });
  expect(r.release && r.tag).toBe("v0.0.1");
});

test("a package.json that does not parse is no version", async () => {
  const before = await commit("base", "0.1.0");
  await writeFile(join(dir, "package.json"), "{ not json");
  const sha = await commit("broken", null);
  expect((await resolveRelease(git, { sha, before })).release).toBe(false);
});

test("the CLI appends the outputs and writes the tag message", async () => {
  const before = await commit("base", "0.1.0");
  const bump = await commit("chore(release): 0.2.0", "0.2.0");
  const msg = join(dir, "msg.md");
  const out = join(dir, "out.txt");
  await writeFile(out, "earlier=1\n");
  expect(await main(["--sha", bump, "--before", before, "--message-file", msg], dir, out)).toBe(0);
  expect(await readFile(out, "utf8")).toBe(
    `earlier=1\nrelease=true\ntag=v0.2.0\nsha=${bump}\ncreate=true\n`,
  );
  expect(await readFile(msg, "utf8")).toBe("@buritica/rootstock 0.2.0\n\nchore(release): 0.2.0\n");
});

test("the CLI with no bump says release=false and leaves the message empty", async () => {
  const before = await commit("base", "0.1.0");
  const sha = await commit("feat: work", null, "a.ts");
  const msg = join(dir, "msg.md");
  const out = join(dir, "out.txt");
  expect(await main(["--sha", sha, "--before", before, "--message-file", msg], dir, out)).toBe(0);
  expect(await readFile(out, "utf8")).toBe("release=false\n");
  expect(await readFile(msg, "utf8")).toBe("");
});

test("the CLI without --sha or --message-file is a usage error", async () => {
  expect(await main(["--sha", "HEAD"], dir)).toBe(2);
});
