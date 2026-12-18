# Module Structure

This document describes the source code organization and the responsibility of each module.

## Directory Layout

```text
src/
├── main.ts                    # CLI entry point (citty commands)
├── start.ts                   # Server startup logic
├── server.ts                  # Elysia app factory (Bun-native or lazily loaded @elysiajs/node adapter)
├── accounts/                  # Named-account auth and Dashboard lifecycle management
├── routes/                    # HTTP route handlers
│   ├── chat-completions/      # POST /chat/completions (+ /v1 alias)
│   ├── messages/              # POST /v1/messages
│   ├── responses/             # Responses create, input_tokens, and resource routes
│   ├── models/                # GET /models, /v1/models
│   ├── embeddings/            # POST /embeddings, /v1/embeddings
│   ├── token/                 # GET /token
│   ├── usage/                 # GET /usage
│   ├── dashboard/             # Loopback Dashboard JSON projections, wire contract, and embedded UI serving
│   └── middleware/            # Request guard (auth, rate limiting) and loopback guard for credential endpoints
├── translator/                # Protocol translation engines
│   ├── anthropic/             # Anthropic <-> OpenAI translation
│   └── responses/             # Anthropic <-> Responses translation
├── adapters/                  # High-level protocol adapters
├── clients/                   # Upstream API clients
├── core/                      # Core domain logic
│   ├── capi/                  # Copilot API abstraction layer
│   └── conversation/          # Conversation intermediate model
├── state/                     # Decomposed state stores
├── pipeline/                  # Pipeline runner (runPipeline)
├── ingest/                    # Protocol registry (parse + validate)
├── transform/                 # Model resolution + payload sanitizers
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

### `src/routes/` -- HTTP Route Handlers

Strategy-backed generative routes use the following pattern:

```text
routes/<endpoint>/
├── route.ts        # Elysia route definition
├── handler.ts      # Orchestration via runPipeline() (ingest, transform, dispatch)
├── strategy.ts     # ExecutionStrategy implementation(s)
└── strategy-registry.ts # Per-route strategy selection and execution
```

Small routes such as token, usage, models, and embeddings intentionally use
only the files they need. Responses resource operations and the Dashboard also
bypass `runPipeline()` because they are not model-generation dispatches.
Direct routes that call upstream (models on a cache miss, embeddings, Decisions,
and the Responses resource operations) wrap that call in `withUpstreamSignal()`
(`src/lib/upstream-signal.ts`), which refuses a caller that has already
aborted, links the caller signal to the upstream deadline, and releases both
afterwards.

The messages route is more complex because it has three execution strategies:

```text
routes/messages/
├── route.ts
├── handler.ts                      # runPipeline() orchestration with afterIngest/afterTransform hooks
├── count-tokens-handler.ts         # Token counting sub-handler
├── shared.ts                       # Anthropic adapter construction
├── strategy-registry.ts            # Native / Responses / Chat selection and transforms
└── strategies/
    ├── native-messages.ts          # Direct /v1/messages passthrough
    ├── responses-api.ts            # Via Anthropic <-> Responses translation
    └── chat-completions.ts         # Via Anthropic <-> OpenAI fallback
```

The responses route also has additional handlers:

```text
routes/responses/
├── route.ts
├── handler.ts                      # POST /responses create flow
├── resource-handler.ts             # Resource parameter parsing and core handlers
├── emulator.ts                     # Optional OpenAI-style local state emulation helpers
├── resource-dispatcher.ts          # Emulator/upstream dispatch for retrieve, list, delete, input_tokens
├── strategy.ts                     # Responses passthrough + stream ID/terminal handling
└── strategy-registry.ts            # Per-model strategy selection for /responses
```

(Responses context-management and compaction policies now live in `src/transform/context-management.ts`, not under this route directory.)

The embeddings route is intentionally small, and the Dashboard owns a separate
local presentation and account-management surface:

```text
routes/embeddings/
├── route.ts                        # OpenAI-compatible /embeddings route
└── handler.ts                      # Validation + upstream-shape normalization

