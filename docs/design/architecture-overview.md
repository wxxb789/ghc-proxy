# Architecture Overview

This document describes the high-level architecture of ghc-proxy.

## What ghc-proxy Does

ghc-proxy exposes GitHub Copilot and supported Microsoft 365 gateway operations through OpenAI- and Anthropic-compatible routes. It enables tools like Claude Code and Cursor to use the supported operations of a configured account. Public routes stay schema-compatible with the official surface they present; provider-specific differences are handled inside the proxy.

## Technology Stack

| Component       | Technology                      |
|-----------------|---------------------------------|
| Runtime         | Bun >= 1.5 (first-class), Node.js >= 26 via `@elysiajs/node`, and standalone Windows x64 AOT binary via `bun compile`; CI tracks latest LTS and Current |
| Language        | TypeScript (ESNext, strict)     |
| HTTP Framework  | Elysia (`Bun.serve` on Bun; lazily loaded `@elysiajs/node` adapter on Node.js) |
| CLI Framework   | citty                           |
| Validation      | Zod                             |
| Token Counting  | gpt-tokenizer                   |
| SSE Streaming   | fetch-event-stream              |
| Build Tool      | tsdown                          |
| Dashboard UI    | Svelte 5 + Vite, build-time only (embedded into `dist/`) |
| Linting         | ESLint (@antfu/eslint-config)   |
| Published As    | `ghc-proxy` npm package, Docker image (`ghcr.io`), and Windows x64 standalone AOT binary on GitHub Releases |

### Runtime Isolation

Either runtime must run the packaged CLI without the other runtime installed.
Node-compatible APIs such as `node:fs` are implemented by Bun itself; using them
does not require a Node executable. The source build/test toolchain is separate
from this consumer contract.

`src/lib/server-runtime.ts` owns HTTP runtime differences. `createRuntimeApp()`
uses Elysia's default Bun adapter or lazily loads `@elysiajs/node` once on Node.
The outbound proxy setup in `src/cli/proxy.ts` likewise loads `undici` only on
Node. Both optional import paths ship as separate `dist/` chunks.

The Dashboard UI does not change this contract. Svelte, Vite, and the UI test
tooling are devDependencies used only by `bun run build:ui`, which embeds the
built HTML, JavaScript, and CSS as strings in a generated TypeScript module.
That module is runtime-neutral, is imported lazily on the first Dashboard
request, and ships as its own `dist/` chunk. The packaged CLI has no frontend
runtime dependency and reads no asset files.

Production startup and listener-based selfchecks call `listenRuntimeServer()`.
It resolves only after binding and returns the actual `port`, `url`, and an
idempotent `close()` that drains connections by default (`close(true)` forces
closure). Node adapter callback details and its `raw.ready()`/`raw.close()` stay
inside this module; callers do not use Elysia's `app.server` or `app.stop()`.
The Node adapter's automatic signal handling is disabled: `src/start.ts` is the
sole signal owner, so dependency and application shutdowns cannot race each other.
The `--idle-timeout` option remains explicitly Bun-only, not a Node socket timeout.

The `server-lifecycle-contract` selfcheck verifies readiness and that a fresh
connection is refused or reset after graceful closure. `smoke:packaged` runs the
installed artifact's selfcheck and debug commands under each runtime with isolated
executable paths and application configuration directories, proves the opposite
executable cannot be spawned, and verifies Bun and Node package launchers.
Package-manager config files remain readable at their original paths to preserve
registry/auth/CA settings. This is executable isolation, not an OS sandbox or
proof of every upstream/route behavior.

On Windows, `bun run build:aot` produces an additional standalone running mode
(`dist/aot/ghc-proxy-windows-x64.exe`) using Bun 1.5's AOT compiler (`bun compile`).
The AOT executable embeds the Bun runtime, compiled application code, Dashboard
UI, tokenizer encodings, and Windows WAM native broker runtime (`msalruntime.dll`
and `msal-node-runtime.node`), and sets `runtime.mode: "aot"` in `debug --json`.
Because `package.json` `files` stays restricted to `dist/**/*.mjs`, the AOT
binary never ships in the npm tarball; it is published as a GitHub Release asset
with a `.sha256` checksum manifest and installed via `scripts/install.ps1`.
`bun run smoke:aot` verifies the copied executable in an isolated temporary
directory with neither Bun nor Node on `PATH`.

