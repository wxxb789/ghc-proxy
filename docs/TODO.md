# TODO

Tracked items for future work. Items are roughly ordered by priority.

## Known Defects

- [x] **`reasoning.effort: none` leaks to models that reject it (`/responses`)**
  - `grok-4.5` advertises `['low', 'medium', 'high']` and returned `400 This model does not support 'reasoning_effort' value 'none'` (verified through the proxy 2026-08-04).
  - Fixed 2026-12-07 with an evidence-backed per-model reject list (`MODEL_REJECTED_UNRANKED_EFFORTS`): a listed value is rewritten to the lowest advertised ranked level with a warning. The rule is shared by `clampResponsesReasoningEffort` (`/responses`) and `clampResponsesEffort` (Anthropic-to-Responses), and an entry retires itself once the model advertises the value.
  - Metadata alone could not drive this: `gpt-5.3-codex` advertises no `none` and accepts it, so a "not advertised ⇒ reject" rule would regress it. Evidence: `docs/research/grok-4.5-schema.md`, `docs/research/sampling-parameters.md`; convention amended in `docs/solutions/conventions/upstream-types-are-not-contract-evidence.md`.

- [x] **Upstream request queues of removed or replaced route targets are never released**
  - `src/clients/factory.ts` keys queues by runtime in a `WeakMap` (`accountQueues`) but also adds every queue to a strong module-level `Set` (`upstreamRequestQueues`), kept only so `configureUpstreamRequestQueue()` can broadcast option changes. The `Set` defeats the `WeakMap`: a runtime removed or replaced by an account mutation (for example `configureM365Target` with a changed runtime) keeps its queue alive for the process lifetime.
  - Reproduced 2026-11-08 with a scratch test during the architecture review. Impact is bounded: one queue per admin mutation, and the only production `configureUpstreamRequestQueue()` call (`src/start.ts`) runs at startup before any queue exists.
  - Local fix candidates: build each queue from the current options and track queues weakly, or release a runtime's queue when the account mutation disposes the runtime.

- [x] **Dashboard reports Messages structured output for models that reject `output_config`**
  - `canServeMessagesOutputFormat()` (`src/routes/messages/strategy-registry.ts`) asked the Messages strategy decision, but `canUseNativeMessages` did not check `modelCache.supportsOutputConfig()`. For `MODELS_REJECTING_OUTPUT_CONFIG` models (`claude-sonnet-4.5`, `claude-haiku-4.5`) that advertise `/v1/messages` and `structured_outputs`, `sanitizeOutputConfig` (`src/transform/sanitize.ts`) deletes the whole `output_config`, format included, while the Dashboard showed structured output as available.
  - Fixed 2026-12-07: `canUseNativeMessages` now requires `supportsOutputConfig` whenever a format is present, so such a request routes to Responses when possible and otherwise fails explicitly with `unsupported_output_config_format` instead of being silently unconstrained. The Dashboard projection follows the same predicate.
  - The deny list itself is from the 2026-03-14 `output-config` probe, while the 2026-07-26 `output-format` probe saw both models return 200 for a bare format. Real model metadata currently reports `structured_outputs: false` for them, so the routing gate is a consistency guard rather than a load-bearing rule. Re-probe and probably retire the list; see the item below.

- [x] **Device auth accepts the reserved account name `m365`**
  - `AccountManager.startAccountAuthentication` does not reject `m365`; only `writeNewGitHubCredential` (`src/lib/credentials.ts`) refuses it at persist time. With a persistence double that writes no credential, a GitHub runtime ends up under the M365 kind. Validation gap, found 2026-11-09.
  - Fixed 2026-12-09: `startAccountAuthentication` rejects the exact reserved name with a `409` `AccountManagementError` after parsing the name and before reserving a session or starting device auth. The check matches `compileAccountRouting` and `writeNewGitHubCredential`, which compare the same exact string; other spellings remain distinct account names.

## Upstream Probe Refresh

- [ ] **Probe Copilot upstream acceptance of Claude Code's advisor turn**
  - The proxy now accepts and forwards `tool_addition` / `tool_removal` system blocks and the `advisor_20260301` tool entry (see `docs/solutions/integration-issues/claude-code-advisor-mid-conversation-tool-blocks.md`).
  - What is unprobed: whether Copilot's `/v1/messages` accepts a mid-conversation `tool_addition` block, and whether it can run the advisor server tool. Either may return a 400 that Claude Code then retries without.
  - Probe with `/advisor opus` in Claude Code against the native path, capture the upstream response and whether the advisor actually consults; update the solution doc and this item.

