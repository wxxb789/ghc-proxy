# Module Structure

This document describes the source code organization and the responsibility of each module.

## Directory Layout

```text
src/
├── main.ts                    # CLI entry point (citty commands)
├── start.ts                   # Server startup logic
├── server.ts                  # Elysia app factory (Bun-native or lazily loaded @elysiajs/node adapter)
├── slices/                    # Vertical feature slices (VSA)
│   ├── messages/              # POST /v1/messages + count_tokens (route, handler, schema, beta/compact, strategies, private translators)
│   ├── responses/             # Responses create, input_tokens, resource ops, emulator, and Chat bridge translators
│   ├── chat-completions/      # POST /chat/completions (+ /v1) + OpenAIChatAdapter + schema
│   ├── decisions/             # POST /decisions (+ /v1) + native & System One translators + schema
│   ├── systemone/             # POST /systemone (+ /v1) + schema + response validator
│   ├── images/                # POST /images/{generations,edits} + schema
│   ├── embeddings/            # POST /embeddings (+ /v1) + schema
│   ├── models/                # GET /models (+ /v1)
│   ├── dashboard/             # Loopback Dashboard projections, wire contract, embedded UI
│   └── ops/                   # Loopback-guarded /token and /usage
├── targets/                   # Route Target seam + 3 adapters (GitHubCopilot, M365Loki, M365Sbt) + shared UpstreamTransport + UpstreamRequestQueue
├── accounts/                  # Named-account auth and Dashboard lifecycle management
├── clients/                   # Auth/metadata clients & protocol constants (GitHubClient, VSCodeClient, WAM/M365 helpers)
├── core/                      # Cross-slice deep domain kernel
│   ├── capabilities/          # Shared model capability predicates and compatibility checks
│   ├── capi/                  # Copilot API plan builder, profile, headers, request context
│   ├── conversation/          # Canonical ConversationRequest IR shared by all Chat-backed bridges
│   ├── responses-upstream/    # Shared Responses shaping tail, context management, parameter filters, sanitizers
│   └── translation/           # Shared TranslationIssue / TranslationPolicy
├── state/                     # Decomposed state stores
├── pipeline/                  # Generation and direct-upstream runners, model resolution, shared validation, guard helpers
├── dispatch/                  # Strategy registry
├── deliver/                   # Response delivery + error utilities
├── guard/                     # Request auth + rate limiting guard
├── observability/             # Request activity projection + proxy-effect catalog
├── cli/                       # CLI helpers (proxy, shell, startup banner)
├── util/                      # Generic utilities (async-iterable, duration, sleep, version)
├── lib/                       # Shared utilities
└── types/                     # TypeScript type definitions
```

## Module Details

### `src/slices/` -- HTTP Features

Strategy-backed generative routes use the following pattern:

```text
slices/<endpoint>/
├── route.ts        # Elysia route definition
├── handler.ts      # Orchestration via runPipeline() (ingest, transform, dispatch)
├── schema.ts       # Slice-local request schema and validation
└── strategy.ts     # ExecutionStrategy implementation (or strategies/ for Messages)
```

Messages and Responses also have a `strategy-registry.ts` for per-model
selection; Chat Completions supplies a single strategy directly.

Small routes such as token, usage, models, and embeddings intentionally use
only the files they need. Responses resource operations and the Dashboard also
bypass `runPipeline()` because they are not model-generation dispatches.
Embeddings, Decisions, and System One use `runDirectUpstream()`. The models
cache-miss and Responses resource paths call `withUpstreamSignal()` directly.
This helper refuses an already-aborted caller, links cancellation to the upstream
deadline, and cleans up the signal afterwards. Images uses the direct streaming
runner, handing signal cleanup over to `runStrategy()` for streaming delivery.

The messages route is more complex because it has three execution strategies:

```text
slices/messages/
├── route.ts
├── handler.ts                      # runPipeline() orchestration with afterIngest/afterTransform hooks
├── schema.ts                       # Slice-local Anthropic Messages schema and validation
├── count-tokens-handler.ts         # Token counting sub-handler
├── shared.ts                       # Messages and token-count shared logic
├── beta-headers.ts                 # Anthropic beta header forwarding and gating
├── compact-policy.ts               # Slice-local compact small-model routing
├── fallback-eligibility.ts         # Overload fallback eligibility predicates for Messages
├── strategy-registry.ts            # Native / Responses / Chat selection and transforms
├── strategies/
│   ├── native-messages.ts          # Direct /v1/messages passthrough
│   ├── responses-api.ts            # Via Anthropic <-> Responses translation
│   └── chat-completions.ts         # Via Anthropic <-> OpenAI fallback
└── translators/                    # Private Anthropic <-> OpenAI and Anthropic <-> Responses translators
```

