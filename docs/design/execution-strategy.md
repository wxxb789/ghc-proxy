# Execution Strategy Pattern

This document describes the `ExecutionStrategy` pattern, the shared execution
abstraction used by the pipeline-driven generation routes. Small direct routes
such as models, embeddings, usage, token, and Dashboard do not use it.

## The Problem

ghc-proxy needs to handle both streaming and non-streaming responses across multiple execution paths (native messages, responses translation, chat-completions fallback). Each path has different:

- Request body preparation logic
- Upstream endpoint selection
- Response transformation rules
- Streaming chunk translation
- Error handling

Without a shared abstraction, each route handler would duplicate the streaming/non-streaming dispatch, SSE serialization, optional protocol-error conversion, observability notification, and signal cleanup logic.

## The Solution

The `ExecutionStrategy<TResult, TChunk>` interface captures the varying parts, while `runStrategy()` handles the invariant plumbing.

### Interface

```typescript
interface ExecutionStrategy<TResult, TChunk> {
  // Execute the upstream request (returns full response or async stream)
  execute: () => Promise<TResult>

  // Type guard: is this a streaming result?
  isStream: (result: TResult) => result is TResult & AsyncIterable<TChunk>

  // Non-streaming: transform the full response to client format
  translateResult: (result: TResult) => unknown

  // Streaming: transform each chunk to SSE output(s)
  translateStreamChunk: (chunk: TChunk) => SSEOutput | SSEOutput[] | null

  // Optional: emit final SSE events after stream ends
  onStreamDone?: () => SSEOutput | SSEOutput[] | null

  // Optional: emit error SSE events on stream failure
  onStreamError?: (error: unknown) => SSEOutput | SSEOutput[] | null

  // Optional: early termination condition
  shouldBreakStream?: (chunk: TChunk) => boolean
}
```

### Executor

```typescript
async function runStrategy<TResult, TChunk>(
  strategy: ExecutionStrategy<TResult, TChunk>,
  signal: {
    signal: AbortSignal
    clientSignal?: AbortSignal
    cleanup: () => void
  },
  observer?: { onStreamError?: (error: unknown) => void },
): Promise<ExecutionResult>
```

The executor:
1. Calls `strategy.execute()` to get the upstream result
2. If non-streaming: returns `{ kind: 'json', data: strategy.translateResult(result) }`
3. If streaming: iterates the async iterable, translating each chunk via `translateStreamChunk`, yielding `SSEOutput` events via an `AsyncGenerator`
4. On stream completion: calls `onStreamDone()` for any final events
5. On client abort: relies on the linked upstream signal to record the
   cancellation, then does not report a stream failure or synthesize a
   protocol error event
6. On other stream errors: notifies the optional metadata-only observer, then
   calls `onStreamError()` for protocol error events
7. Always calls `signal.cleanup()`, which removes the linked client-abort
   listener

### Key Design Choice: SSEOutput Return Type

Each translation method returns `SSEOutput | SSEOutput[] | null`:

- `null` -- skip (chunk produces no output)
- `SSEOutput` -- single event
- `SSEOutput[]` -- multiple events from one chunk (e.g., Anthropic stream needs `content_block_start` + `content_block_delta` from a single OpenAI delta)

## Strategy Implementations

### Chat Completions Strategy

```text
src/slices/chat-completions/strategy.ts
```

The public Chat Completions path is adapter-backed rather than a raw proxy:

- `OpenAIChatAdapter.toCapiPlan()` normalizes the OpenAI payload through the Conversation model and builds the CAPI execution plan.
- `execute()` calls the selected target's `chatCompletions` operation with the plan payload and normalized request context.
- `translateResult()` calls `OpenAIChatAdapter.fromCapiResponse()` to strip CAPI-only response fields.
- `translateStreamChunk()` preserves SSE metadata and `[DONE]`, while parsed data chunks pass through `OpenAIChatAdapter.serializeStreamChunk()`.

