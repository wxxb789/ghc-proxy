# M365 Upstream

Second upstream provider: the Microsoft 365 Copilot coding-agent gateway. The
default endpoint is `https://loki.delve.office.com/api/v1/llmapi`;
`https://df.loki.delve.office.com/api/v1/llmapi` and
`https://msit.loki.delve.office.com/api/v1/llmapi` remain built-in options.
It serves Claude models over the Anthropic Messages protocol, which the request
path reaches through `native-messages` without translation, and GPT models over
the OpenAI Responses protocol.

Every built-in gateway serves the model catalog at `<endpoint>/models`, so
catalog discovery works the same way whichever endpoint is selected; the listed
models can differ between gateways. The dated model and limit observations
below were measured on `msit.loki`.

M365 is a **route target** beside the GitHub accounts, not a process-wide mode.
A hostname mapping registers it (`accountRouting.hostnames`), a request's
hostname selects it, and one process can serve both upstreams on one listener.
`--upstream m365` remains as a shorthand for a routing table that holds only
this target; in that mode the listener still binds `127.0.0.1`.

## Gateway endpoint selection

In Dashboard **Accounts → M365 Copilot target**, select an **Upstream endpoint**
and click **Use endpoint**, or enter a **Custom HTTPS endpoint** and click
**Add and use endpoint**. Endpoint settings can be saved before adding the
M365 target. They are distinct from the local routing hostname and client base
URL.

`config.json#m365.endpoint` stores the selected gateway;
`config.json#m365.endpoints` stores additional saved choices. Omission of
`endpoint` selects `loki`, including for existing configurations that only
select a broker account. An explicitly saved endpoint remains selected. Example:

```json
{
  "m365": {
    "account": "uid.utid",
    "endpoint": "https://custom.delve.office.com/api/v1/llmapi",
    "endpoints": ["https://custom.delve.office.com/api/v1/llmapi"]
  }
}
```

Endpoints must be HTTPS base URLs on a Microsoft-owned host
(`*.delve.office.com`, `*.office.com`, or `*.microsoft.com`) without embedded
credentials, query strings, or fragments. Arbitrary external domains, IP
literals (including loopback, RFC1918, and link-local addresses), and lookalike
suffixes such as `office.com.attacker.test` are rejected: the Microsoft access
token is sent to whatever address is selected, so an unrestricted picker would
be authenticated SSRF and token exfiltration. Whitespace and trailing slashes
are normalized; saved choices are deduplicated. Invalid saved M365 settings
fail startup rather than silently selecting another gateway.

Startup catalog discovery, Dashboard model refresh, and Messages requests use
the same target endpoint. Changing it persists settings, replaces the target
runtime, and loads its catalog; in-flight requests retain their previous
runtime. Endpoint choices survive broker-account/hostname changes and removal
of the proxy target. There is no automatic endpoint failover.

Dashboard endpoint saves and target registration are mutually exclusive.
Journal rollback restores the previously committed in-memory configuration as
well as the disk state; a failed update does not discard saved choices.

## Credential path

`src/clients/msc-auth.ts` shells out to the `msc-auth` helper (`msc-auth/` in this
repository), which obtains a delegated token from the Windows token broker (WAM)
through MSAL. The helper is the only Windows-specific component; `src/` stays
runtime-neutral and talks to it over stdout JSON.

`src/clients/m365-credential.ts` (`acquireM365Credential`) is the only caller of
`getMscToken`. Target initialization and each upstream request through
`CopilotClient` use it to project the token onto the target runtime's auth or
record the target as `unavailable` with a bounded cause. The client factory
passes the route target's runtime to the client, so credential and
availability writes land on the target that built the client, not on the
ambient request runtime. Constructing an M365 `CopilotClient` without that
runtime throws, so a misbuilt client fails before any request is sent.

| Property | Value |
| --- | --- |
| Client | `0ec893e0-5785-4de6-99da-4ed124e5296c` (Microsoft 365 Copilot) |
| Scope | `api://42c8f7bd-c7a8-4ba9-bc1c-91edfb716247/.default` — `Microsoft FX Gateway` |
| Lifetime | ~70 minutes; re-acquired 5 minutes before expiry, single-flight |

Consequences:

- The M365 target does not use a GitHub credential, and its model discovery
  never targets GitHub. Mixed routing retains the normal account manager.