The responses route also has additional handlers:

```text
slices/responses/
├── route.ts
├── handler.ts                      # POST /responses create flow
├── resource-handler.ts             # Resource parameter parsing and core handlers
├── emulator.ts                     # Optional OpenAI-style local state emulation helpers
├── resource-dispatcher.ts          # Emulator/upstream dispatch for retrieve, list, delete, input_tokens
├── strategy.ts                     # Responses passthrough + stream ID/terminal handling
├── chat-completions.ts             # Responses-to-Chat bridge strategy
└── strategy-registry.ts            # Per-model strategy selection for /responses
```

Responses context management and compaction live in `src/core/responses-upstream/`,
shared with Messages via Responses.

The embeddings route is intentionally small, and the Dashboard owns a separate
local presentation and account-management surface:

```text
slices/embeddings/
├── route.ts                        # OpenAI-compatible /embeddings route
└── handler.ts                      # Validation + upstream-shape normalization

slices/dashboard/
├── route.ts                        # Loopback access checks, projections, account mutations, and UI asset serving
├── handler.ts                      # Sanitized overview/model/behavior/request projections
├── m365.ts                         # M365 Dashboard status, probe, sign-in, and endpoint selection helpers
├── metadata-refresh.ts             # Account/model metadata refresh orchestration for Dashboard
├── contract.ts                     # Self-contained wire types shared with ui/ via `import type`
├── embedded-ui.ts                  # UI asset paths and the lazy loader for the generated module
├── embedded-ui.generated.ts        # Generated by `bun run build:ui` (gitignored); never hand-edit
└── embedded-ui.generated.d.ts      # Committed declaration so typecheck passes before the UI is built
```

The browser UI lives outside `src/` and is never imported by server code; only
its build output reaches `dist/`, through the generated module:

```text
ui/
├── index.html                      # Shell: theme-init <script>, SVG icon sprite, mount point
├── public/theme-init.js            # Classic script that resolves the theme before first paint
├── vite.config.ts                  # Single app.js/app.css output; `@contract` alias to contract.ts
├── vitest.config.ts                # jsdom test environment for src/**/*.test.ts
└── src/
    ├── main.ts, App.svelte         # Mount point and page chrome
    ├── styles/app.css              # Design tokens (dark and light blocks) and primitives
    ├── lib/                        # Router, store, poller, insights, API client, and other runes modules
    ├── components/                 # Shared presentational components
    ├── shell/                      # Rail, top bar, context bar, Issues, and global dialogs
    ├── views/                      # Overview, Requests, Accounts, Models, Behavior
    └── test/                       # UI test setup, fake fetch, and contract-typed fixtures
```

`scripts/build-ui.ts` runs Vite, checks the output against the Dashboard CSP and
its size budgets, and writes `embedded-ui.generated.ts`. `ui/dist/` is
intermediate build output.

`src/selfcheck.ts` orchestrates packaged-bundle tokenizer and runtime probes,
with focused probe suites in `src/selfcheck/` (`http-probes.ts`,
`queue-probes.ts`, `account-dashboard-probes.ts`, `responses-bridge-probe.ts`,
and shared loopback helpers in `probe-utils.ts`).

`src/accounts/manager.ts` owns serialized legacy bootstrap, account addition,
default selection, M365 target orchestration, and authentication-session
lifecycle, delegating journaled credential/config persistence and input
validation to `src/accounts/persistence.ts`.
`src/accounts/device-auth.ts` builds and validates a new isolated account runtime
before the manager makes it routable.

### Protocol Translation

#### `src/slices/messages/translators/` -- Anthropic <-> OpenAI

Translation building blocks for the Messages Chat-Completions fallback. That
request path no longer uses a standalone Anthropic -> OpenAI payload mapper;
it runs Anthropic -> normalized IR -> Conversation -> CAPI through
`AnthropicMessagesAdapter` in `anthropic-messages-adapter.ts`.