This passthrough-shaped strategy has no `onStreamError()` hook; `runStrategy()`
still notifies request observability for non-client-cancellation failures.

### Messages Strategies

Three strategies in `src/slices/messages/strategies/`. Every registry entry's
`canHandle` delegates to `resolveMessagesStrategyName()`, so the selection
order is defined once and the Dashboard and fallback eligibility read the same
decision:

#### 1. Native Messages (`native-messages.ts`)

Near-passthrough through the target's `messages` operation. The registry
reconciles thinking history, mutually exclusive sampling parameters,
cache-control metadata, and output-token limits before constructing the
strategy. It applies Copilot-specific thinking and output-config sanitizers
only for GitHub Copilot and M365 Loki; M365 SBT shapes its own payload in the
adapter. The strategy then removes the
runtime-only top-level `citations` field and flattens mixed search-result tool
content before forwarding response events with minimal transformation.

Native Messages has no `onStreamError()` hook, so a caught stream failure is
observed but does not synthesize an Anthropic event.

#### 2. Responses API (`responses-api.ts`)

Translates Anthropic Messages ↔ Responses format:

- The registry translates the request via `anthropic-to-responses` and runs the shared upstream tail (`shapeResponsesUpstreamPayload()`); `execute()` calls the target's `responses` operation.
- `translateStreamChunk()` → uses `ResponsesStreamTranslator` to emit Anthropic-format SSE events
- `onStreamDone()` → turns an unterminated stream into a terminal Anthropic error event
- `onStreamError()` → translates caught stream/parser failures into an Anthropic error event
- Terminal Responses events are observed so `response.failed` and EOF without a terminal event are visible in request activity

#### 3. Chat Completions Fallback (`chat-completions.ts`)

Full Anthropic ↔ OpenAI translation:

- The registry normalizes through the adapter and builds the CAPI plan; `execute()` calls the target's `chatCompletions` operation.
- `translateStreamChunk()` → uses `AnthropicStreamTranslator` with per-index transducers
- `onStreamDone()` → emits `message_delta`/`message_stop` and includes final upstream usage when present
- `onStreamError()` → uses the stream translator to emit an Anthropic error event

### Responses Strategy

```text
src/slices/responses/strategy.ts
```

Passes OpenAI Responses format through to the selected target. The route's
`afterTransform()` hook applies tool normalization and the fixed input policy,
validates the model, runs the shared upstream tail
(`shapeResponsesUpstreamPayload()` in `src/core/responses-upstream/upstream.ts`:
compaction, `phase` stripping, context management, per-model parameter filters,
and the output-token floor), and clamps reasoning effort before the strategy
runs. The strategy itself:

- calls the target's `responses` operation;
- stabilizes response/item IDs across streamed events;
- applies optional emulator response decoration and persistence callbacks;
- recognizes `response.completed`, `response.incomplete`, and `response.failed` as terminal events; and
- forwards non-JSON data unchanged rather than inventing a protocol error.

The passthrough strategy has no `onStreamError()` hook. An EOF without a
terminal event is recorded by its callback, and stream exceptions are recorded
by the shared observer.

#### Responses via Chat Completions (`responses-chat-completions`)

When `responsesChatCompletionsFallback` is enabled and the selected model
advertises `/chat/completions` but not `/responses`, the Responses handler
builds a `ResponsesChatRequest` before strategy dispatch. The request contains
the CAPI execution plan, a request-local tool alias map, and any explicit
translation issues. The registry then selects
`responses-chat-completions`:

- `execute()` calls the target's `chatCompletions` operation with the existing
  request context, account routing, queue, timeout, and linked upstream signal;
- `translateResult()` maps one Chat completion into a Responses JSON result;
- `translateStreamChunk()` feeds each Chat chunk to the stateful
  `ChatToResponsesStreamTranslator`, which owns output-item lanes, text/tool
  accumulation, usage, and terminal selection;
