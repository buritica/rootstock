import { expect, test } from "bun:test";
import { changelogSections, cli, releaseNotes } from "./release-notes.ts";

const ROOT = `${import.meta.dir}/..`;
// The versions scripts/release-target.ts accepts, prereleases included.
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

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
  const unreleased = sections.flatMap((s, i) => (s.version === "Unreleased" ? [i] : []));
  expect(unreleased.length <= 1 && (unreleased[0] ?? 0) === 0).toBe(true);
  for (const s of released) {
    expect(s.version).toMatch(SEMVER);
    expect(s.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(s.body.length).toBeGreaterThan(0);
  }
  released.slice(1).forEach((older, i) => {
    expect(Bun.semver.order(released[i]?.version ?? "", older.version)).toBe(1);
  });
});

// AGENTS.md "Docs discipline": from 0.22.0 on, every release says who should
// upgrade and says what breaks, even when nothing does.
test("releases from 0.22.0 on say who should upgrade and what breaks", () => {
  const missing = changelogSections(changelog)
    .filter((s) => s.version !== "Unreleased" && Bun.semver.order(s.version, "0.22.0") >= 0)
    .filter((s) => !/\*\*Who should upgrade/i.test(s.body) || !/breaking/i.test(s.body))
    .map((s) => s.version);
  expect(missing).toEqual([]);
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

test("indented, tilde and CRLF fences are still fences", () => {
  const text = "## 1.0.0 (2026-01-01)\r\n\r\n- a\r\n  ~~~\r\n  ## not a heading\r\n  ~~~\r\n";
  expect(changelogSections(text)).toHaveLength(1);
  expect(releaseNotes(text, "1.0.0")).toBe("- a\n  ~~~\n  ## not a heading\n  ~~~");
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