| Layer         | File(s)                       | Purpose                                           |
|---------------|-------------------------------|---------------------------------------------------|
| Normalization | `anthropic-normalizer.ts`     | Parse Anthropic request into normalized IR         |
|               | `openai-normalizer.ts`        | Parse CAPI/OpenAI response into normalized IR      |
|               | `ir.ts`                       | Normalized request/response type definitions       |
| Mapping       | `openai-anthropic-mapper.ts`  | Map normalized OpenAI -> Anthropic response        |
| Streaming     | `anthropic-stream-transducer.ts` | `AnthropicStreamTranslator`, per-index delta buffering, and tool reconstruction |

#### `src/slices/messages/translators/` -- Anthropic <-> Responses

| File                               | Purpose                                         |
|------------------------------------|--------------------------------------------------|
| `anthropic-to-responses.ts`       | Convert Anthropic Messages to Responses items    |
| `responses-to-anthropic.ts`       | Convert Responses result to Anthropic format     |
| `responses-stream-translator.ts`  | Stateful streaming event translation             |

#### `src/slices/responses/translators/` -- Responses <-> Chat Completions

| File                               | Purpose                                         |
|------------------------------------|--------------------------------------------------|
| `responses-to-chat.ts`            | Responses → Chat Completions request translation orchestration |
| `responses-to-chat-tools.ts`      | Tool declaration parsing, alias registry, and `tool_choice` resolution |
| `responses-to-chat-input.ts`      | Input item parsing and turn/tool-call history construction |
| `responses-to-chat-validation.ts` | Shared bridge validation helpers and `ToolDescriptor` contract |
| `chat-to-responses.ts`            | Stateful Chat Completions → Responses stream and JSON translator |
| `chat-to-responses-protocol.ts`   | Upstream frame/usage parsing, tool-call validation, and Responses result builders |

Shared translation issues and policy live in `src/core/translation/`
(`issue.ts` and `policy.ts`). The Responses signature codec and function-schema
normalization live in `src/core/responses-upstream/`.

### Slice-Local Protocol Adapters

High-level adapters that wire ingress protocols to the Conversation model and
CAPI plan builder, then sanitize/map CAPI responses back to the public protocol:

- **`AnthropicMessagesAdapter`** (`src/slices/messages/translators/anthropic-messages-adapter.ts`) -- Provides `toConversation()`, `toCapiPlan()`, `toTokenCountPayload()`, `fromCapiResponse()`, and `createStreamSerializer()` for the Messages Chat Completions fallback and local token estimation.
- **`OpenAIChatAdapter`** (`src/slices/chat-completions/openai-chat-adapter.ts`) -- Provides the request/plan boundary for the public Chat Completions route, plus `fromCapiResponse()` and `serializeStreamChunk()` to remove CAPI-only response fields.

### `src/targets/` -- Upstream Route Targets

Each `AccountRuntime` owns a stable `RouteTarget`. Its typed `ops` table is
both the capability check at request admission and the dispatch boundary for
slices. Per-request signals and recovery records travel in `TargetCallContext`,
not in mutable target state.

| File | Responsibility |
|------|----------------|
| `types.ts`, `capabilities.ts` | Target policy, metadata, and typed operation contract; operation lookup |
| `factory.ts` | Selects the adapter for a new account runtime |
| `github-copilot.ts` | GitHub Copilot operations, catalog, and provider hooks |
| `m365-loki.ts` | M365 Loki Messages and Responses creation, and the Loki catalog |
| `m365-sbt.ts`, `m365-sbt-protocol.ts` | M365 SBT Messages, Responses, and Chat Completions adapter, SBT request shaping/headers, and the static catalog |
| `m365-catalog.ts` | M365 Loki catalog normalization, fallback catalog, and shared M365 headers |
| `m365-shared.ts` | Shared M365 readiness, metadata, and provider request/recovery hooks |
| `transport.ts` | Shared HTTP and streaming transport, owning one queue per target |
| `queue-registry.ts` | Propagates queue options to active targets and initializes new queues with the latest settings |
| `upstream-queue.ts`, `upstream-queue-recovery.ts` | Concurrency, pending depth, cooldowns, retries, deadlines, and recovery reporting |

### `src/clients/` -- Shared Upstream Primitives

| Client          | Responsibility                                            |
|-----------------|-----------------------------------------------------------|
| `GitHubClient`  | Device code auth, token refresh, user profile             |
| `VSCodeClient`  | VS Code version detection (used in request headers)       |

