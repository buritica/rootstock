/**
 * Prints one version's release notes: the body of its `## X.Y.Z (date)`
 * section in CHANGELOG.md, to use as the annotated tag's message and the
 * GitHub release body (AGENTS.md, "Docs discipline", has the commands).
 *
 *   bun scripts/release-notes.ts [version]   # default: package.json's version
 *
 * The version may carry a leading `v` (a tag name).
 *
 * Exits 1, printing nothing to stdout, when the version has no section or its
 * section is empty.
 */

const HEADING = /^## (\S+)(?: \((\d{4}-\d{2}-\d{2})\))?\s*$/;

export type ChangelogSection = {
  readonly version: string;
  readonly date: string | null;
  readonly body: string;
};

/** Every `## ` section of a changelog, in file order. */
export function changelogSections(changelog: string): ChangelogSection[] {
  const sections: ChangelogSection[] = [];
  let current: { version: string; date: string | null; lines: string[] } | null = null;
  const close = () => {
    if (current === null) return;
    sections.push({
      version: current.version,
      date: current.date,
      body: current.lines.join("\n").trim(),
    });
  };
  let fenced = false;
  for (const line of changelog.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && line.startsWith("## ")) {
      close();
      const match = HEADING.exec(line);
      current = {
        version: match?.[1] ?? line.slice(3).trim(),
        date: match?.[2] ?? null,
        lines: [],
      };
    } else if (current !== null) {
      current.lines.push(line);
    }
  }
  close();
  return sections;
}

/**
 * The body of `version`'s section (a leading `v` is ignored), or null when
 * there is none or it is empty.
 */
export function releaseNotes(changelog: string, version: string): string | null {
  const wanted = version.replace(/^v(?=\d)/, "");
  const section = changelogSections(changelog).find((s) => s.version === wanted);
  return section && section.body.length > 0 ? section.body : null;
}

export type CliResult = { readonly code: 0 | 1; readonly stdout: string; readonly stderr: string };

/** The CLI's result for one version; the caller resolves the default version. */
export function cli(changelog: string, version: string): CliResult {
  const notes = releaseNotes(changelog, version);
  return notes === null
    ? { code: 1, stdout: "", stderr: `CHANGELOG.md has no release notes for ${version}\n` }
    : { code: 0, stdout: `${notes}\n`, stderr: "" };
}

if (import.meta.main) {
  const root = `${import.meta.dir}/..`;
  const version =
    Bun.argv[2] || ((await Bun.file(`${root}/package.json`).json()) as { version: string }).version;
  const result = cli(await Bun.file(`${root}/CHANGELOG.md`).text(), version);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.code);
}