## High-Level Model Request Flow

For the pipeline-driven generation routes:

```text
Client Request (OpenAI / Anthropic format)
    |
    v
+-------------------------------------------+
|      Hostname Account Selection           |
|  (exact configured DNS hostname mapping)  |
+-------------------------------------------+
    |
    v
+-------------------------------------------+
|             Elysia Router                 |
| /chat/completions /v1/messages /responses  |
+-------------------------------------------+
    |
    v
+-------------------------------------------+
|          Request Validation (Zod)         |
+-------------------------------------------+
    |
    v
+-------------------------------------------+
|   Request Context Normalization           |
|  (header aliases, subagent markers,       |
|   initiator/session overrides)            |
+-------------------------------------------+
    |
    v
+-------------------------------------------+
|         Model Policy & Routing            |
|  (resolve model, smart rerouting,         |
|   compact detection)                     |
+-------------------------------------------+
    |
    v
+-------------------------------------------+
|         Slice Execution Strategy          |
|  (fixed strategy or per-model selection) |
+-------------------------------------------+
    |
    v
+-------------------------------------------+
|      Selected Account's RouteTarget      |
| (typed ops, provider hooks, account queue) |
+-------------------------------------------+
    |
    v
+-------------------------------------------+
|     GitHub Copilot / M365 Loki / SBT      |
+-------------------------------------------+
    |
    v
+-------------------------------------------+
|       Response Mapping / Passthrough       |
|  (strip CAPI extensions or translate back) |
+-------------------------------------------+
    |
    v
Client Response (OpenAI / Anthropic format)
```

When `accountRouting` is configured, hostname selection runs before CORS and
route execution. The configured base hostname uses the explicit default
account, and `127.0.0.1` is a fixed alias for that same default. Every other
accepted hostname maps to one route target. Unknown hostnames return `421`
without reaching a handler or upstream. The selected target remains fixed for
the full asynchronous request lifecycle.

Each account runtime owns one stable `RouteTarget` with its own upstream,
credential source, model catalog, and queue. Accounts do not share concurrency
slots or cooldowns. The typed `ops` table is used for admission and dispatch;
the three adapters share transport, while provider hooks own request shaping
at that boundary, authentication, and provider-specific response recovery.
In a multi-target setup, the M365 hostname mapping registers the target even
if no work-account credential is available. M365 adds a loopback-only peer
check. Loki admits the Messages endpoint family and Responses creation; SBT
admits only the Messages endpoint family and refuses Responses creation before
the request-time readiness check.
See [M365 Upstream](m365-upstream.md) for the admission rules.

## Exposed Endpoints

Root OpenAI-compatible routes are mirrored under `/v1`. Anthropic Messages is
`/v1`-only, while proxy operations and the Dashboard are root-only.