`clients/factory.ts` coordinates account-scoped model and VS Code metadata
loading.
`clients/copilot-token.ts` owns Copilot token acquisition, refresh scheduling,
and the single-flight on-demand refresh shared by `lib/token.ts` and the GitHub
Copilot target.
`clients/msc-auth.ts` owns WAM token acquisition, account listing, and interactive
sign-in; `clients/m365-credential.ts` manages credentials for the configured M365
account. `lib/provider-config.ts` resolves gateway configuration.

### `src/core/capi/` -- Copilot API Abstraction

| File                  | Purpose                                              |
|-----------------------|------------------------------------------------------|
| `types.ts`            | CAPI-specific types (CapiExecutionPlan, CapiMessage)  |
| `plan-builder.ts`     | Build execution plans from conversation requests     |
| `profile.ts`          | API endpoint profile selection by model family       |
| `request-context.ts`  | Infer interaction type from headers, normalize `x-session-id`, consume subagent markers, and apply initiator/session overrides |
| `subagent-marker.ts`  | Parse and remove synthetic subagent marker blocks    |
| `headers.ts`          | Build CAPI request headers from normalized context    |

### `src/core/conversation/` -- Conversation Model

Language-neutral intermediate model for message exchanges:

```text
ConversationRequest
  ├── model: string
  ├── turns: ConversationTurn[]
  │     ├── role: system | developer | user | assistant | tool
  │     └── blocks: ConversationBlock[]
  │           ├── TextBlock
  │           ├── ImageBlock
  │           ├── ThinkingBlock
  │           ├── RedactedThinkingBlock
  │           ├── ToolUseBlock
  │           └── ToolResultBlock
  ├── maxTokens / stopSequences / stream
  ├── temperature / topP / topK / userId
  ├── tools / toolChoice / thinking / outputEffort
  └── completionOptions: CompletionOptions
```

`ConversationTurn.meta` carries CAPI-only response-history fields such as
`toolCallId`, `reasoningOpaque`, `encryptedContent`, `phase`, and
`copilotAnnotations`. The Conversation model is used by the Chat Completions
route and the Messages Chat fallback; the Anthropic↔Responses translators are
direct and do not pass through this model.

### `src/lib/` -- Shared Utilities

| File                        | Purpose                                              |
|-----------------------------|------------------------------------------------------|
| `execution-strategy.ts`     | Generic ExecutionStrategy interface and executor     |
| `model-resolver.ts`         | Model ID resolution with configurable fallbacks      |
| `error.ts`                  | HTTPError class, error forwarding, validation errors |
| `config.ts`                 | Config file reader (`~/.local/share/ghc-proxy/config.json`) |
| `account-routing.ts`        | DNS hostname normalization and exact account-routing validation |
| `account-management-transaction.ts` | Crash-safe rollback journal for Dashboard credential/config mutations |
| `atomic-file.ts`            | Private atomic file replacement with Windows retry handling |
| `credentials.ts`            | Versioned named-account credential storage and legacy config migration |
| `upstream-signal.ts`        | AbortSignal management for upstream requests         |
| `retry.ts`                  | Retry logic with exponential backoff                 |
| `request-timeout.ts`        | Request timeout helpers                              |
| `server-runtime.ts`         | Runtime adapter selection and shared HTTP listener readiness, address, and closure |
| `sse-adapter.ts`            | SSE stream adapter helpers                            |
| `tokenizer.ts`              | Local token estimation for Messages `count_tokens`, emulator `responses/input_tokens`, and packaged selfcheck probes; bundled from a dev dependency and never loaded by Chat generation or used to manufacture response usage |
| `request-logger.ts`         | Structured request/response logging                  |
| `paths.ts`                  | Config/token file paths                              |
| `token.ts`                  | GitHub and Copilot token management                  |
| `cors-policy.ts`            | Loopback-only public CORS; Dashboard, `/token`, and `/usage` are outside it |
| `peer.ts`                   | Socket peer and loopback hostname checks shared by the Dashboard and credential routes |

### `src/state/` -- Request-Scoped State

`src/state/account-runtime.ts` binds each request to an account-specific auth
store, model cache, rate limiter, Responses emulator state, and stable route
target (including its queue) while keeping `~/state` imports stable.

### `src/observability/` -- Safe Runtime Projection

| File               | Purpose |
|--------------------|---------|
| `request-store.ts` | Bounded active/recent request lifecycle records, model traces, strategies, counted effects, and sanitized errors |
| `request-completion.ts` | Terminal bookkeeping for header-time, stream-owned, and access-log completion |
| `effects.ts`       | Stable IDs and labels for model, strategy, parameter, context, tool, and recovery effects |

