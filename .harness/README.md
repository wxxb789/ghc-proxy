# ghc-proxy harness

One executable gate for local and CI verification. The runner resolves the
repo root from its own file, so every command works from any directory.

## Commands

```bash
bun run check                 # full local gate: every registered check
bun run check --group lint    # one CI job subset
bun run .harness/check.ts --list
bun run .harness/check.ts --json
```

`package.json` `check` is the only root alias. CI calls it with `--group` and
never restates individual check commands.

## Groups

| Group | Checks |
|-------|--------|
| `lint` | `eslint`, `engines-node`, `eol`, `lockfile`, `secrets`, `ci-parity` |
| `typecheck` | `typecheck` |
| `test` | `unit-tests`, `ui-tests`, `harness-tests` |
| `build` | `build`, `package-contents`, `packaged-smoke` |
| `node-current` | `build`, `package-contents`, `packaged-smoke` |
| `windows-bun-floor` | `msc-auth-tests`, `build`, `package-contents`, `packaged-smoke` |

Groups map 1:1 to non-Docker jobs in `.github/workflows/ci.yml`; the `docker`
job stays separate. `node-current` and `windows-bun-floor` run the same build
and packaged-smoke checks under their CI runtime matrix.

## Statuses and verdict

Four statuses: `PASS`, `FAIL`, `SKIP`, `BOUNDARY`. Every check is required
except `engines-node` and `secrets`, which may `SKIP` locally when non-LTS
Node or `gitleaks` is absent; under `CI=true` both fail closed (`FAIL`). Any
non-`PASS` status on a required check is rewritten to `FAIL`. Zero executed
checks (including all-`SKIP`/`BOUNDARY`) is `FAIL`. Exit codes: `0` pass,
`1` failure, `2` bad invocation. Partial passes print `GATE: PASS (partial: <ids>)`.

`--json` emits `{"schema_version": 1, "ok", "partial", "checks": [{"id", "status", "detail", "ms"}]}`.

## CI wiring

`.github/workflows/ci.yml` runs `bun run check --group <job>` once per
non-Docker job with pinned `bun-version: 1.4.5` (`windows-bun-floor` pins
`1.4.0`). `ci-parity` parses `ci.yml` and every `release*.yml` with
`Bun.YAML.parse` and fails on restated commands, missing groups, disabled
jobs/steps, or `continue-on-error`.

## Runtime and platform limits

Harness code runs on Bun's native TypeScript runtime using only Bun/Node
built-ins (no extra dependency or lockfile) and is typechecked by `tsc --noEmit`
via root `tsconfig.json`. `lib/process.ts` uses `Bun.which` + `Bun.spawn`,
refuses batch metacharacters for `.cmd`/`.bat` shims, captures stdio via temp
files (`Bun.file().slice()`), and kills timed-out trees with `taskkill /T /F`
on Windows. Tracked text must be LF (`git ls-files --eol`); `bun.lock` must be
registry-neutral with no `sha1-` entries; `package-contents` verifies `.harness`
is excluded from the npm tarball.

Linux CI is not Windows evidence; `windows-bun-floor` is.

## Not in the gate

`scripts/probes/`, `scripts/matrix/live-compat-matrix.ts`, and
`bun run matrix:live` need live Copilot credentials and spend quota. Docker
validation stays in the `docker` job. Waivers: none.
