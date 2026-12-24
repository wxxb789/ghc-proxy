# M365 Upstream

The M365 route target uses a Microsoft work account through Windows Web Account
Manager (WAM). It can run beside GitHub targets or alone with
`start --upstream m365`. It does not use GitHub credentials. Each M365 account
runtime owns its selected Loki or SBT adapter and an isolated upstream queue.

## Provider configuration

Create `~/.local/share/ghc-proxy/provider-config.json` with the HTTPS gateway
and Entra settings supplied by the gateway operator. The following values
are examples, not working credentials or endpoints:

```json
{
  "m365": {
    "defaultEndpoint": "https://gateway.example.test/api/v1/llmapi",
    "endpoints": [
      {
        "endpoint": "https://gateway.example.test/api/v1/llmapi",
        "protocol": "loki",
        "clientId": "00000000-0000-4000-8000-000000000001",
        "scope": "api://example/.default",
        "tenantId": "00000000-0000-4000-8000-000000000002"
      }
    ]
  }
}
```

`--provider-config <path>` overrides `GHC_PROVIDER_CONFIG`, which overrides
that default path. The proxy loads the file once at startup. Without a valid
configured endpoint, M365 reports unavailable and includes the config path;
GitHub targets continue to work.

Each endpoint has its own authentication settings and protocol. Endpoint URLs
must use HTTPS without credentials, queries, fragments, IP literals, or
localhost names. A default must match a listed URL; absent it, the first entry
is the default. Trust the file's DNS hosts: your Microsoft access token is
sent to the chosen host. The proxy does not follow gateway redirects.

Dashboard **Accounts → M365 Copilot target** lists only configured endpoints.
It saves the selection in `config.json#m365.endpoint`; change or remove any
legacy selection that is not on the new list. To add endpoints, edit
`provider-config.json` and restart. For processes without account management,
set the selection directly in `config.json`.

## Windows account selection

For npm or source installs, install the optional MSAL packages and allow the
`keytar` install script when using Bun. On Windows (x64), the standalone AOT
release binary (`ghc-proxy-windows-x64.exe`, installed via `scripts/install.ps1`)
bundles the Windows WAM native broker runtime directly, so no separate MSAL or
runtime install is required. In both cases, the native WAM broker must be
available in the Windows desktop session. Non-Windows hosts can run GitHub
targets without these dependencies.
The proxy uses silent acquisition for requests and opens the Windows dialog
only for explicit dashboard sign-in. The Dashboard never returns access tokens.

At startup, `--msc-auth-account` overrides `config.json#m365.account`, followed
by the saved `m365.upn`. A selector must match the exact home account ID or
an unambiguous email (case insensitive). Without a selector, the proxy uses the
sole account in the configured tenant, or the sole broker account if there is
no tenant match. Sign in or choose the home account ID in the Dashboard if the
broker cannot select a unique account. Dashboard account changes replace the
active route target and persist the selection; removal does not sign out the
Windows account. Broker tokens are cached in memory by application, scope,
tenant and account selectors. A gateway `401` triggers one forced refresh and
retry; a second `401` is returned to the caller.

The Loki and SBT adapters in `src/targets/` share WAM request and recovery
hooks (`m365-shared.ts`). Those hooks handle authentication refresh; the
shared transport handles queueing, capacity recovery, and streaming.

## Protocols

| Protocol | Catalog | Upstream inference paths |
| --- | --- | --- |
| Loki | Discovered from `/models`; uses a static Claude fallback on discovery outages, not on 401/403 | `/v1/messages`, `/responses` |
| SBT (`sbt`) | Static catalog from `models` (built-in Claude list when omitted); never calls `/models` | `/messages`, `/responses`, `/chat/completions` |

SBT uses the configured `serviceTier`, `scenarioGuid`, `stickyRoute`, `sendModelInBody`, and `taxonomy` fields when present.
Without them, the service tier is `default` and the experience, agent,
inference step, and traffic type are `AppCopilots`, `LLMAPISampleApp`,
`InferenceTest`, and `Test`, respectively. The request carries the upstream
model ID in `X-ModelType` and `x-llm-models`, the configured tenant, a sticky
session ticket (`opt-out` when `stickyRoute` is `opt-out`, else a session UUID
derived from client session information), a correlation vector (`X-CV`), an
optional `X-ScenarioGUID`, and an interaction UUID (forwarding a valid incoming
`X-InteractionId` / `x-claude-code-prompt-id`, else a fresh UUID). The public
model name is omitted from the upstream body unless `sendModelInBody: true` is
set, which rewrites `body.model` to the configured `upstreamModel`. The proxy
translates adaptive and budget-based thinking according to the model and honors
the existing output-token ceiling.