- [ ] **Re-probe `MODELS_REJECTING_OUTPUT_CONFIG`**
  - `scripts/probes/messages/output-config.ts` (2026-03-14) lists `claude-sonnet-4.5` and `claude-haiku-4.5` as rejecting the whole `output_config` field, but `scripts/probes/messages/output-format.ts` (2026-07-26) got 200 from both for a bare `output_config.format`. The two probes disagree.
  - Real model records now report `structured_outputs: false` for both, so no current route depends on the list for formats; effort-only payloads still have `output_config` deleted.
  - Re-run both probes and either retire the list or date-stamp why it still applies.

- [ ] **Re-probe `/responses` + `/chat/completions` (gpt/gemini) upstream surface**
  - The 2026-07-25 refresh covered only the Claude `/v1/messages` surface (models, output_config/effort, cache threshold, official tools). The `/responses` and gpt/gemini rows in `docs/design/model-routing.md` "Model Endpoint Map" are still the 2026-06-17 baseline and may be stale.
  - These models now have partial, topic-specific probe coverage, but not one comprehensive surface refresh: `gpt-5.6-terra` / `-sol` / `-luna` (prompt caching, sampling, web search), `gemini-3.6-flash` (Gemini capability probes), and `mai-code-1-flash-picker` (web-search acceptance). `trajectory-compaction` still lacks a usable baseline.
  - Re-run sequentially (shared rate-limited upstream, burns real quota): `scripts/probes/responses-resilience.ts`, `scripts/probes/tool-support.ts` (responses models), `scripts/matrix/live-compat-matrix.ts` as needed.
  - Confirm June-17 `/responses` findings still hold: `store:true` → 400 (ZDR org), `previous_response_id` → 400, encrypted_content round-trip, gemini-3.1-pro-preview cache-miss.
  - Update the endpoint map + `docs/messages-routing-and-translation.md` and refresh the `project-copilot-upstream-status` memory snapshot.

## Best Practices Improvements

### High Priority

- [x] **Add test coverage reporting**
  - Done 2026-12-09: `bun run test:coverage` runs the split suite with `--coverage`; `bunfig.toml` emits text plus `coverage/lcov.info` and excludes `tests/` and `scripts/`. `scripts/check-coverage.ts` gates the CI `test` job, which uploads `coverage/lcov.info` as the `coverage` artifact.
  - The gate reads lcov totals for `src/` and requires 85% lines and 90% functions. Bun's own `coverageThreshold` fails the run when any file is below the threshold (including 0% modules), so it cannot express this aggregate gate.
  - Baseline on `HEAD`: 86.88% lines / 92.45% functions across `src/`; after this change: 87.17% / 92.49%.

### Medium Priority

- [x] **Expand test coverage for under-tested modules**
  - Done 2026-12-09: dedicated suites cover `RateLimiter` (reject, reset, wait-mode slot claiming, concurrent waiters), the request-guard macro (`guarded` on/off and the wait path), VS Code version discovery through `createVSCodeVersionResolver` (remote precedence, command and package fallbacks, Windows install roots, bundled fallback), and `throwUpstreamError` body parsing.
  - `RateLimiter` takes its wait function as an injectable constructor argument (defaulting to `sleep`), so the concurrency test is timer-free.
  - Line coverage: `src/state/rate-limiter.ts` 78.12% → 100%, `src/routes/middleware/request-guard.ts` 90.91% → 100%, `src/clients/vscode-client.ts` 54.81% → 99.12%.

- [x] **Reduce route registration duplication in `src/server.ts`**
  - Done 2026-12-09: `useSharedApiRoutes` holds the single registration chain for the seven aliased API route groups; the root app and the `/v1` group both mount it. `/v1/messages`, `/token`, `/usage`, `/health`, and `/` keep their existing placement.

- [x] **Refine `lint-staged` rules**
  - Done 2026-12-09: the pre-commit hook lints `*.{js,mjs,cjs,ts,svelte,json,jsonc,md,yml,yaml,toml}` instead of `*`, so assets and other unstyled file types no longer start ESLint.

### Low Priority

- [x] **Handle bare `catch` blocks in error parsing**
  - Done 2026-12-09: `throwUpstreamError` separates body reading from JSON parsing; a read failure and a parse failure each log at debug with the upstream status, URL, failure reason, and a bounded body preview. The fallback message and `Retry-After` behavior are unchanged.
  - `tests/upstream-error-parsing.test.ts` pins the structured, unparseable, and unreadable body paths.

