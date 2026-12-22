# Documentation

## Design

Architecture and design documentation for ghc-proxy.

See [docs/design/](design/README.md) for the full index. Key documents:

- [Architecture Overview](design/architecture-overview.md) -- High-level system architecture, request flow, and design principles
- [Module Structure](design/module-structure.md) -- Source code organization
- [Translation Pipeline](design/translation-pipeline.md) -- Protocol translation (Anthropic <-> OpenAI, Anthropic <-> Responses)
- [Execution Strategy](design/execution-strategy.md) -- The `ExecutionStrategy` pattern
- [Decisions API](design/decisions-api.md) -- Native Decisions passthrough, System One translation, and admission rules
- [Model Routing](design/model-routing.md) -- Model resolution and execution path selection
- [Streaming](design/streaming.md) -- SSE streaming architecture and error recovery
- [Error Handling](design/error-handling.md) -- Error classification and translation policy
- [Upstream Request Queue](design/upstream-request-queue.md) -- Global Copilot back-pressure, 429 retry, and stream-aware queue ownership
- [State and Configuration](design/state-and-config.md) -- Global state, config file, CLI flags
- [M365 Upstream](design/m365-upstream.md) -- Optional `--upstream m365` provider, WAM auth, Loki/SBT adapters, and loopback boundary
- [Dashboard Observability](design/dashboard-observability.md) -- Read-only runtime projection, lifecycle storage, local-access guard, and Dashboard API routes

## Research

Investigation notes and findings from upstream API behavior analysis. Treat each result as a boundary-, model-, payload-, and date-scoped snapshot rather than a permanent capability guarantee; use the document's recorded date and rerun its probe when freshness matters.

| Document | Description |
|----------|-------------|
| [Copilot Token Usage](research/copilot-token-usage.md) | How Copilot returns token usage across all API paths |
| [M365 Reliability Analysis Handoff](research/m365-reliability-analysis-handoff.md) | Task-level verification, endpoint discovery questions, semantic fidelity, and prioritized research conclusions; not an implementation plan |
| [Builtin Tool Support](research/builtin-tool-support.md) | Which builtin tools actually run, per model family and boundary |
| [claude-5 Tool Schemas](research/claude-5-tool-schemas.md) | Whether opus-5/sonnet-5 tool gating follows the type tag or the tool name, per schema |
| [Responses Web Search](research/responses-web-search.md) | Whether `/responses` supports built-in web search, and whether it actually searches |
| [grok-4.5 Request Schema](research/grok-4.5-schema.md) | Accepted and rejected `/responses` fields for the one xAI model |
| [xAI API vs GHC Upstream](research/xai-api-capability-matrix-2026-08-14.md) | Native xAI API baseline and live `grok-4.5` capability matrix on Copilot upstream |
| [Gemini Web Search and API Schemas](research/gemini-web-search-and-api-schema-2026-08-14.md) | Whether GHC Gemini models expose built-in search or Google-native, Responses, and Anthropic schemas |
| [Competitive Analysis: LiteLLM](research/competitive-analysis-litellm.md) | LiteLLM proxy comparison and feature gap analysis |
| [Environment Variables](research/environment-variables.md) | Environment variable reference and configuration |

## Reference

| Document | Description |
|----------|-------------|
| [Anthropic Translation Matrix](anthropic-translation-matrix.md) | Field-level translation compatibility for the chat-completions fallback |
| [Messages Routing and Translation](messages-routing-and-translation.md) | Per-model routing decision logic and Responses API compatibility |
| [Responses Stream Compatibility](responses-stream-compatibility.md) | Streaming identity normalization contract for the `/v1/responses` passthrough path |
| [Responses Upstream Notes](responses-upstream-notes.md) | Live upstream compatibility observations and input sanitization policies |
| [Agent Reference](agent-reference.md) | Adding routes, CI job topology, and release automation for coding agents |

## Testing Notes

- `bun test` is part of the publish gate and includes the public API smoke suite in `tests/contract-smoke.test.ts`.
- Use route-specific tests such as `tests/embeddings.test.ts` for proxy-side normalization that should not regress.
- `bun run test:coverage` runs the full Bun suite with `--coverage --isolate=modules --parallel` (Bun 1.5 per-file module isolation keeps `mock.module()` suites such as `tests/token-file-removal.test.ts` and `tests/token-refresh-retry.test.ts` isolated in a single run) and enforces the `src/` coverage gate via `scripts/check-coverage.ts`.

## Project Planning

| Document | Description |
|----------|-------------|
| [TODO](TODO.md) | Tracked future-work items (best-practice improvements and research questions) |