routes/dashboard/
├── route.ts                        # Loopback access checks, projections, account mutations, and UI asset serving
├── handler.ts                      # Sanitized overview/model/behavior/request projections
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

### `src/translator/` -- Protocol Translation

#### `translator/anthropic/` -- Anthropic <-> OpenAI

Translation building blocks for the Messages Chat-Completions fallback. That
request path no longer uses a standalone Anthropic -> OpenAI payload mapper;
it runs Anthropic -> normalized IR -> Conversation -> CAPI through
`AnthropicMessagesAdapter` (see `src/adapters/`).

| Layer         | File(s)                       | Purpose                                           |
|---------------|-------------------------------|---------------------------------------------------|
| Normalization | `anthropic-normalizer.ts`     | Parse Anthropic request into normalized IR         |
|               | `openai-normalizer.ts`        | Parse CAPI/OpenAI response into normalized IR      |
|               | `ir.ts`                       | Normalized request/response type definitions       |
| Mapping       | `openai-anthropic-mapper.ts`  | Map normalized OpenAI -> Anthropic response        |
| Streaming     | `anthropic-stream-transducer.ts` | `AnthropicStreamTranslator`, per-index delta buffering, and tool reconstruction |
| Policy        | `translation-policy.ts`       | `TranslationPolicy` plus `TranslationContext` issue tracking |
|               | `translation-issue.ts`        | `TranslationIssue`, severity metadata, and `TranslationFailure` |

#### `translator/responses/` -- Anthropic <-> Responses

| File                               | Purpose                                         |
|------------------------------------|--------------------------------------------------|
| `anthropic-to-responses.ts`       | Convert Anthropic Messages to Responses items    |
| `responses-to-anthropic.ts`       | Convert Responses result to Anthropic format     |
| `responses-stream-translator.ts`  | Stateful streaming event translation             |
| `signature-codec.ts`              | Pack/unpack opaque reasoning and compaction carriers |
| `function-schema.ts`              | Normalize function tool parameter schemas for Copilot compatibility |
| `responses-to-chat.ts`            | Responses → Chat Completions request translation orchestration |
| `responses-to-chat-tools.ts`      | Tool declaration parsing, alias registry, and `tool_choice` resolution |
| `responses-to-chat-input.ts`      | Input item parsing and turn/tool-call history construction |
| `responses-to-chat-validation.ts` | Shared bridge validation helpers and `ToolDescriptor` contract |
| `chat-to-responses.ts`            | Stateful Chat Completions → Responses stream and JSON translator |
| `chat-to-responses-protocol.ts`   | Upstream frame/usage parsing, tool-call validation, and Responses result builders |

### `src/adapters/` -- Protocol Adapters

High-level adapters that wire ingress protocols to the Conversation model and
CAPI plan builder, then sanitize/map CAPI responses back to the public protocol:

- **`AnthropicMessagesAdapter`** -- Provides `toConversation()`, `toCapiPlan()`, `toTokenCountPayload()`, `fromCapiResponse()`, and `createStreamSerializer()` for the Messages Chat-Completions fallback.
- **`OpenAIChatAdapter`** -- Provides the request/plan boundary for the public Chat Completions route, plus `fromCapiResponse()` and `serializeStreamChunk()` to remove CAPI-only response fields.

### `src/clients/` -- Upstream API Clients

| Client          | Responsibility                                            |
|-----------------|-----------------------------------------------------------|
| `CopilotClient` | Main Copilot API client (chat, messages, Responses create/resources/input_tokens, embeddings, models) |
| `GitHubClient`  | Device code auth, token refresh, user profile             |
| `VSCodeClient`  | VS Code version detection (used in request headers)       |