To replace the built-in SBT catalog, specify `models` in that endpoint's
configuration. Each model needs `id` and `upstreamModel`; optional fields
are `api` (`messages`, the default, or `openai`), `displayName`,
`thinkingMode` (`adaptive` or `budget`, Messages models only),
`maxOutputTokens`, and `contextWindow`. Messages models advertise
`/v1/messages` and reasoning effort when a thinking mode is set. `openai`
models advertise `/responses` and `/chat/completions` with the effort levels
every probed SBT GPT model accepts (`low` through `max`; `minimal` is
rejected). The adapter sends each model only to its own upstream protocol;
`/v1/messages` reaches `openai` models through Responses Translation, while
Responses or Chat Completions requests for a Messages model return `400`.
Chat Completions requests carry `max_completion_tokens` upstream because SBT
GPT deployments reject `max_tokens`.

SBT has no discovery route (`GET /models` returns `403
simship_route_not_allowed`). Upstream IDs follow two spellings, probed
2026-12-24: Claude uses dashes (`dev-anthropic-claude-sonnet-5-6`; a dotted
version returns `404`), GPT uses the dotted version and a codename
(`dev-gpt-6.3-astra`, `dev-gpt-6.2-sol`), except `dev-gpt-61-sol`. The `prod-`
stage shares a separate user throttle, so the built-in endpoint lists use
`dev-` IDs. No Gemini, DeepSeek, or Kimi deployment and no Claude Opus 5.6
answered on any SBT endpoint.

Re-verify the configured catalogs, or sweep new candidates, with
`bun scripts/probes/m365-sbt-models.ts` (`--candidates=claude,gpt,gemini,deepseek,kimi`,
`--ids=<id,...> --api=<messages|chat|responses>`, `--endpoint=<substring>`,
`--json`). It spends SBT quota and stops an endpoint after three consecutive
throttles. `tests/m365-sbt-probe.test.ts` keeps the built-in catalogs on the
naming rules above.

## Loki catalog

`GET /api/v1/llmapi/models` exists (the earlier `404` came from probing
`/v1/models`) and returns every model the gateway serves: five Anthropic entries on
`/v1/messages` and five `gpt-*` entries on `/responses`. Query parameters
(`keyword`, `q`, `search`, `filter`, `publisher`, `supported_endpoints`, `limit`,
`$top`) are ignored — the response is identical — so discovery means fetching the
whole list and filtering locally.

At startup the proxy fetches that endpoint with the freshly acquired token and
caches every entry that advertises `/v1/messages` or `/responses`; other
endpoints are removed from an entry's `supported_endpoints`, and an entry left
with none is dropped, so no model is routed to an endpoint the target refuses.
On 2026-11-09 a live GET on `loki` returned ten entries: five Claude models on
`/v1/messages` and five GPT models (`gpt-5.6-sol`, `gpt-5.6-luna`, `gpt-6-luna`,
`gpt-6-sol`, `gpt-61-sol`) on `/responses`. `GET /models` and `GET /v1/models`
on the target's hostname list all ten. The entry's `reasoning_effort` list is
kept, so effort clamping and reasoning-parameter filtering follow the gateway.

How a GPT model is reached:

- `POST /v1/messages` (Claude Code and other Anthropic clients) selects the
  Responses Translation strategy, because the model advertises `/responses`
  and not `/v1/messages`. Claude models stay on `native-messages`.
- `POST /v1/responses` or `/responses` (OpenAI Responses clients) selects
  Responses passthrough. A Claude model on that path is refused with the
  OpenAI-format `400` that every Messages-only model gets.