| Endpoint | Format | Purpose |
|----------|--------|---------|
| `POST /chat/completions`, `POST /v1/chat/completions` | OpenAI | Chat Completions through the Conversation/CAPI adapter pipeline |
| `POST /v1/messages` | Anthropic | Messages API with native, Responses-translation, or Chat fallback execution |
| `POST /v1/messages/count_tokens` | Anthropic | Local pre-flight input-token estimate |
| `POST /responses`, `POST /v1/responses` | OpenAI | Responses create operation |
| `POST /responses/input_tokens`, `POST /v1/responses/input_tokens` | OpenAI | Upstream count passthrough by default; local estimate in emulator mode |
| `GET /responses/:responseId`, `GET /v1/responses/:responseId` | OpenAI | Retrieve a response; supports the Responses `stream` query option |
| `GET /responses/:responseId/input_items`, `GET /v1/responses/:responseId/input_items` | OpenAI | List stored/upstream response input items |
| `DELETE /responses/:responseId`, `DELETE /v1/responses/:responseId` | OpenAI | Delete a stored/upstream response |
| `POST /embeddings`, `POST /v1/embeddings` | OpenAI | Embeddings |
| `POST /images/generations`, `POST /v1/images/generations` | OpenAI | Image generation, with JSON or SSE output |
| `POST /images/edits`, `POST /v1/images/edits` | OpenAI | Image editing from JSON references or multipart uploads, with JSON or SSE output |
| `POST /decisions`, `POST /v1/decisions` | OpenAI | Decisions passed through to Copilot `/v1/decisions` or translated to `/v1/systemone`, per model; capacity-only retry and no strategy fallback |
| `POST /systemone`, `POST /v1/systemone` | System One | Keyed JSON requests and responses for models advertising Copilot `/v1/systemone`; unavailable on M365 targets |
| `GET /models`, `GET /v1/models` | OpenAI | List available models |
| `GET /token` | Proxy | Return the current Copilot token state (loopback peer only) |
| `GET /usage` | Proxy | Fetch Copilot quota/usage statistics (loopback peer only) |
| `GET /health` | Proxy | Health state (`status`, `copilotToken`, `modelsLoaded`, `version`) |
| `GET /dashboard`, `/dashboard/assets/{app.js,app.css}`, and `/dashboard/theme-init.js` | Proxy UI | Loopback-guarded operational Dashboard shell and embedded assets |
| `GET /dashboard/api/{overview,models,behavior,requests}` | Proxy UI | Sanitized Dashboard data projections |

`GET /` is a minimal liveness response. Dashboard routes do not run through the
model execution pipeline described below.

Public CORS is limited to loopback origins and never advertises credentials;
`/dashboard*`, `/token`, and `/usage` are outside the policy, so their
preflights receive no `Access-Control-Allow-Origin`. An `OPTIONS` preflight the
policy answers never enters request observability (Elysia does not fire
`onAfterResponse` for it), and a streamed response completes its Dashboard
record when the stream ends rather than at TTFB.

## Pipeline Runner

The Chat Completions, Messages, and Responses creation handlers delegate to
`runPipeline()` (`src/pipeline/runner.ts`). It runs Ingest → Transform → Dispatch;
Guard is applied separately at the route level, and Deliver serializes the
result after the runner returns. Each slice supplies a `PipelineConfig` with:

- **Parser and model policy** — `parse(body, headers)` validates the slice's payload and extracts request metadata. The optional `modelPolicy()` runs after model rewrites; Messages uses it for compact small-model routing.
- **Lifecycle hooks** — `afterIngest()` returns the payload for the rest of the pipeline and can substitute an emulator payload. `afterTransform()` applies slice-specific transforms to the resolved attempt.
- **Strategy and context** — Chat supplies a single strategy; Messages and Responses use registries for per-model selection. Slices supply the mapping from strategy to observability effect. `buildStrategyContext()` receives the parsed input, resolved model, account's `RouteTarget`, per-call context, linked signal, full `ModelMappingInfo`, and shared `UpstreamRecoveryRecord`.
- **Overload-fallback eligibility** — a `checkFallbackTarget()` callback that decides, from the pristine post-ingest payload, whether a configured fallback target can serve the request. The endpoint owns this rule; the runner owns the fallback orchestration around it.