- `onStreamDone()` handles `[DONE]`/clean end-of-stream validation, while
  `onStreamError()` emits the Responses protocol error sequence for a Chat
  stream failure.

The bridge is selected before native-only Responses transforms. It reuses
emulator preparation and the existing terminal/decorate callbacks, but it does
not create a second state store or retry a failed Chat request through native
Responses. `runStrategy()` still owns linked-signal cleanup and client
cancellation; cancellation does not synthesize a protocol terminal event.
Malformed chunks, invalid tool arguments, upstream error frames, and EOF before
a finish reason are translated as a Responses `error` plus one
`response.failed` event. A bridge response ID is proxy-generated and stable
within the translated response; it is not proof of a remotely retrievable
Responses resource.

## Pipeline Runner: `runPipeline()`

Route handlers used to orchestrate parsing, model transformation, strategy
selection, and error recovery inline. The `runPipeline()` function
(`src/pipeline/runner.ts`) extracts that repeated lifecycle into a generic
orchestrator.

### Signature

```typescript
async function runPipeline<TPayload extends ModelPayload, TStrategyCtx>(
  params: PipelineParams,
  config: PipelineConfig<TPayload, TStrategyCtx>,
): Promise<PipelineResult>
```

The two type parameters let each route keep its own payload and strategy context types while sharing the same lifecycle.

### Lifecycle

`runPipeline` executes the Ingest -> Transform -> Dispatch stages in order:

1. **Ingest** -- calls the slice's `parse(body, headers)` callback, producing a validated `payload` and `RequestMeta`.
2. **afterIngest hook** (optional) -- runs immediately after parsing and must return the payload that continues through the pipeline. Routes use it for debug/header processing or to replace the payload (the Responses emulator supplies its expanded upstream payload here).
3. **Transform** -- calls `resolveRequestModel()`, which applies the model rewrite, the slice's optional `modelPolicy(payload, meta)`, and the cached-model lookup, updating `payload.model` and building a `ModelMappingInfo` trace for request logging. Messages supplies compact small-model routing; Chat and Responses omit this callback.
4. **afterTransform hook** (optional) -- runs after model transformation. Chat applies output-token default/rename handling without local prompt tokenization; Responses applies its tool/input policies and the shared upstream tail.
5. **Dispatch** -- uses the request's existing `RouteTarget`, creates the linked upstream signal and `TargetCallContext`, and calls `buildStrategyContext()`. It executes the supplied strategy (Chat) or selects one from the slice's registry (Messages and Responses). The slice's optional `strategyEffect()` supplies the effect ID. Source observability is recorded immediately; fallback-attempt mapping, strategy, and effects are deferred until that attempt becomes authoritative.

`runPipeline()` also owns the only overload-fallback branch. When fallback is possible, it preserves pristine post-ingest input before the source attempt. After a terminal source-model `529` (or a pre-existing local source cooldown), it looks up one exact `overloadFallbacks` target, checks that it is distinct and advertised, and asks the endpoint's `checkFallbackTarget()` whether that model can serve the pristine payload. Preparation runs again on that payload, using the fallback model for `afterTransform()`, strategy-context construction, and strategy dispatch. The fallback stays on the same account's route target, receives no new retry allowance, and cannot trigger another fallback.

Fallback preflight and pre-fetch failures preserve the source `529` and its
model/strategy observability. Once target fetch begins, the fallback attempt
becomes authoritative and commits its model mapping, selected strategy, and
effects exactly once, including when the target later fails. Effects emitted
while preparing or executing the fallback are buffered per request until that
fetch boundary; a pre-fetch failure discards the buffer instead of attaching
target-only transforms to the source result. A successful result rewrites known
model identity fields in JSON or SSE to the actual target and appends
`OVERLOAD_FALLBACK` to the access-log trace. Responses emulator persistence
therefore records the served target, not the failed source.

