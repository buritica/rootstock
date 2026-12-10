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

test("the script prints the current version's notes", () => {
  const run = Bun.spawnSync(["bun", `${import.meta.dir}/release-notes.ts`, version]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toBe(`${releaseNotes(changelog, version)}\n`);
});
