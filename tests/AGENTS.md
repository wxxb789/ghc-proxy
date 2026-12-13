# tests/AGENTS.md

Test-runner conventions and helper inventory for the `tests/` directory.
For project-wide rules see the root `AGENTS.md`.

## Runner

Bun's built-in test runner (`bun:test`). Place new tests in this directory
as `*.test.ts` and use the `describe` / `test` / `expect` pattern. Dashboard
UI tests are the exception; see [Dashboard UI tests](#dashboard-ui-tests-ui).

```bash
bun test                          # All tests
bun test tests/validation.test.ts # Single file
bun test tests/contract-smoke.test.ts # Publish gate for public schema compatibility
bun run test:coverage             # Split suite + coverage; enforces the src/ lcov gate
```

`tests/contract-smoke.test.ts` is the **publish gate** for public schema
compatibility — if it fails, the package must not ship.

## Dashboard UI tests (`ui/`)

Dashboard UI tests live beside their sources as `ui/src/**/*.test.ts` and run
with Vitest + jsdom (`@testing-library/svelte`), not `bun:test`:

```bash
bun run test:ui                   # vitest run --root ui
```

`bunfig.toml` sets `[test] root = "tests"`, so `bun test` collects only this
directory and never picks up the Vitest files. Server-side Dashboard behavior
(route serving, CSP, the wire contract in
`tests/dashboard-contract.test.ts`) stays here under `bun test`.

UI helpers live in `ui/src/test/`:

| File | Exports |
|------|---------|
| `setup.ts` | Vitest setup: `jest-dom` matchers plus jsdom shims for `Element.animate` and modal `<dialog>` |
| `fake-fetch.ts` | `createFakeFetch(routes)` — injected `fetch` with a request log (`log`, `calls()`, `count()`, `clear()`), routes keyed `'METHOD /path'` or bare GET path, unrouted requests answer 404, and `hold(key)` defers a response until released; `jsonError(status, message)` |
| `fixtures.ts` | Contract-typed payload factories (`overview()`, `accountsRouting()`, `accountsLegacy()`, `m365Ready()`, `m365Absent()`, `model()`, `models()`, `behavior()`, `request()`, `requests()`, `refreshResult()`, …) and `dashboardRoutes(overrides)`, a complete default route table |
| `fixtures-accounts.ts` | Accounts view harness: `renderAccounts(routes)`, `resetAccountsState()`, `spyLocation(href)` (records whether Live and the auth timer stopped before `replace`), `routingSummary()`, `authSession()` |

Fixtures type their payloads with `import type` from `@contract`
(`src/routes/dashboard/contract.ts`), so a contract change fails the UI type
check instead of drifting silently.

## Helper inventory (`tests/helpers.ts`)

| Group | Exports |
|-------|---------|
| Model builders | `buildModel()`, `buildGptModel()`, `buildVisionModel()`, `buildModelsResponse()`, `buildResponsesResult()` |
| App factory | `createApp()` — assembles selected real API route plugins under `/v1`; it is not the full production server. The selector includes `messages`, `responses`, `completions`, `embeddings`, `models`, `decisions`, and `all` |
| Mock factories | `mockNonStreamingResponse()`, `mockStreamingResponse()`, `mockResponses()`, `mockMessages()`, `mockEmbeddings()`, `mockChatCompletions()`, `mockSystemOne()`, `mockGetResponse()`, `mockGetResponseInputItems()`, `mockCreateResponseInputTokens()`, `mockDeleteResponse()`, `mockEmulatorCreateResponses()` |
| SSE utilities | `parseSse()` |
| State isolation | `saveStateSnapshot()`, `restoreStateSnapshot()`, `setupDefaultTestState()` |
| Config isolation | `clearConfig()` — clears only the in-memory cached config object |
| Assertions | `expectCacheCheckpoints()` |

### Domain test helpers (`tests/helpers/`)

Shared domain-specific harnesses and fixture builders live under `tests/helpers/`
so multi-file suites share lifecycle isolation without duplicating setup.
Single-suite harnesses that install process-wide `mock.module()` stubs (such as
`tests/_token-migration-harness.ts`, exporting `createTokenMigrationHarness()`)
stay colocated beside their isolated test file instead of under `tests/helpers/`.

| File | Exports |
|------|---------|
| `tests/helpers/route-harness.ts` | `useRouteTestHarness()` (state/config/prototype snapshot + restore), `postJson()`, `getJson()`, `cacheModels()`, `buildModelWithEndpoints()`, `buildAnthropicReply()`, `buildChatReply()`, `buildCompletedResponse()` |
| `tests/helpers/upstream-transport.ts` | `createDeterministicQueue()`, `createTestCopilotClient()`, `createAbortableErrorStream()` |
| `tests/helpers/pipeline-internals.ts` | `usePipelineTestHarness()`, `observeRequest()`, `makeSingleRegistry()`, `makeParams()`, `makeConfig()`, `makeOverloadError()`, `acceptFallbackTarget()` |
| `tests/helpers/account-manager.ts` | `DEFAULT_DEVICE_AUTH`, `buildAccountRuntime()`, `buildInitialAccountState()`, `buildBootstrapAccountState()`, `buildAccountManagerDeps()`, `buildAccountProfilePaths()`, `createPersistedAccountFixture()`, `useAccountRuntimeReset()`, `useCachedConfigIsolation()` |
| `tests/helpers/responses-chat-bridge.ts` | `useResponsesBridgeHarness()`, `enableResponsesBridge()`, `cacheChatOnlyModel()`, `cacheNativeResponsesModel()`, `textChatResponse()`, `toolChatResponse()`, `chatStreamChunk()`, `postBridge()`, `decodeBridgeSse()`, `bridgeTerminalEvents()` |

## Conventions

- **Use typed fixture arrays for parameterized cases** (`test.each` or a
  loop over a typed array of `{ name, input, expected }`). One `test` block
  per case keeps failures localized.
- **Use the right isolation seam.** `saveStateSnapshot()` covers selected
  `AuthStore` fields, model cache state, and `runtimeStore.dumpFailedPayloads`;
  restore also resets the rate limiter and Responses emulator. It does not
  snapshot cached config, request/effect observations, Dashboard caches,
  upstream-queue configuration, globals, or prototype patches. Reset those
  explicitly in the owning test.
- **Treat config separately.** `setupDefaultTestState()` establishes common
  auth/model state but does not clear config or runtime observations.
  `clearConfig()` mutates only `getCachedConfig()` in memory; it neither
  snapshots prior values nor removes a config file. Clone and restore cached
  config when a test must preserve the surrounding process state.
- **Choose the server fixture deliberately.** `createApp()` mounts selected API
  plugins under `/v1` and omits production global hooks, root aliases, health,
  Dashboard, token, and usage routes. Use `createServer()` when those surfaces
  or request lifecycle hooks are under test.
- **Don't mock what you can use real.** Prefer `createApp()` over hand-rolled
  Elysia wiring; prefer the SSE parsing helpers over inline string splits.
- **Intercepting upstream calls.** There are two seams, and which one you use
  depends on what you're testing:
  - *Transport concerns* (headers, retries, base URL, error mapping) —
    construct a client directly with an injected fetch:
    `new CopilotClient(auth, config, { fetch })`. See
    `upstream-transport.test.ts` and `clients-auth.test.ts`.
  - *Routing and translation* — assign to `CopilotClient.prototype.*` and
    restore it in `afterEach`, which is how the route tests reach a client
    built deep inside the request path.

  The handlers that bypass `runPipeline` (`handleEmbeddingsCore`,
  `handleModelsCore`, `handleDecisionsCore`, and the `/responses/{id}` resource
  handlers) also take an optional `client`, so a new test can inject one instead
  of patching the prototype. Prefer that when calling those handlers directly.
- **Bun-native APIs are fine here.** Unlike `src/`, the test runtime is
  always Bun.
- **No fixture files larger than ~5KB inline.** Move large captured payloads
  to `tests/fixtures/` and import them.

## When to add a test

- Every new route gets at least one test covering the happy path.
- Every translation policy change (`exact` ↔ `lossy` ↔ `unsupported`) gets
  a test asserting the new behavior, including the 400 path when
  `unsupported`.
- Every new strategy gets a test verifying it's reachable through the
  `StrategyRegistry`.
- Bug fixes get a regression test that fails before the fix.
