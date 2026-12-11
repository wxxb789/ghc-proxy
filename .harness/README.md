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
| `lint` | `eslint`, `engines-node`, `eol`, `ci-parity` |
| `typecheck` | `typecheck` |
| `test` | `unit-tests`, `ui-tests`, `harness-tests` |
| `build` | `build`, `package-contents`, `packaged-smoke` |
| `node-current` | `build`, `package-contents`, `packaged-smoke` |
| `windows-bun-floor` | `build`, `package-contents`, `packaged-smoke` |

Groups map 1:1 to the non-Docker jobs in `.github/workflows/ci.yml`; the
`docker` job stays separate. `node-current` and `windows-bun-floor` run the
same checks under their CI runtime matrix.

## Statuses and verdict

Four statuses: `PASS`, `FAIL`, `SKIP`, `BOUNDARY`. Every check is required
except `engines-node`, which is optional locally because a non-LTS Node cannot
judge the latest-LTS baseline; under `CI=true` that condition is `FAIL` (fail
closed). A non-`PASS` status on a required check is rewritten to `FAIL` before
reporting and counting. Zero executed checks is a failure. Exit codes: `0`
pass, `1` check failure, `2` bad invocation. A partial gate prints
`GATE: PASS (partial: <ids>)`, never a bare pass.

`--json` emits one object with `schema_version: 1`, `ok`, `partial`, and
`checks` (`id`, `status`, `detail`, `ms`). Human output is suppressed.

## CI wiring

`.github/workflows/ci.yml` calls `bun run check --group <job>` once per
non-Docker job. The `ci-parity` check parses `ci.yml` and every `release*.yml`
with `Bun.YAML.parse` and fails if a job restates a check command, skips a
declared group, disables a job/step, or sets `continue-on-error`; every release
workflow must invoke the same alias, with an optional declared group.

## Runtime and platform limits

Harness code runs on Bun's native TypeScript runtime and uses only Bun/Node
built-ins; it adds no dependency or lockfile. `lib/process.ts` resolves
executables through case-insensitive `Path`/`PATHEXT` (never a bare
extensionless shim before `PATHEXT` on Windows), refuses shell metacharacters
for `.cmd`/`.bat` shims, redirects child output to temp files, and kills a
timed-out process tree with `taskkill /PID <pid> /T /F` on Windows. Tracked
text must be LF (`git ls-files --eol`).

`package-contents` runs `npm pack --dry-run` and fails if the tarball lists a
`.harness` entry; `package.json` `files` stays an allowlist for `dist/`.

Linux CI is not Windows evidence for runtime-specific changes; the
`windows-bun-floor` job is.

## Not in the gate

`scripts/probes/`, `scripts/matrix/live-compat-matrix.ts`, and
`bun run matrix:live` need live Copilot credentials and spend upstream quota;
no check invokes them. Docker image validation stays in the separate `docker`
CI job.

Waivers: none. Optional checks are declared in runner metadata.
