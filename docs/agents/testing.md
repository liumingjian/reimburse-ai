# Testing: inner loop and full gate

Two commands, for two moments. Both run directly on this Mac mini, from the repo or worktree root.

## Inner loop: `pnpm test:changed <file>...`

Run after every edit. It runs only the tests related to the files you pass
(`tools/test-changed.mjs`):

- vitest `related` in each workspace package that owns a changed file or depends on one. A change to a package's own
  config (`package.json`, `tsconfig*.json`, `vite(st).config.*`) runs that package's whole suite.
- Playwright only when you changed something under `web/e2e` (a spec, `web/e2e/server/fixture.ts`): the specs whose
  imports reach the changed files, after building only what those specs need. Any other change prints the specs it
  reaches and leaves them to the full gate; `--e2e` runs them when a journey is what you are actually fixing.
- A changed repository-root file (`pnpm-lock.yaml`, `pnpm-workspace.yaml`, root `package.json`/`tsconfig*.json`,
  `.oxlintrc.json`, `.npmrc`, …) runs every package's whole suite. Root docs (`*.md`) and files outside every package
  (`docs/`, `qa/`, `tools/`) select nothing: they are listed as "not covered", and a run that selected nothing ends in
  `NOTHING RUN`, not `PASS`.

Pass the files changed since your last green run, usually the uncommitted ones (`--base origin/main` checks the whole
branch diff plus untracked files, which is more than you need on each inner-loop edit). In a fresh worktree or after a
lockfile change, install dependencies first:

```bash
pnpm install --frozen-lockfile --prefer-offline --reporter=silent
pnpm test:changed server/src/a.ts web/src/b.tsx
# or check every file changed on the branch:
pnpm test:changed --base origin/main
```

Flags: `--base <ref>`, `--e2e`, `--no-e2e`, `--no-build` (reuse the
existing `server/dist`, `web/dist`, `web/dist-mock`), `--dry-run` (print what would run).

Its reach is the module graph: a spec that drives the built app without importing the changed file is not selected, and
neither is a test that reads a data file (a PDF fixture) without importing it. When you are fixing a journey, name its
spec: `pnpm test:e2e e2e/server/erp.spec.ts` (building takes most of that run).

## Merge gate: before merge

Once, when the change is done, run the gate `docs/agents/merge-conditions.md` picks for it. Run long suites in the
background and collect the result later; the whole e2e suite (full gate only) takes over 20 minutes.

```bash
pnpm install --frozen-lockfile --prefer-offline --reporter=silent && pnpm typecheck && pnpm test
pnpm test:e2e   # full gate only
```

The Mac is shared with the maintainer's desktop apps, and the web, server and e2e suites have timing-sensitive
tests: on a busy Mac they fail by the dozen while the code is fine. The Mac mini has 12 cores and 64 GB, so a load
average of 5 to 15 is normal: judge "busy" by CPU use (`top -l 2 -o cpu -n 10`), never by load
average. Before calling a red file noise, rerun that file alone, on the branch and on an `origin/main` snapshot; the
same failure on both is a flaky test, not load. The web suite already waits up to 5 s per `findBy*`/`waitFor` (`web/src/test/setup.ts`), and the
web suite and Playwright cap their own parallelism (`maxWorkers` in `web/vite.config.ts`, `workers` in
`web/playwright.config.ts`, one at a time for the server specs) so they don't load the Mac by themselves.

`pnpm test` is lint plus every package's unit suite, packages in parallel. Server tests that run the real OCR are the
`server-ocr` vitest project (`server/vitest.config.ts`), one file at a time, so they cannot starve the web suite's
timing tests; a new server test that parses an image for real goes on its `OCR_TESTS` list. GitHub CI
(`.github/workflows/ci.yml`) runs neither `@baox/operator` nor `server-ocr`, so local `pnpm test` on the Mac mini is
their only run.

## Local Mac mini caveats

- `.npmrc` sets `use-node-version=24.21.0`, so pnpm uses Node 24 automatically.
- If a test hits macOS's 104-byte Unix domain socket limit (e.g. `maintenance-gate.sock` under a long default
  `TMPDIR`), pass a short `TMPDIR` such as `TMPDIR=/tmp`.
- `deploy/operator`'s `src/source.test.ts` archives the committed repository via git, so run it inside a real local
  checkout or linked git worktree.
- The 本地执行器 installed on the Mac holds port 47319 while it runs, which breaks `local-executor` tests that bind it;
  check with `lsof -nP -iTCP:47319 -sTCP:LISTEN` before blaming the change.
- Non-interactive shells without macOS TCC access to `~/Documents` can stall when reading there; keep the ERP live
  sample (`BAOX_ERP_LIVE_SAMPLE`) outside TCC-protected folders if a runner hangs on `~/Documents`.