## Research

- [ ] **Remove `gpt-tokenizer` after a compatible counting replacement is proven**
  - First milestone complete: Chat Completions no longer tokenizes requests for diagnostic logging, and `gpt-tokenizer` is a dev dependency rather than a separately installed runtime dependency.
  - Current retained usage: `src/lib/tokenizer.ts` supplies Anthropic `count_tokens`, Responses official-emulator `input_tokens`, and packaged selfcheck probes.
  - The published bundle still includes lazy-loaded `o200k_base`, `cl100k_base`, `p50k_base`, `p50k_edit`, and `r50k_base` encodings, plus model-specific constants for tool/message token calculation.
  - The September 6, 2026 raw capability gate failed: the default account returned `404` for `gpt-5.5` `/responses/input_tokens`, and `claude-sonnet-5` was absent from its model inventory. Retain the local estimators until every required model and count surface has a verified replacement.
  - Evaluation 2026-12-09 (no replacement adopted): the built `dist/` tokenizer payload is 4,790,694 bytes raw (`o200k_base` 2,432,629; `cl100k_base` 1,160,513; `p50k_base` 575,306 + 1,279; `r50k_base` 576,016; `p50k_edit` 1,345; shared `GptEncoding` core 43,606), within 21 bytes of the September 5 baseline.
  - `js-tiktoken@1.0.21` ranks for the same five encodings total 5,053,381 bytes (5,066,131 with its core), 5.7% above the current payload; reusing its byte-identical `p50k_base` ranks for the duplicated `p50k_edit` file only reaches 4,520,266 (-5.6%), which is not meaningfully lighter. It also diverges from `gpt-tokenizer` on U+FEFF: over 518 texts (504 repo files plus Unicode/JSON cases) it matched every `p50k_base`/`p50k_edit`/`r50k_base` token but one text each for `o200k_base` and `cl100k_base`; for `'\uFEFF'` `gpt-tokenizer` yields `o200k_base` `[5416,123]` and `cl100k_base` `[171,3299]`, where `js-tiktoken` yields `[5574]` and `[3305]` under both Bun and Node.
  - `@dqbd/tiktoken@1.0.22` ships a 5,593,287-byte WASM blob plus a 17 MB encoder directory and requires async initialization; `gpt-tokenizer@4.1.2` rank payloads are larger than 3.4.0's (4,740,580 vs 4,330,829 bytes across the four rank files). Keep `gpt-tokenizer` 3.4.0 with the existing lazy `encoding/*` subpath imports; only the upstream count-probe gate above can retire it.

- [x] **Evaluate a discriminated `AnthropicDocumentSource` union for `AnthropicDocumentBlock.source`**
  - Verified 2026-12-09 against the Messages API `DocumentBlockParam`: source variants are `base64` (`application/pdf`), `text` (`text/plain`), `content` (string or `text`/`image` parts), `url`, and `file`. The block also carries `cache_control`/`citations`/`context`/`title`, none of which `AnthropicDocumentBlock` models.
  - Implemented the five-variant `AnthropicDocumentSource` union; `formatDocumentBlock`, `documentSourceRef`, and `describeDocumentBlock` narrow on the variant instead of probing `Record<string, unknown>` fields. `content` sources with a string payload now inline their text (previously a bare `[document]`).
  - Ingest validation deliberately keeps `source: jsonObjectSchema`, so a source variant newer than this union still parses and degrades to a placeholder instead of returning 400. `@ts-expect-error` cases pin unknown variants and wrong base64 media types as non-representable; `tests/validation.test.ts` pins the forward-compat ingest path.

## Dead-Code Candidates

Recorded during other work; revalidate before removing.

- [x] **`POST /dashboard/api/m365/remove` has no client**
  - Handler: `src/routes/dashboard/route.ts` (`.post('/dashboard/api/m365/remove', …)`), calling `AccountManager.removeM365Target()`.
  - Neither the pre-Svelte Dashboard (`src/routes/dashboard/assets.ts` at `e4551e7`) nor the Svelte UI in `ui/` calls it; the Svelte UI removes the M365 target through `DELETE /dashboard/api/accounts/m365`. No test called the route; the README route table was its only other reference.
  - Removed 2026-12-09: the route and its `DashboardAccountManagement.removeM365Target` member are gone, and the README table no longer lists it. `AccountManager.removeM365Target()` still backs `removeAccount('m365')`.

