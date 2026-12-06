# AGENTS.md

Instructions for coding agents working in `ghc-proxy`.

## Project Overview

`ghc-proxy` translates GitHub Copilot's undocumented upstream API (not
affiliated with GitHub; may break at any time) into OpenAI- and
Anthropic-compatible endpoints for Claude Code, Cursor, and other clients.

- **Runtime:** Bun >= 1.4 or Node.js >= 26 (CI tracks latest Node LTS + Current)
- **Stack:** TypeScript (ESNext, strict), Elysia, citty, Zod; Dashboard UI in
  `ui/` is Svelte 5 (runes) + Vite, build-time only (embedded into `dist/`)
- **Package:** `ghc-proxy` on npm (`dist/main.mjs` + dynamic `.mjs` chunks)

## Read-First Routing

Start with [docs/README.md](docs/README.md) for the full documentation index.
Reach directly for these topic docs when your task touches their area:

- **Architecture & design:** [docs/design/README.md](docs/design/README.md)
  (update the relevant design doc in the same change for architectural edits)
- **Domain vocabulary:** [CONCEPTS.md](CONCEPTS.md) (proxy boundary,
  execution strategies, routing terms)
- **Past bugs & conventions:** `docs/solutions/` (YAML frontmatter: `module`,
  `tags`, `problem_type`)
- **Runtime / packaging changes:**
  [docs/design/architecture-overview.md#runtime-isolation](docs/design/architecture-overview.md#runtime-isolation)
  and [docs/solutions/testing/green-suite-is-evidence-about-one-runtime.md](docs/solutions/testing/green-suite-is-evidence-about-one-runtime.md)
- **Protocol & routing:**
  [docs/messages-routing-and-translation.md](docs/messages-routing-and-translation.md)
  and [docs/anthropic-translation-matrix.md](docs/anthropic-translation-matrix.md)
- **Tests & fixtures:** [tests/AGENTS.md](tests/AGENTS.md)
- **Adding routes, CI topology, releases:**
  [docs/agent-reference.md](docs/agent-reference.md)
- **Agent skills:** [docs/agents/domain.md](docs/agents/domain.md),
  [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md),
  [docs/agents/triage-labels.md](docs/agents/triage-labels.md)

## Commands

See `package.json` for all scripts. Key workflows:

```bash
bun install                            # Frozen lockfile in CI
bun run dev                            # Hot-reload server (bun run dev:ui for Vite UI)
bun run build                          # build:ui -> tsdown -> build:msc-auth (Windows)
bun run lint                           # ESLint with cache (--fix auto-fixes); lint:all in CI
bun run typecheck                      # tsc --noEmit + svelte-check (--fail-on-warnings)
bun test                               # Bun test suite (single file: bun test tests/<name>.test.ts)
bun test tests/contract-smoke.test.ts  # Public schema compatibility publish gate
bun run test:ui                        # Dashboard UI Vitest + jsdom suite
bun run smoke:packaged                 # Packaged CLI selfcheck under both bun and node
```

**Local full gate** (also in `/verify`):

```bash
bun run lint:all && bun run typecheck \
  && bun test --path-ignore-patterns='**/token-file-removal.test.ts' --path-ignore-patterns='**/token-refresh-retry.test.ts' \
  && bun test tests/token-file-removal.test.ts tests/token-refresh-retry.test.ts \
  && bun run test:ui && bun run build && bun run smoke:packaged
```

## Non-Negotiable Invariants

### Compatibility Contract

- OpenAI-facing routes stay OpenAI-compatible; Anthropic-facing routes stay
  Anthropic-compatible at the proxy boundary.
- Handle Copilot-specific quirks **inside** the proxy (normalization,
  validation, routing, translation) — never leak them outward.
- Never silently drop unsupported fields in translators: record behavior via
  `TranslationPolicy` (`exact`/`lossy`/`unsupported`, returning 400 for
  `unsupported`).

### Runtime Independence

- Dual-runtime is user choice, not a joint prerequisite: the packaged CLI must
  work with only Bun or only Node installed.
- Shared `src/` uses Web standards and Node-compatible APIs; keep
  runtime-specific code behind existing adapters and `src/lib/server-runtime.ts`
  with unselected dependencies lazily loaded.
- Production and listener probes use `createRuntimeApp()` /
  `listenRuntimeServer()` (await binding before reporting ready). `src/start.ts`
  is the sole process-signal owner; keep dependency signal handlers disabled.
- Prove runtime/packaging changes with `bun run smoke:packaged` (each child runs
  without the opposite runtime); a green Bun suite does not prove Node behavior.

### Architecture & Code Conventions

- Pipeline: `Client → Guard → Ingest → Transform → Dispatch → Deliver → Client`.
  `src/server.ts` is the route-registration source of truth. `/v1/messages`
  dispatches per model across **Native Messages**, **Responses Translation**,
  and **Chat Completions Fallback**.
- ESNext imports using `~/*` for `src/*`, index exports, and `import type`.
  Strict TS (`no any`, `verbatimModuleSyntax`), `@antfu/eslint-config`.
- Explicit errors from `src/lib/error.ts` (`HTTPError`,
  `throwInvalidRequestError`). Use `consola` for human logs; write clean data to
  stdout for `--json`. Keep `start` as an explicit CLI subcommand.
- Direct code over premature abstractions; tight scope discipline (fix only the
  targeted issue). New feature flags go through `ConfigStore`
  (`src/state/config-store.ts`), not legacy `shouldUse*()` helpers.

### Build, Lockfile & Git Guardrails

- **Generated artifacts:** Never hand-edit `dist/`, `ui/dist/`, or
  `src/routes/dashboard/embedded-ui.generated.ts`; regenerate with
  `bun run build` / `bun run build:ui`.
- **`bun.lock`:** Keep tarball URLs registry-neutral (`grep -c https:// bun.lock`
  must print `0`).
- **`msc-auth/`:** Windows-only .NET helper copied into `dist/msc-auth` after
  `tsdown`. Never import it from `src/` build inputs; non-Windows hosts skip it
  and report the M365 provider unavailable.
- **Quota:** Never run `bun run matrix:live` as a sanity check (burns real
  Copilot quota).
- **Git & releases:** Feature branches squash-merged via PRs; conventional
  commits (`fix:`, `feat:`, `docs:`, `chore:`, `refactor:`, `test:`). Never
  bypass `simple-git-hooks` (`lint-staged`) with `--no-verify`. Releases run
  only via `.github/workflows/release.yml` (see
  [docs/agent-reference.md](docs/agent-reference.md)).

## Workspace & Scratch Hygiene

- Keep ephemeral worktrees outside the repository, using HOA's configured paths
  in `~/.config/hoa/workspace.yaml` (default
  `<repo-parent>/.wt/ghc-proxy/<slug>`).
- Put temporary scratch files and logs in the OS `$TEMP` directory, never in
  repo-internal `.tmp/`, `.scratch/`, or ad-hoc root clutter directories.