`src/state/runtime.ts` owns the process-local `RuntimeStore` and its
`RequestActivityStore`. The projection intentionally stores no request bodies,
prompt content, tool arguments, headers, or raw error messages.

### `src/cli/` -- CLI Helpers

| File                  | Purpose                                              |
|-----------------------|------------------------------------------------------|
| `proxy.ts`            | Proxy configuration / dispatch helpers               |
| `shell.ts`            | Shell integration helpers                            |
| `startup-banner.ts`   | Startup banner rendering                             |

### `src/util/` -- Generic Utilities

| File                  | Purpose                                              |
|-----------------------|------------------------------------------------------|
| `async-iterable.ts`   | Streaming helpers                                    |
| `assert-never.ts`     | Exhaustiveness assertion helper                      |
| `duration.ts`         | Duration parsing/formatting                          |
| `record.ts`           | Plain JSON-style object guard (`isRecord`)           |
| `sleep.ts`            | Async sleep helper                                   |
| `version.ts`          | Package version resolution                           |

### `src/types/` -- Type Definitions

| File            | Types                                                |
|-----------------|------------------------------------------------------|
| `anthropic.ts`  | Anthropic Messages request/response/stream types     |
| `copilot.ts`    | OpenAI-compatible types with Copilot extensions      |
| `decisions.ts`  | Decisions and System One request/response types      |
| `responses.ts`  | OpenAI Responses API types                           |
| `github.ts`     | GitHub API types (auth, user)                        |
| `images.ts`     | OpenAI Images generations/edits types                |
| `index.ts`      | Shared type barrel re-exports                        |

## Pipeline Layers

### Pipeline-Stage Directories

```text
src/
├── state/           # Decomposed state singletons (replaced the former global AppState)
├── slices/          # Endpoint schemas, transforms, and strategies
├── pipeline/        # runPipeline, direct runners, model resolution, shared validation
├── dispatch/        # Strategy registry for slices with per-model selection
├── deliver/         # Response delivery + error utilities
├── guard/           # Request auth + rate limiting guard
└── observability/   # Safe operational projection for Dashboard/runtime logs
```

These layers co-exist with `src/lib/` and provide:

- **A generic pipeline runner** — `src/pipeline/runner.ts` exports `runPipeline()`, which wraps the three core stages (Ingest→Transform→Dispatch) with lifecycle hooks (`afterIngest`, `afterTransform`). Guard is applied separately as an Elysia plugin, and Deliver happens after `runPipeline()` returns. Route handlers call `runPipeline()` instead of orchestrating each stage manually.
- **Composable alternatives to inline handler logic** — logic that was previously duplicated across route handlers is extracted into named, testable pipeline steps.
- **Slice-owned protocol policy** — each slice supplies its parser and any model policy, plus either a single strategy or a registry for per-model selection. The runner does not select by protocol name.
- **Decomposed state instead of the global AppState object** — `src/state/` splits the former monolithic `AppState` into focused singleton stores (`authStore`, `configStore`, `modelCache`, `rateLimiter`, `runtimeStore`, `responsesEmulatorState`), each with a single responsibility, all re-exported from `~/state`. No `AppState` interface remains in the codebase. `RuntimeStore` owns request activity; `ConfigStore` exposes typed semantic queries such as `isEmulatorEnabled()`, `isContextManagementEnabled()`, and `getReasoningEffort()`.

## Test Coverage Layout

The suite is organized by behavior rather than mirroring every source file.
Representative coverage includes:

- `tests/contract-smoke.test.ts` for public API compatibility.
- `tests/validation.test.ts` for ingress schemas.
- `tests/messages-routing.test.ts`, Responses suites, and adapter/translator suites for strategy and protocol behavior.
- `tests/pipeline-internals.test.ts` and queue/recovery suites for shared dispatch behavior.
- Dashboard and request-store suites for safe projections, dynamic route classification, and access checks.
- `ui/src/**/*.test.ts` (Vitest + jsdom, `bun run test:ui`) for Dashboard UI behavior.
- `scripts/smoke/packaged-cli.ts` for bundled CLI probes under both Bun and Node.
- `scripts/smoke/aot-binary.ts` (`bun run smoke:aot`) for isolated Windows AOT standalone executable probes without Bun or Node on `PATH`.

See `tests/AGENTS.md` for current helper and fixture conventions instead of
assuming a single shared helper owns every suite.