- [x] **`RequestMeta.sessionId` is written but never read**
  - Written by `src/ingest/anthropic-messages.ts`, `src/ingest/openai-chat.ts`, and `src/ingest/responses.ts`; declared in `src/ingest/types.ts`. No reader in `src/`, `tests/`, `scripts/`, or `ui/` (verified 2026-11-08). The same value stays available as `requestContext.clientSessionId`.
  - Removed 2026-12-09: the field and its three writers are gone; `requestContext.clientSessionId` is the only carrier.

- [x] **`IngestedRequest.protocol` is written but never read**
  - Written at `src/ingest/registry.ts` (`protocol: id`); the only caller of `ProtocolRegistry.ingest()` (`src/pipeline/runner.ts`) reads `meta` and `payload` and branches on `config.protocol`. `ProtocolId` itself stays in use.
  - Removed 2026-12-09: `ProtocolRegistry.ingest()` returns payload and meta only; `ProtocolId` still types `PipelineConfig.protocol`.

- [x] **`RESPONSES_INPUT_POLICY` negated guards are unreachable**
  - Both flags in `src/transform/responses-input.ts` are `as const` `true`, so the `!RESPONSES_INPUT_POLICY.filtersUnresolvableItems` and `!RESPONSES_INPUT_POLICY.rejectsRemoteImageUrls` early returns in `src/routes/responses/handler.ts` never fire. The flags are still read for display by the Dashboard behavior contract (`src/routes/dashboard/handler.ts`, `contract.ts`, `ui/src/views/behavior/rows.ts`), so removal must keep or redesign that projection; only the negated halves of the guards are dead.
  - Removed 2026-12-09: both negated halves are gone from `src/routes/responses/handler.ts`; the flags stay exported because the Dashboard behavior contract still projects them.

- [x] **Identity `upstream → kind` ternaries in the Dashboard**
  - `upstream === 'm365' ? 'm365' : 'github'` in `src/routes/dashboard/handler.ts` (`upstreamOf`) and `src/routes/dashboard/m365.ts` returns its input, because `AuthStore.upstream` is already the `TargetKind` union (`src/state/auth.ts`, `src/lib/account-routing.ts`). Read `runtime.auth.upstream` directly.
  - Removed 2026-12-09: `getDashboardModelCatalog` and the M365 routing rows read `runtime.auth.upstream` directly.

- [x] **Over-exported symbols reported by `knip`**
  - `M365_ANTHROPIC_VERSION` and `M365_API_VERSION` (`src/clients/m365-upstream.ts`) are used only in their own file; the `ConfigStore` and `RuntimeStore` class exports are unused outside their singletons. Dropping `export` is enough.
  - Removed 2026-12-09: the four symbols lost their `export` keyword; `knip` no longer lists them.

- [x] **`runWithAccountRuntime` wrappers around `initializeM365Target` are redundant**
  - Since `acquireM365Credential()` writes to the runtime it is given and the client receives its runtime explicitly, `initializeM365Target(runtime)` no longer reads the ambient request runtime (`fetchM365Models` takes the token and endpoint as arguments). The wrappers in `AccountManager.registerM365Target` / `configureM365Target` warm-up (`src/accounts/manager.ts`) and in the M365 startup path (`src/start.ts`) can likely be dropped; revalidate that nothing else under them reads `getCurrentAccountRuntime()` first.
  - Removed 2026-12-09: both warm-ups and the `start.ts` routing loop call `initializeM365Target(runtime)` directly, matching the M365-only startup path. `acquireM365Credential`, `markM365Unavailable`, `setTargetAvailability`, and `fetchM365Models` take their runtime or explicit arguments and never read the ambient runtime.

- [x] **`TargetRuntimeOptions.mscAuthExe` / `mscAuthUpn` have no production caller**
  - Since `createTargetRuntime` falls back to `auth` fields and defaults the UPN from config (`src/accounts/target-runtime.ts`), no `src/` caller passes these two options; only `tests/m365-endpoints.test.ts`, `tests/msc-auth.test.ts`, and `tests/target-runtime.test.ts` do. Dropping them means passing the values through `auth` in those tests.
  - Removed 2026-12-09: the two options are gone; the tests pass `auth: { mscAuthExe }` instead, and `mscAuthUpn` resolves from `auth` or the saved config.
