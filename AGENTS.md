# rootstock

This file is canonical for every agent host. `CLAUDE.md` is a one-line
`@AGENTS.md` import.

Shared TypeScript capabilities that mycel, compass and dian-tax-rag adopt.
The plan, phases and frozen contracts live in the brain vault at
`projects/rootstock/` (RFC + execution plan). Read the execution plan
before starting a wave.

## This repo is PUBLIC

- Never commit consumer data: no corpus text, no DB rows, no real queries,
  no people's names or emails, no internal hostnames or IPs, no prompts
  copied verbatim from a consumer. Fixtures are synthetic and written
  for the test at hand.
- Never commit secrets, tokens, or `.env` files.

## Code rules

- Bun-native TypeScript, no build step, exported through `package.json`
  `exports` subpaths. `import type` for type-only imports
  (`verbatimModuleSyntax`).
- Every dependency is injected: SQL client (the tagged-template subset that
  postgres.js and `Bun.SQL` share), `fetch`, clock, logger, randomness.
  No `process.env`, no `console` (biome enforces `noConsole`).
- Code here is rootstock's, never a consumer's identity. Generic mechanisms
  that started in compass ship as primitives that take every policy value as
  a parameter; compass keeps its own values, wording and vocabulary.
  `src/hygiene.test.ts` fails on consumer internals and on compass's name.
- Behavior that differs between mycel and dian is a named **profile**, never
  a flag soup. Phase 1 profiles reproduce each consumer's current behavior
  byte-for-byte. The neutrality proof is the consumer repo's own goldens,
  so a profile is not done until a consumer PR shows its goldens unchanged.
- A kind of source (a transcript, a PDF) is an ordinary document, never a
  type of its own: what differs goes through generic, opt-in pieces (chunk
  segments and anchors, per-chunk language). Model clients speak the
  OpenAI-compatible format by default and pick no model; the bench pins one.
- `source/push` runs in processes that upgrade apart from the app they push
  to. Its wire may gain optional fields and never changes otherwise, and it
  takes only types from the rest of the package.
- Peer dependencies for anything a consumer also loads (better-auth, ai,
  zod, MCP SDK) so there is exactly one copy at runtime.

## Releases

Merge a PR that bumps `version` in `package.json`; that merge is the release.
Do not push tags by hand. `release.yml` (job `tag`) finds the commit on main
that raised the version (`scripts/release-target.ts`; never the pushed head,
so a PR landing right after the bump does not move the release), runs lint,
typecheck and test there, creates the annotated tag `vX.Y.Z` on that commit
and dispatches itself on the tag, then watches that run, so a failed publish
turns the merge's own run red. The `publish` job then publishes to npm as
`@buritica/rootstock` through npm trusted publishing (no tokens), refusing a
tag that does not match `package.json` or is not on main; `github-release`
then creates the GitHub release with the tag message as its notes. The tag
message is the version's CHANGELOG section when the bump commit has
`scripts/release-notes.ts` (no section for the version fails the run before
any tag exists; the bump commit can't be fixed, so tag it by hand with a
message), else `@buritica/rootstock X.Y.Z` and the bump commit's subject. One
bump per push: a push carrying two bumps fails the run and both are tagged by
hand. A failed run is re-run from the Actions tab (or `gh workflow run
release.yml --ref main` for the head commit): a tag already on the bump commit
is reused and npm skips a published version. A hand-pushed `vX.Y.Z` tag still
publishes, as before.

Tags are immutable (repo ruleset), so a bad release is fixed by a new version,
never a moved tag. Consumers exact-pin the npm version and install with
`--frozen-lockfile`. While on 0.x, a breaking change bumps the minor version
and says so in the release notes. From 1.0 a breaking change bumps the major
version, except in the subpaths and exports the README's **Stability** note
marks experimental (no app runs them yet); moving a piece out of that list
needs an app that adopts it.

### Docs discipline

A PR is not done until its docs are. Reviewers and gates treat a missing doc
change like a failing test.

`CHANGELOG.md` is the one home for release notes. `bun scripts/release-notes.ts
X.Y.Z` prints a version's section; the tag message and the GitHub release body
are made from that output.

- A PR that changes what a consumer sees (a new export or subpath, a
  behaviour change, a migration, a new peer) adds a line under
  `## Unreleased`.
- The version-bump PR renames `## Unreleased` to `## X.Y.Z (YYYY-MM-DD)` and
  makes it a real note: one summary line, **Who should upgrade**, and
  `Breaking` and migration notes, each said explicitly even when the answer
  is none. `scripts/release-notes.test.ts` fails CI when `package.json`'s
  version has no section, and when a section from 0.22.0 on lacks the
  **Who should upgrade** line or a word on what breaks.
- The tag's message is that section (the release workflow tags the bump commit
  with it), and the GitHub release takes the same text. A bump tagged by hand
  uses `bun scripts/release-notes.ts X.Y.Z > notes.txt && git tag -a vX.Y.Z
  --cleanup=verbatim -F notes.txt <bump sha>`: git's default cleanup deletes
  the `###` headings. Tags up to v0.22.0 predate this rule and carry shorter
  messages.
- Any PR that changes a public surface (an export, a subpath, an event or
  error code, a config key, a migration, a peer range) updates the README
  (its Capabilities row, `next` until released), this file when a rule
  changes, and the affected docs (`docs/target.md` for the target layers) in
  the same PR.