The replay boundary is earlier than delivery: once `strategy.execute()` obtains an upstream `Response`, the queue has committed the request. `runStrategy()` may later translate JSON, iterate a stream, or emit a protocol error, but a body failure or stream failure before the first client event never re-enters retry or fallback. Caller cancellation and normal upstream timeout cleanup remain active during delivery; the recovery deadline covers only pre-`Response` work.

### Configuration

`PipelineConfig` requires exactly one of `strategy` (a named executor) or
`strategyRegistry` (selection by model and context). In addition to the
parser and strategy context builder, slices may supply `modelPolicy`,
`afterIngest`, `afterTransform`, and `strategyEffect`. The optional
`preservePristineWhen()` predicate lets a slice request pristine input for
overload recovery when its strategy may rewrite the effective source model
even though the base model has no matching fallback rule.

`afterIngest()` must return the payload that flows into transform and dispatch.
A side-effect-only hook returns `ctx.payload`; the Responses emulator can return
a replacement payload. Accidentally returning nothing is a type error.

`checkFallbackTarget` is the endpoint's overload-fallback eligibility rule. It
receives the pristine post-`afterIngest` payload and the advertised target and
returns `{ ok: true }` or `{ ok: false, reason }`; the reason becomes the
`fallback` recovery-event decision. Each endpoint keeps its rule beside its
handler (`src/slices/<endpoint>/fallback-eligibility.ts`) and derives the
request's tool, parallel-tool, streaming, vision, reasoning, and thinking needs
from its own payload shape; `src/pipeline/fallback-eligibility.ts` matches those
needs against advertised capabilities. Structured output and endpoint support
reuse the endpoint's own strategy decision: Messages asks
`resolveMessagesStrategyName()` and rejects a format that would land on Chat
Completions Fallback, and Responses asks `resolveResponsesStrategyName()` and
exempts JSON mode on the Chat bridge. The runner keeps no protocol-specific
eligibility knowledge.

`buildStrategyContext()` receives the parsed payload and metadata, headers,
selected model, stable route target, per-call context, and linked signal. It
also receives the full mutable `ModelMappingInfo` and shared
`UpstreamRecoveryRecord`, not a standalone `requestId`. Route contexts commonly
project `recovery.requestId` for metadata-only stream observation while retaining
`modelMapping` so adapter-level model resolution can append a trace step. The
observability projection does not receive request content.

### Route Handler Integration

- The [Messages handler](../../src/slices/messages/handler.ts) parses the
  Anthropic request, normalizes the beta header in `afterIngest()`, supplies
  compact routing as `modelPolicy`, and uses the Messages strategy registry.
- The [Chat Completions handler](../../src/slices/chat-completions/handler.ts)
  supplies a single strategy. Its `afterTransform()` hook defaults `max_tokens`
  from model limits and applies the per-model rename to `max_completion_tokens`.
  It does not count prompt tokens locally.
- The [Responses handler](../../src/slices/responses/handler.ts) uses
  `afterIngest()` to prepare emulator input and `afterTransform()` to prepare
  the Chat bridge or apply the native tool/input policies and shared upstream
  shaping. When storing, `buildStrategyContext()` captures each attempt's
  final transformed input and sets the decoration and terminal callbacks.
  Streaming and JSON results share those callbacks, so a successful fallback
  stores the input and model actually dispatched.

## Benefits

1. **DRY streaming logic** -- SSE iteration, optional error-event hooks, observer notification, and signal cleanup written once
2. **Testable strategies** -- Each strategy can be tested by calling its methods directly
3. **Explicit error scope** -- Translated paths opt into protocol-level error events; passthrough paths retain upstream behavior while shared observability still records failures
4. **Easy to add new paths** -- Implement the interface and pass it to `runStrategy()`
5. **DRY pipeline orchestration** -- `runPipeline()` eliminates repeated Ingest/Transform/Dispatch boilerplate across route handlers