Live checks on 2026-11-09 (`gpt-6-luna`, `loki`) returned `200` for
`<endpoint>/responses` with the unchanged gateway header set below and the
fields the translation sends (`store: false`,
`include: ["reasoning.encrypted_content"]`, `reasoning.summary`, `null`
sampling fields). Through the proxy, `/v1/messages` streaming, a forced tool
call, the following `tool_result` turn, and `/v1/responses` all succeeded. The
gateway rejects `stream: null` with `400 {"code":"invalid_body"}` ("stream must
be a boolean"), so the shared Responses upstream tail
(`shapeResponsesUpstreamPayload`) omits a null `stream` on both paths.

Loki catalog refreshes use `src/targets/m365-loki.ts`; bootstrap and readiness
recovery use `src/accounts/target-runtime.ts`. On a discovery outage during
initialization, the latter uses the fallback catalog in
`src/targets/m365-catalog.ts`. It lists the verified Claude models only; the
GPT ids change with the gateway and have no measured limits, so they appear
only from a live catalog.
A catalog 401/403 is an authorization failure, not a discovery outage:
initialization and later metadata refreshes retain `unavailable` and ask the
operator to select an account with gateway access and a Copilot subscription.

| Model | Status |
| --- | --- |
| `claude-opus-5.5` | 200 — streaming and tool calls verified |
| `claude-opus-5` | 200 |
| `claude-sonnet-5.5` | 200 |
| `claude-sonnet-5` | 200 |
| `claude-haiku-5.5` | 200 |

`claude-opus-4.8`, `claude-opus-4.7`, `claude-opus-4.6`, `claude-sonnet-4.6`,
`claude-haiku-4.5`, and `claude-sonnet-4-5-20250929` return
`403 model_not_allowed`. The host offers those older names in its own picker, so
the service-side allow-list is narrower than the client-side list.

Every Claude entry advertises `/v1/messages`, which keeps
`resolveMessagesStrategyName()` on `native-messages` for it. No entry
advertises `/chat/completions`, so the Responses-to-Chat bridge is never chosen
and no catalog model routes to Chat Completions by endpoint. A model id outside
the catalog (and outside the `claude-*` family fallbacks), or a Claude request
carrying `output_config.format` (the catalog advertises no
`structured_outputs`), still resolves to the Chat Completions fallback, which
this gateway refuses.

### Measured Loki limits

The gateway masks upstream detail (`400 {"code":"invalid_body"}`), so limits are
established by bisection, not read from error text:

- **Output:** `max_tokens: 128000` returns 200, `128001` returns 400 — the
  ceiling is exactly 128k. That value is advertised as `max_output_tokens` for
  `/v1/messages` models. GPT models were not measured and advertise no output
  ceiling, so the gateway's own answer reaches the client.
- **Context:** `GET /api/v1/llmapi/models` reports
  `capabilities.limits.max_context_window_tokens: 1000000` for all five Anthropic
  models, which matches a live 546,008-token request and the accepted
  `context-1m-2025-08-07` beta. The catalog takes the value from the gateway; the
  static fallback carries the same 1,000,000. Models outside the fallback list
  advertise no context limit when the gateway omits one, and consumers treat a
  missing limit as "do not clamp".

## Security boundary

The credential is the user's own Microsoft account, so the boundary follows the
target rather than the process:

- Requests that select the M365 target are accepted only from a loopback peer;
  a live runtime with no resolvable peer address fails closed.
- The gate keys on the target's upstream, so it also covers the base hostname
  and the `127.0.0.1` alias when the M365 target is the default.
- GitHub targets keep their existing reachability.
- When M365 is the only target (`--upstream m365`), the listener still binds
  `127.0.0.1` only.

After the loopback check, `enforceTargetGates` (`src/lib/target-gates.ts`)
maps the path, with one trailing slash dropped, to a capability in the
selected target's typed `ops` table. That table also drives dispatch: Loki
provides `messages` and `responses`, while SBT provides `messages`,
`responses`, and `chatCompletions`.
An unsupported path is refused before any readiness check.

| Path | Decision |
|------|----------|
| `/v1/messages`, `/v1/messages/count_tokens` | Admitted on either protocol when the target is ready |
| `/responses`, `/v1/responses` | Responses creation: admitted on either protocol when the target is ready |
| `/chat/completions`, `/v1/chat/completions` | Admitted on SBT when the target is ready; refused on Loki |
| `/`, `/health`, `/models`, `/v1/models` | Not inference: continue to their handlers |
| `/dashboard`, `/dashboard/...` | Not inference: continue to the Dashboard guard |
| Anything else | `400` listing supported inference endpoints: `/v1/messages` and `/v1/responses` for Loki, plus `/v1/chat/completions` for SBT |

"Anything else" covers Chat Completions on Loki, Responses resources (retrieve,
delete, `input_items`, `input_tokens`), Embeddings, Decisions (`/decisions`,
`/v1/decisions`), unknown paths, and the proxy-specific `/token` and `/usage`. On this target the stored token is the user's personal
Microsoft delegated credential, so `/token` would hand it to any local caller,
and `/usage` would call GitHub's quota endpoint without a GitHub credential
(the M365 target has none). A route added to `src/server.ts` later is refused
here unless its path is mapped to an admitted capability or explicitly
exempted. `tests/target-gates.test.ts` checks the real server's registered route
paths for Loki and separately checks the SBT admissions and refusals.

For supported inference paths, a previously unavailable target retries
acquisition through the broker's single-flight path so a recovered broker
restores service without a restart. If it remains unavailable, the gate
returns `503` with the recorded cause. Unsupported operations still return
`400`, even when the target is unavailable.

### Error dialect

Refusals answered before a route handler runs pick their envelope from the
path: the Messages family gets the Anthropic envelope
(`{ "type": "error", "error": { … } }`), every other path the OpenAI one
(`{ "error": { … } }`). `pathRefusalResponse` in `src/lib/error-dialect.ts`
owns that rule; the gate's 403, 400, and 503 and the unknown-hostname 421 in
`src/server.ts` all use it, so an OpenAI-facing path never receives an
Anthropic envelope. The path is normalized once (one trailing slash dropped)
before the rule applies, so `/v1/messages//` is not a Messages path.


## Verify local setup

```bash
bun run start --upstream m365 --provider-config ./provider-config.json --port 4199
curl -s http://127.0.0.1:4199/v1/models
```

Expect Claude models on both protocols, and GPT models only when advertised by
the Loki gateway. Check Dashboard **Accounts** for configuration and broker
errors. In M365-only mode the server binds to `127.0.0.1`.