`clients/factory.ts` owns configured client/queue creation.
`clients/copilot-token.ts` owns Copilot token acquisition, refresh scheduling,
and the single-flight on-demand refresh shared by `lib/token.ts` and
`CopilotClient`.
`clients/upstream-queue.ts` owns global concurrency, bounded pending depth,
transient retries, cooldowns, and queue drain scheduling, while
`clients/upstream-queue-recovery.ts` owns recovery error classes, option
normalization, `Retry-After` parsing, deadline signals, and effect recording.
`clients/msc-auth.ts` owns M365 token acquisition, account listing, Dashboard
sign-in, helper discovery, and `MAX_PATH` payload staging through the Windows
helper process, while `clients/msc-auth-payload.ts` owns payload entry
collection, hashing/digest computation, PE/JIT completeness validation, and
staged-directory verification.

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

Several modules formerly under `src/lib/` were relocated during the consolidation refactor:

- `state.ts` -> decomposed into `src/state/` singletons (no monolithic `AppState` object remains).
- `responses-emulator-state.ts` -> `src/state/responses-emulator-state.ts`.

`src/state/account-runtime.ts` binds each request to an account-specific auth
store, model cache, rate limiter, Responses emulator state, and upstream queue
selection while keeping existing `~/state` imports stable.

`src/accounts/device-auth.ts` performs isolated device authentication without
persisting credentials, while `src/accounts/manager.ts` serializes validated
account additions and default changes before updating the live runtime map.
- `upstream-request-queue.ts` -> `src/clients/upstream-queue.ts`; `api-config.ts` -> `src/clients/api-config.ts`; `ghe-domain.ts` -> `src/clients/ghe-domain.ts`.
- `validation/` -> `src/ingest/validation/`.
- `model-rewrite.ts`, `request-model-policy.ts` -> `src/transform/`.
- `function-schema.ts` -> `src/translator/responses/function-schema.ts`.
- `approval.ts` -> `src/guard/approval.ts`.
- `proxy.ts`, `shell.ts`, `startup-banner.ts` -> `src/cli/`.
- `async-iterable.ts` (and other small helpers) -> `src/util/`.
- `rate-limit.ts` -> rate limiting now lives in `src/state/rate-limiter.ts`.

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
| `sleep.ts`            | Async sleep helper                                   |
| `version.ts`          | Package version resolution                           |

### `src/types/` -- Type Definitions

| File            | Types                                                |
|-----------------|------------------------------------------------------|
| `copilot.ts`    | OpenAI-compatible types with Copilot extensions      |
| `responses.ts`  | OpenAI Responses API types                           |
| `github.ts`     | GitHub API types (auth, user)                        |

## Pipeline Layers

### Pipeline-Stage Directories

```text
src/
├── state/           # Decomposed state singletons (replaced the former global AppState)
├── pipeline/        # Pipeline runner (runPipeline)
├── ingest/          # Protocol registry (parse + validate per protocol)
├── transform/       # Model resolution + payload sanitizers
├── dispatch/        # Strategy registry
├── deliver/         # Response delivery + error utilities
├── guard/           # Request auth + rate limiting guard
└── observability/   # Safe operational projection for Dashboard/runtime logs
```

These layers co-exist with `src/lib/` and `src/routes/` and provide:

- **A generic pipeline runner** — `src/pipeline/runner.ts` exports `runPipeline()`, which wraps the three core stages (Ingest→Transform→Dispatch) with lifecycle hooks (`afterIngest`, `afterTransform`). Guard is applied separately as an Elysia plugin, and Deliver happens after `runPipeline()` returns. Route handlers call `runPipeline()` instead of orchestrating each stage manually.
- **Composable alternatives to inline handler logic** — logic that was previously duplicated across route handlers is extracted into named, testable pipeline steps.
- **Registries instead of hardcoded switch/if-else** — `src/ingest/` and `src/dispatch/` use registry patterns so new protocols and strategies can be added without touching existing handler code.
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

See `tests/AGENTS.md` for current helper and fixture conventions instead of
assuming a single shared helper owns every suite.