See [Execution Strategy](execution-strategy.md#pipeline-runner-runpipeline) for
the pipeline lifecycle and the recovery boundary.

## Design Principles

1. **Explicitness over silence** -- Unsupported fields fail with 400 instead of being silently dropped. Translation issues are tracked and surfaced.

2. **Strategy pattern for routing** -- Each model execution path (native, Responses, Chat Completions) is an `ExecutionStrategy` implementation, sharing dispatch and stream lifecycle plumbing while retaining protocol-specific translation hooks.

3. **Use IR where it buys separation** -- OpenAI Chat and the Messages Chat fallback normalize through the Conversation/CAPI model. Anthropic↔Responses translation is a direct typed mapping, avoiding an unnecessary extra representation.

4. **Minimal mutation** -- The native messages path passes through with as few changes as possible. Translation only happens when necessary.

5. **Protocol-aware streaming** -- The generative routes honor their protocol's streaming shape. The two translated Messages strategies provide `onStreamError()` and can convert caught stream/parser failures into Anthropic `error` events. Native Messages, Chat Completions, and Responses passthrough streams preserve upstream events and currently have no synthetic protocol-error hook; failures are still recorded in request observability when the client did not cancel.

6. **Upstream quirks stay internal** -- If Copilot expects a slightly different shape than the official client-facing API, the proxy normalizes it internally instead of pushing the incompatibility onto clients.

7. **Favor direct implementation** -- No unnecessary abstractions. Each route handler is self-contained.

## Endpoint Compatibility Notes

`POST /embeddings` and `POST /v1/embeddings` remain OpenAI-compatible at the proxy boundary. When Copilot upstream expects a stricter request shape, the proxy normalizes internally before forwarding, for example converting a single string `input` into a one-element string array.

Images uses a direct guarded route in `src/slices/images/`, without a strategy
registry or chat translation. It parses JSON or multipart input without
flattening repeated files/fields, resolves explicit model rewrites, and admits
only models advertising the requested `/v1/images/*` endpoint. An omitted/null
edit model passes upstream unchanged. The target's `images` operations reuse
account-scoped authentication, queueing, capacity-only retry, and upstream error mapping;
Fetch supplies multipart boundaries. The existing strategy runner and delivery
helpers carry JSON/SSE output and keep cancellation, timeout, and queue release
active through stream completion. Request observations contain metadata only,
not prompts, image bytes, or base64 output. Stream read failures emit an OpenAI
SSE `error` envelope, with `timeout_error` for upstream timeouts, instead of
silently ending the stream. Client cancellation does not synthesize an error.

`POST /decisions` and `POST /v1/decisions` are a direct JSON path for the
OpenAI Decisions API. The handler validates the public envelope, resolves the
model, then passes the request through to Copilot `/v1/decisions` for models
advertising that endpoint or translates the supported subset to `/v1/systemone`
for System One models, using the selected target's typed operations with capacity-only
retry. It does not enter `ExecutionStrategy`, the chat
planning pipeline, streaming, or model fallback. See
[Decisions API](decisions-api.md).

`POST /systemone` and `POST /v1/systemone` use the same direct transport but
keep the System One wire shape: `state`, keyed `questions`, and keyed `answers`.
They require the model to advertise `/v1/systemone` and validate the upstream
response without translating it to the Decisions array format.

`POST /responses` and `POST /v1/responses` stay close to passthrough by default. Before dispatch, the handler applies tool-schema normalization and the Responses input policy, then the shared upstream tail that the `/v1/messages` Responses Translation strategy also runs (`shapeResponsesUpstreamPayload()`: optional compaction, `phase` stripping, optional context management, per-model parameter filters, and the output-token floor), then the reasoning-effort clamp. The strategy then stabilizes stream IDs, forwards events, and observes terminal `response.completed`, `response.incomplete`, and `response.failed` events.

The optional "official emulator" state layer still uses Copilot `/responses` for creation while keeping in-memory OpenAI-style state for `previous_response_id`, `conversation`, retrieve, input item listing, delete, and local `input_tokens` estimation. Without emulator mode, those resource and token-count operations are forwarded to Copilot. Emulator state is memory-only and expires by TTL.

For coding-agent clients, the proxy also recognizes a lightweight subagent contract before upstream execution:

- `x-session-id` is accepted as an alias for the root `clientSessionId`
- synthetic `<system-reminder>` blocks that carry `__SUBAGENT_MARKER__{...}` are removed from prompt text before forwarding
- detected subagent traffic is reclassified to `conversation-subagent`, and the upstream initiator is forced to `agent`

That keeps client plugin metadata out of the actual model prompt while preserving the root session identity in Copilot request headers.

## Token Usage

Generation usage is upstream-derived. Translation changes the field names and
cache accounting expected by the client protocol; it does not run
`gpt-tokenizer` to invent response usage. Anthropic responses require a usage
object, so translated paths fill missing upstream counters with zero. Those
zeros are schema completion, not local token estimates.

| Execution Path | Usage behavior | Streaming behavior |
|---|---|---|
| OpenAI Chat Completions route | `OpenAIChatAdapter` preserves upstream OpenAI `usage` while removing CAPI-only response fields | CAPI profiles request usage-bearing streams; chunks remain OpenAI-shaped |
| Messages via Chat Completions | `mapOpenAIUsageToAnthropic()` maps prompt/completion/cache counters | Final usage-only upstream chunks are retained until `message_delta` |
| Messages via Responses | `mapResponsesUsage()` maps input/output/cache-read/cache-write counters | Initial counters come from `response.created`; terminal usage is emitted from `response.completed`/`response.incomplete` in `message_delta` |
| Native Messages | Anthropic `usage` is passed through | Upstream Anthropic events are forwarded |
| Responses route | Responses `usage` is passed through (plus optional emulator response decoration) | Upstream Responses events are forwarded |

`gpt-tokenizer` is used for local estimation by
`POST /v1/messages/count_tokens` and by `POST /responses/input_tokens` only when
the Responses emulator is enabled. Chat Completions generation does not load or
await the tokenizer. In the default mode, the Responses input-token route
forwards to Copilot upstream, whose support must not be assumed for every
account and model. Packaged `selfcheck` still loads every tokenizer chunk as a
runtime compatibility probe. The dependency is declared for development/build
use and remains bundled into the published runtime; it is not installed as a
second runtime dependency. See
[Copilot Token Usage](../research/copilot-token-usage.md) for details.

## Operational Features

### Dashboard and Request Observability

The Dashboard is served at `/dashboard` with four JSON projections under
`/dashboard/api/`. Its route guard checks the available socket peer address,
the request URL hostname, and same-origin `Origin` values for loopback access.

`RuntimeStore` owns a process-local `RequestActivityStore`. The server starts an
activity record for every non-Dashboard request (unknown paths are classified as
`unmatched`), then progressively records
the requested/effective model, model-transform trace, selected strategy,
counted proxy effects, sanitized error summary, lifecycle state, status, and
duration. It retains active requests and a fixed ring of the 256 most recent
completed requests. Request bodies, prompts, tool arguments, headers, and raw
upstream errors are not stored in this projection. Dashboard requests are
excluded so the UI does not observe itself.

The Dashboard also projects model capabilities/routing, configured behavior,
quota state, and the current upstream queue snapshot. All state is process-local
and resets on restart.

### Request Correlation ID

The proxy generates an internal UUID for request and recovery correlation.
The response `x-request-id` echoes the caller's header if provided, otherwise
it uses the internal UUID. Structured recovery logs keep the internal ID and
record a sanitized caller ID separately when available.

### Graceful Shutdown

The server registers `SIGTERM` and `SIGINT` handlers (`src/start.ts`). On signal receipt the shutdown sequence cleans up account resources and token refresh timers, awaits the runtime listener's `close()` to drain in-flight connections, and exits cleanly. The startup banner is printed only after the listener is ready.

### Resource Limits

- **Emulator memory cap** — The responses emulator store (`src/state/responses-emulator-state.ts`) enforces a hard cap of 10,000 total entries across all maps (responses, conversations, conversation heads, input items, deletion flags). When a write would exceed the cap, expired entries are pruned first; if still over capacity, the oldest entry in the largest map is evicted. A background sweep runs every 60 seconds to remove expired entries proactively.
- **Upstream queue depth** — Each account's upstream request queue (`src/targets/upstream-queue.ts`) defaults to 1,000 pending waiters. When that queue is full, new requests that cannot start immediately receive `503 overloaded_error` rather than waiting indefinitely.
