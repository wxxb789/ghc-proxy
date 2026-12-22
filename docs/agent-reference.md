# Agent Reference

On-demand operational reference for coding agents working in `ghc-proxy`:
adding routes, CI job topology, and release automation.

## Adding a New Route

1. Copy the nearest endpoint shape under `src/slices/`. Keep its route,
   handler, schema, and private translation in the slice. Direct upstream
   handlers can use `runDirectUpstream` without a strategy registry.
2. For pipeline-driven endpoints, supply the slice's typed parser and either
   one strategy or a `StrategyRegistry` for genuinely model-dependent dispatch.
   Downstream calls use `RouteTarget` operations rather than provider names.
3. Register the route plugin in `src/server.ts` at the contractually correct
   surface:
   - Chat Completions, Models, Embeddings, and Responses create/input-token/resource
     routes are exposed both at the root and under `/v1`.
   - Messages and Messages `count_tokens` are `/v1`-only.
   - `/token`, `/usage`, health, and Dashboard assets/APIs are root-only
     (Dashboard access is enforced by its route guard).
4. Add route and contract tests; keep `bun test tests/contract-smoke.test.ts`
   passing.
5. If the route translates between protocols, add an entry to
   [Anthropic Translation Matrix](anthropic-translation-matrix.md) so coverage
   stays auditable.

## CI Topology

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs `lint`,
`typecheck`, `test`, `build`, Node Current compatibility, Windows/Bun-floor
compatibility, and a Docker image smoke as independent jobs with no cross-job
execution order. It triggers on `main` pushes, pull requests (including
`ready_for_review`), and manual dispatch; pull-request runs cancel superseded
runs, every job carries an explicit `timeout-minutes`, the token stays
read-only, and Bun jobs restore `~/.bun/install/cache` keyed on `bun.lock`.

Every non-Docker job calls `bun run check --group <job>`; the harness maps
groups 1:1 and its `ci-parity` check parses `ci.yml` plus every `release*.yml`
with `Bun.YAML.parse`, rejecting restated commands, disabled jobs/steps, and
`continue-on-error`; release workflows must invoke the same alias. See
[.harness/README.md](../.harness/README.md).

- `test` runs `bun run test:coverage` (the main suite, then
  `tests/token-file-removal.test.ts` and `tests/token-refresh-retry.test.ts`
  in a separate Bun process because their `mock.module()` stubs leak, then
  `scripts/check-coverage.ts`), the Dashboard UI tests, and harness self-tests.
  The job uploads `coverage/lcov.info` and enforces 85% lines / 90% functions
  across `src/`.
- The runtime jobs (`build`, `node-current`, `windows-bun-floor`) build and run
  `bun run smoke:packaged`.
- The `docker` job builds the image and exercises its non-root CLI entrypoint.

## Release Automation

- **Single entry point:** run the **Release** workflow
  ([`.github/workflows/release.yml`](../.github/workflows/release.yml)) on
  `main` with `level` = `patch`, `minor`, or `major` (Actions UI, or
  `gh workflow run release.yml -f level=minor`). Do not bump `package.json` or
  push `v*` tags by hand; there are no local release scripts.
- **Release jobs:** a read-only `gate` job requires a green `ci.yml` push run
  for the commit, checks the Node LTS baseline, bumps with `bumpp` (no commit),
  and runs the full release gate on the bumped tree. A separate `tag` job — the
  only one holding a write token and installing no dependencies — applies the
  same version, commits `chore: release vX.Y.Z`, creates the annotated tag, and
  pushes `main` + tag with `git push --atomic`. A failed gate or a `main` that
  moved during the run leaves origin untouched. The bot's release commit gets
  no CI run, so the next release needs a newer human commit on `main`.
- **npm publishing:** the `tag` job dispatches `release-npm.yml` on the new tag
  (tags pushed with `GITHUB_TOKEN` do not fire push triggers).
  `release-npm.yml` refuses non-tag refs; re-run a failed job from its run page
  or with `gh workflow run release-npm.yml --ref vX.Y.Z`. A re-run reuses the
  tag commit, so a deterministic failure needs a fix on `main` and the next
  release, leaving the failed tag unpublished.
- **Windows AOT GitHub Release binary:** after `publish` creates the GitHub
  Release and publishes to npm, `release-npm.yml`'s `windows-aot` job runs on
  `windows-latest`, runs `bun run check --group windows-bun-floor` (which builds
  and smoke-tests `dist/aot/ghc-proxy-windows-x64.exe` via `build:aot` and
  `smoke:aot`), and uploads `ghc-proxy-windows-x64.exe` plus
  `ghc-proxy-windows-x64.exe.sha256` to that GitHub Release (`gh release upload --clobber`).
  The one-line PowerShell installer (`scripts/install.ps1`) downloads and
  SHA-256-verifies those release assets.
- **Docker images:** the same `release.yml` run builds and pushes the image in
  its `docker` job, which checks out `vX.Y.Z` and reuses `gate`'s validation
  instead of re-running the harness. There is no standalone tag dispatch for
  Docker; recover a failed build with **Re-run failed jobs** on that release
  run. `docker/metadata-action` runs with `context: git`, so
  `org.opencontainers.image.revision` is the checked-out tag commit and semver
  image tags point at the release; with local `context: .`, Buildx reads
  `vcs.revision` from the checked-out `vX.Y.Z` working tree (unverified local
  VCS metadata), while the provenance builder-id and workflow run context
  remain the `release.yml` run on `main`. Re-running the `docker` job
  republishes the image for that release, and doing so for a tag older than the
  newest release moves `latest`/`vX`/`vX.Y` back.
- **Version contract:** `release-npm.yml` validates `vX.Y.Z` against
  `package.json` `version` before publish; the `docker` job relies on the tag
  its `tag` dependency pushed in the same run.
- **Auth model:** npm Trusted Publishing (GitHub OIDC) bound to
  `release-npm.yml`. No long-lived npm tokens.
- **Immutability:** npm rejects republishing an existing version; the release
  job refuses a version whose tag already exists.
