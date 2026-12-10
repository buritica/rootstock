/**
 * Decides what the Release workflow tags when commits land on main
 * (.github/workflows/release.yml, job `tag`).
 *
 * A release is a commit on main's first-parent line that raises the
 * `package.json` version. The tag goes on that commit, never on the pushed
 * head, so a bump merged together with (or just before) other work still tags
 * the tree that was reviewed as the release. Only the commits this push added
 * are looked at (`before..sha`), so each merge's run judges its own commits
 * and a bump is tagged once.
 *
 * Idempotent: a tag that already points at the bump commit (a re-run, or a
 * hand-pushed tag) is reused, not recreated; a tag of that name on any other
 * commit is an error, because tags are immutable and the version is taken.
 *
 * CLI: `bun scripts/release-target.ts --sha <sha> [--before <sha>]
 * --message-file <path>` appends `release`, `tag`, `sha` and `create` to
 * `$GITHUB_OUTPUT` (or prints them) and writes the default tag message to the
 * file.
 */
import { parseArgs } from "node:util";

/** Runs git with these arguments; never throws on a non-zero exit. */
export type Git = (args: string[]) => Promise<{ code: number; stdout: string }>;

export type ReleaseTarget =
  | { release: false; reason: string }
  | { release: true; tag: string; sha: string; create: boolean; message: string };

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const NULL_SHA = /^0+$/;

/** A git runner rooted at `cwd`. */
export function gitIn(cwd: string): Git {
  return async (args) => {
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const stdout = await new Response(proc.stdout).text();
    return { code: await proc.exited, stdout };
  };
}

async function out(git: Git, args: string[]): Promise<string> {
  const r = await git(args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} exited ${r.code}`);
  return r.stdout.trim();
}

/** The `package.json` version at `rev`, or null when the file or field is missing. */
async function versionAt(git: Git, rev: string): Promise<string | null> {
  const r = await git(["show", `${rev}:package.json`]);
  if (r.code !== 0) return null;
  try {
    const pkg: { version?: string } = JSON.parse(r.stdout);
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/** The commits this push added on main's first-parent line, oldest first. */
async function pushedCommits(git: Git, sha: string, before?: string): Promise<string[]> {
  const usable =
    before !== undefined &&
    before !== "" &&
    !NULL_SHA.test(before) &&
    (await git(["merge-base", "--is-ancestor", before, sha])).code === 0;
  // A new branch, a force push or a manual dispatch has no usable `before`:
  // judge the head commit alone.
  if (!usable) return [sha];
  const list = await out(git, ["rev-list", "--first-parent", "--reverse", `${before}..${sha}`]);
  return list === "" ? [] : list.split("\n");
}

/** Finds the version bump among the pushed commits and whether its tag must be created. */
export async function resolveRelease(
  git: Git,
  opts: { sha: string; before?: string },
): Promise<ReleaseTarget> {
  const sha = await out(git, ["rev-parse", "--verify", `${opts.sha}^{commit}`]);
  const bumps: { sha: string; version: string }[] = [];
  for (const c of await pushedCommits(git, sha, opts.before)) {
    const v = await versionAt(git, c);
    if (v === null || !VERSION.test(v)) continue;
    const parent = await versionAt(git, `${c}^`);
    // Only a raise is a release: a revert of a bump lowers the version back
    // to one that is already tagged elsewhere.
    if (parent === null || !VERSION.test(parent) || Bun.semver.order(v, parent) === 1) {
      bumps.push({ sha: c, version: v });
    }
  }
  if (bumps.length === 0) return { release: false, reason: "no version bump in this push" };
  if (bumps.length > 1) {
    const list = bumps.map((b) => `${b.version} at ${b.sha}`).join(", ");
    throw new Error(`several version bumps in one push (${list}); tag each by hand`);
  }
  const bump = bumps[0] as { sha: string; version: string };
  const tag = `v${bump.version}`;

  const existing = await git(["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`]);
  if (existing.code === 0) {
    const at = existing.stdout.trim();
    if (at !== bump.sha) {
      throw new Error(`${tag} already exists at ${at}, not at the bump commit ${bump.sha}`);
    }
    return { release: true, tag, sha: bump.sha, create: false, message: "" };
  }

  // The default tag message; the workflow replaces it with the version's
  // CHANGELOG section when the bump commit can print one.
  const subject = await out(git, ["log", "-1", "--format=%s", bump.sha]);
  const message = `@buritica/rootstock ${bump.version}\n\n${subject}`;
  return { release: true, tag, sha: bump.sha, create: true, message };
}

/**
 * The CLI: `args` without the runtime and script path; git runs in `cwd`;
 * the outputs are appended to `githubOutput` when given.
 */
export async function main(args: string[], cwd: string, githubOutput?: string): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      sha: { type: "string" },
      before: { type: "string" },
      "message-file": { type: "string" },
    },
  });
  if (!values.sha || !values["message-file"]) {
    process.stderr.write(
      "usage: release-target.ts --sha <sha> [--before <sha>] --message-file <path>\n",
    );
    return 2;
  }
  const target = await resolveRelease(gitIn(cwd), {
    sha: values.sha,
    before: values.before,
  });
  const lines = target.release
    ? [`release=true`, `tag=${target.tag}`, `sha=${target.sha}`, `create=${target.create}`]
    : [`release=false`];
  await Bun.write(values["message-file"], target.release ? `${target.message}\n` : "");
  const text = `${lines.join("\n")}\n`;
  if (githubOutput) {
    const prior = await Bun.file(githubOutput)
      .text()
      .catch(() => "");
    await Bun.write(githubOutput, prior + text);
  }
  process.stdout.write(target.release ? text : `${target.reason}\n${text}`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2), process.cwd(), process.env.GITHUB_OUTPUT));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