- When code moves here from an app, that app's adoption PR updates its
  "Shared code from rootstock" table.

## Agents

Build agents run review/simplify passes inline, never spawn agents, never
wait on other agents, never merge, never push to main. If blocked, return the
blocker.

<!-- sdlc:begin -->
<!-- rendered by sdlc 4.37.0 from templates/agents-sdlc.md; `agents_md.py --check` reports drift -->
## SDLC

Managed by `/sdlc:init` between the `sdlc:begin`/`sdlc:end` markers — re-running init updates this block and nothing else. Repo rules go outside the markers, in this file. `CLAUDE.md` includes this file via `@AGENTS.md`; hosts that read `AGENTS.md` directly (Codex, Gemini, Cursor, Copilot) get the same contract.

### Lifecycle
- `/sdlc:plan` before any code. It opens a worktree off `origin/main` — never work on `main` — on a `<prefix>/short-name` branch (`feature/`, `fix/`, `chore/`, `docs/`) and writes `.sharpen/sdlc/<branch>/plan.md`. When product decisions are open it writes `spec.md` there first and stops for answers; a bug fix skips the spec.
- `/sdlc:gate` before every PR. Gates run in order; fix failures before advancing; a code change after the chain completes resets it.
- `/sdlc:ship` pushes, opens the PR, and squash-merges once CI is green.

### Gates
- Tiers: **tiny** (≤3 lines, no behavior change), **small-medium** (any code change — the default), **significant** (new behavior, new integration, >3 files or >200 lines). A docs-only diff (no executable files) uses the `tiny` cycle; its tests/lint/typecheck gates are vacuously satisfied, and it needs one `/grumpy:review docs` pass (it checks the docs' claims against the code) — say that you classified it docs-only.
- The `sdlc` hook arms a small-medium cycle on the first commit to a branch and blocks opening a PR (`gh pr create`, `gh api`, `glab`, `hub`, MCP PR tools) until every gate is recorded; `/sdlc:gate` also installs a git pre-push hook that warns when a pushed branch isn't ready. For docs-only or trivial changes run `/sdlc:gate --init tiny` **before** the first commit.
- Gates 2–6 are `/grumpy:simplify`, then `/grumpy:review` → `/grumpy:fix` → `/grumpy:imagine` → `/grumpy:fix`. Run the skills; reviewing the diff in your head records nothing.
- Never record a gate you did not run. Gates 2–6 can only be stamped by their skills.
- Each pass leaves a receipt; `record-gate.py --verify <pass>` records the gate from it (on Claude Code, pi and OpenCode a turn-end hook also sweeps receipts; on Codex run it yourself). Commit before the pass. The chain is done when every gate shows recorded (re-run tests after gate 6, whose fix clears it): don't re-run review to check gate 4/6's own fixes. A commit after the last review gate makes the chain stale and blocks the PR; `record-gate.py --carry` carries the gates over a clean rebase, release bookkeeping, whitespace, safe docs (not README or changelog edits, which make claims about the code), or a small comment fix or mechanical conflict resolution with `--reason`, and anything else needs a reset.

### Commands
- test: `bun test`
- lint: `bun run lint`
- format: `bun run format`
- typecheck: `bun run typecheck`
- CI runs these commands, and may run more; `ci-pass` is the single required check on `main`. CI checks the code; it never reads gate state.

### Docs
- rules: AGENTS.md "Docs discipline"
- Those headings are this repo's docs rules; `/grumpy:review`'s docs aspect gives a WARN when a PR breaks one.
- changelog: `CHANGELOG.md`
- A version bump needs a non-empty `## <version>` section there, and a change to `exports`/`bin` (or `[project.scripts]`) needs a line in it, normally under `## Unreleased`. `docs_check.py` checks both at gate 1 (`record-gate.py --record tests` refuses on a failure); `docs_check.py --reason` waives the second for one HEAD.

### Pull requests
- Title: conventional-commit prefix (`feat`, `fix`, `chore`, `docs`, `refactor`) with a scope, under 70 characters.
- Body: `## Summary` and `## Verification`; `Closes #N` when an issue exists. (Consumer repos that run a post-merge confirmation window own that in their own `.claude/skills/sdlc/SKILL.md` overlay — generic sdlc does not mandate one.)
- Squash merge only. Never force-push `main`. Never bypass hooks (`--no-verify` and friends are forbidden; fix the failure or ask).

### Artifacts (gitignored)
- `.sharpen/sdlc/<branch>/` — plan and spec. `.sharpen/grumpy/<branch>/` — review, imagine, simplify reports and pass receipts. `.claude/worktrees/` — `/sdlc:plan` worktrees. Older checkouts may still hold plans and reports under `.claude/sdlc/` and `.claude/grumpy/`; sharpen reads them there but no longer writes there.
- `.sharpen/data/` — gate state, shared across worktrees. `.sharpen/simplify.json` (the simplify policy) and `.sharpen/models.yaml` (grumpy model overrides) are the committed files under `.sharpen/`, when present, so never ignore `.sharpen/` as a whole.
- Each of these folders ignores itself when sharpen creates it (a `.gitignore` holding `*` inside it); `/sdlc:init` also lists them in the repo's `.gitignore`.
<!-- sdlc:end -->