- The access token lives only in memory. Nothing is written to disk.
- Windows is mandatory: there is no non-broker flow for this client (a loopback
  PKCE attempt fails with `AADSTS50011`, and the device-code grant is disabled by
  tenant policy). MSAL is not a cross-platform route here.

## Catalog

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

`src/clients/m365-upstream.ts` retains a static catalog for transient discovery
failures. It lists the verified Claude models only; the GPT ids change with the
gateway and have no measured limits, so they appear only from a live catalog.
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

## Measured limits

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

## Account selection

The Windows broker usually exposes every signed-in work account, but only some
carry the Copilot subscription that can mint gateway tokens. A consumer account
(for example an MSA) fails at acquisition with a broker error (`0x80070057`)
rather than an HTTP error.

Consumer accounts are **out of scope**: the picker lists whatever the broker
returns so the operator can see why an account cannot be used, but no path is
planned for minting gateway tokens for an MSA.

- `config.json#m365.account` stores the broker **home account id**
  (`uid.utid`), which stays unambiguous when one UPN exists in several tenants.
- Startup precedence: `--msc-auth-account` → `config.json#m365.account` →
  `config.json#m365.upn` → a unique broker account in the authority tenant, or
  the only broker account. There is no hard-coded email or substring fallback;
  an ambiguous selector requires a home account ID.
- Dashboard registration and reconfiguration: a non-empty account chosen in
  the Dashboard wins for the running process and is saved as `m365.account`,
  so a later restart with `--msc-auth-account` still uses the CLI value.
  Registering with the account left blank uses `--msc-auth-account` when it is
  set; a blank registration also clears the saved `m365.account`, and the CLI
  value is never written to `config.json`. Clearing the selected account later
  returns to `--msc-auth-account`.
- Every M365 runtime (startup and Dashboard) is built by `createTargetRuntime`
  (`src/accounts/target-runtime.ts`). Explicit arguments win; otherwise the
  helper path and account come from the process auth defaults (which carry
  `--msc-auth-exe` and `--msc-auth-account`), and the endpoint and broker email
  fall back to `config.json#m365`.
- The Dashboard displays the selected email and Microsoft tenant ID instead of
  a GitHub tenant. It discovers broker accounts on the first Accounts visit and
  on explicit probes, not on every Live poll. The first visit includes a page
  opened directly at `/dashboard#/accounts`: the initial load's M365 projection
  starts the probe when onboarding is available, at most once per page load.
  Other views never start it. Empty broker usernames retain
  their stable IDs and display as unavailable rather than shifting TSV columns.
- `GET /dashboard/api/m365` reads the committed routing table, availability,
  and selected/available gateway endpoints. `/register`, `/account`,
  `/hostname`, and `/endpoint` mutations use the account manager; removal goes
  through `DELETE /dashboard/api/accounts/:accountName`.
  `POST /dashboard/api/m365/endpoint` accepts `{ "endpoint": "https://…",
  "endpoints": ["https://…"] }`; `endpoints` is optional. Endpoint settings
  are persisted through the account-management journal, preserving omitted
  broker settings. `POST /dashboard/api/m365/sign-in` opens WAM only on an
  explicit user action, returns identity fields without tokens, and leaves
  target selection unchanged until applied. Copilot app profiles absent from
  WAM need this sign-in; listing accounts is not proof of subscription access.
- `DELETE /dashboard/api/accounts/:accountName` removes a non-default proxy
  account or target; the sole remaining target cannot be removed. Removing M365
  does not remove a Windows/WAM account.
- The target name `m365` is reserved: adding an account rejects it before
  device auth starts, routing rejects it, and credential creation refuses to
  write it.
- `msc-auth --accounts` lists `upn<TAB>homeAccountId<TAB>environment`.
  `msc-auth --account <homeAccountId-or-exact-email>` selects it from a shell;
  duplicate email matches require the home ID.

## Family fallbacks

Unadvertised `claude-<family>-*` ids are mapped onto the catalog at rewrite time
(`rewriteModel` step 3), before model selection, so the request never falls
through to a strategy the gateway cannot serve. `M365_FALLBACKS` is the single
source and every target is a catalog member:

| Request family | Target |
| --- | --- |
| `claude-opus-*` | `claude-opus-5.5` |
| `claude-sonnet-*` | `claude-sonnet-5.5` |
| `claude-haiku-*` | `claude-haiku-5.5` |

Verified through the proxy: `claude-opus-4.6`, `claude-sonnet-4-5-20250929`, and
`claude-haiku-4.5` are served by the 5.5 models and return `200`.

## Header contract

`copilotHeaders()` branches to `m365Headers()` for this upstream, so GitHub
identity headers (`editor-version`, `copilot-integration-id`,
`x-github-api-version`) never reach the gateway. The gateway set is
`Authorization`, `anthropic-version`, `X-ClientType`, `X-ClientFeature`,
`X-ClientScenario`, `X-HostPlatform`, `X-Llm-Api-Version`, and per-request
`X-ConversationId`/`X-ClientCallId`, with `X-Initiator: user` (the combination
verified live).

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
applies an allow-list to the path, with one trailing slash dropped:

| Path | Decision |
|------|----------|
| `/v1/messages`, `/v1/messages/count_tokens` | Inference: admitted while the target is available |
| `/responses`, `/v1/responses` | Inference (Responses creation): admitted while the target is available |
| `/`, `/health`, `/models`, `/v1/models` | Not inference: continue to their handlers |
| `/dashboard`, `/dashboard/...` | Not inference: continue to the Dashboard guard |
| Anything else | `400` naming `/v1/messages` and `/v1/responses` |

"Anything else" covers Chat Completions, Responses resources (retrieve,
delete, `input_items`, `input_tokens`), Embeddings, Decisions (`/decisions`,
`/v1/decisions`), unknown paths, and the proxy-specific `/token` and `/usage`. On this target the stored token is the user's personal
Microsoft delegated credential, so `/token` would hand it to any local caller,
and `/usage` would call GitHub's quota endpoint without a GitHub credential
(the M365 target has none). A route added to `src/server.ts` later is refused
here until it is added to the allow-list on purpose; `tests/target-gates.test.ts`
checks every registered route of the real server against the list.

An unavailable target answers inference requests with 503 and its recorded
cause, after one acquisition retry so a recovered broker restores service
without a restart.

### Error dialect

Refusals answered before a route handler runs pick their envelope from the
path: the Messages family gets the Anthropic envelope
(`{ "type": "error", "error": { … } }`), every other path the OpenAI one
(`{ "error": { … } }`). `pathRefusalResponse` in `src/lib/error-dialect.ts`
owns that rule; the gate's 403, 400, and 503 and the unknown-hostname 421 in
`src/server.ts` all use it, so an OpenAI-facing path never receives an
Anthropic envelope. The path is normalized once (one trailing slash dropped)
before the rule applies, so `/v1/messages//` is not a Messages path.

## Known limits

- GitHub account management and GHE options remain GitHub-specific; they are
  not used here.
- Only the Messages endpoint family and Responses creation are served for
  inference on this target. Other inference endpoints, the Responses resource
  routes, and every path outside the allow-list above are refused instead of
  being forwarded. `previous_response_id` works only through the local
  Responses emulator (`responsesOfficialEmulator`).
- `thinking: { type: "disabled" }` maps to `reasoning.effort: "none"`, which
  `gpt-61-sol` does not advertise; see the `reasoning.effort: none` item in
  `docs/TODO.md`.
- Unknown model names are not rejected up front; the gateway answers
  `403 model_not_allowed`, which the proxy returns unchanged (probed with
  `claude-unknown-1`).
- Request queue, retry, and timeout settings apply unchanged. Only 429 and 529
  are replayed, as for every other completion endpoint.

## Verification

```bash
bun run start --upstream m365 --msc-auth-account you@company.com --port 4199
curl -s http://127.0.0.1:4199/v1/models
```

On Windows, source `start` prepares the native helper before the CLI loads.
Local compilation requires the .NET 10 SDK, C++ tools, and Windows SDK; a complete
explicit helper or `MSC_AUTH_DIR` prebuilt payload avoids that toolchain.

Expected: the gateway's Claude and GPT models are listed, `POST /v1/messages`
returns `200` for both (GPT through Responses Translation), streaming returns
Anthropic SSE, `POST /v1/responses` with a GPT model returns a Responses
object, and the listener binds `127.0.0.1` only.
