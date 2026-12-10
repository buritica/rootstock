import { expect, test } from "bun:test";
import { changelogSections, cli, releaseNotes } from "./release-notes.ts";

const ROOT = `${import.meta.dir}/..`;
const SEMVER = /^\d+\.\d+\.\d+$/;

const compare = (a: string, b: string): number => {
  const [x, y] = [a.split(".").map(Number), b.split(".").map(Number)];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};

const changelog = await Bun.file(`${ROOT}/CHANGELOG.md`).text();
const { version } = (await Bun.file(`${ROOT}/package.json`).json()) as { version: string };

// A version-bump PR must carry its release notes: the tag message and the
// GitHub release are printed from this section.
test("package.json's version has release notes in CHANGELOG.md", () => {
  expect(releaseNotes(changelog, version)).not.toBeNull();
});

// ponytail: sections are not checked against git tags (CI checks out shallow, no tags); add a tag check if a released section ever goes missing
test("CHANGELOG.md headings are Unreleased first, then dated versions, newest first", () => {
  const sections = changelogSections(changelog);
  const released = sections.filter((s) => s.version !== "Unreleased");
  expect(sections.findIndex((s) => s.version === "Unreleased")).toBeLessThanOrEqual(0);
  for (const s of released) {
    expect(s.version).toMatch(SEMVER);
    expect(s.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(s.body.length).toBeGreaterThan(0);
  }
  for (let i = 1; i < released.length; i++) {
    const [newer, older] = [released[i - 1], released[i]];
    if (newer === undefined || older === undefined) continue;
    expect(compare(newer.version, older.version)).toBeGreaterThan(0);
  }
});

test("releaseNotes returns a section's body and null for a missing or empty one", () => {
  const text =
    "# Changelog\n\nintro\n\n## Unreleased\n\n## 1.1.0 (2026-01-02)\n\nNew.\n\n- a\n\n## 1.0.0 (2026-01-01)\n\nFirst.\n";
  expect(releaseNotes(text, "1.1.0")).toBe("New.\n\n- a");
  expect(releaseNotes(text, "1.0.0")).toBe("First.");
  expect(releaseNotes(text, "Unreleased")).toBeNull();
  expect(releaseNotes(text, "0.9.0")).toBeNull();
});

test("cli prints the notes and exits 0, or says why on stderr and exits 1", () => {
  const text = "## 1.0.0 (2026-01-01)\n\nFirst.\n";
  expect(cli(text, "1.0.0")).toEqual({ code: 0, stdout: "First.\n", stderr: "" });
  expect(cli(text, "2.0.0")).toEqual({
    code: 1,
    stdout: "",
    stderr: "CHANGELOG.md has no release notes for 2.0.0\n",
  });
});

test("a v-prefixed version is the same version", () => {
  expect(releaseNotes("## 1.0.0 (2026-01-01)\n\nFirst.\n", "v1.0.0")).toBe("First.");
});

test("a ## line inside a fenced code block does not start a section", () => {
  const text = "## 1.0.0 (2026-01-01)\n\nFirst.\n\n```md\n## not a heading\n```\n\nAfter.\n";
  expect(releaseNotes(text, "1.0.0")).toBe("First.\n\n```md\n## not a heading\n```\n\nAfter.");
  expect(changelogSections(text)).toHaveLength(1);
});

test("the script prints the current version's notes", () => {
  const run = Bun.spawnSync([
    process.execPath,
    `${import.meta.dir}/release-notes.ts`,
    `v${version}`,
  ]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toBe(`${releaseNotes(changelog, version)}\n`);
});
