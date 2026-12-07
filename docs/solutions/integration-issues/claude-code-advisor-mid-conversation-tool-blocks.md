---
title: "Claude Code advisor turns need mid-conversation tool blocks at ingress"
date: 2026-12-07
last_updated: 2026-12-07
category: integration-issues
module: Anthropic Messages ingress
problem_type: integration_issue
component: ingress
symptoms:
  - "POST /v1/messages?beta=true returned a local 400 in a few milliseconds with model=claude-sonnet-5.5"
  - "Validation detail showed every union branch failing on messages[4].content[1].type"
  - "The conversation kept failing on later turns until /clear or /compact because the block stayed in history"
  - "Removing advisorModel from Claude Code settings made the errors stop"
root_cause: missing_validation
resolution_type: code_fix
severity: medium
related_components:
  - "ingress validation"
  - "Anthropic translation"
  - "Claude Code"
tags:
  - "anthropic-messages"
  - "claude-code"
  - "advisor"
  - "mid-conversation-system-messages"
  - "tool-addition"
  - "ingress-validation"
---

# Claude Code advisor turns need mid-conversation tool blocks at ingress

## Problem

Turning on Claude Code's advisor (`/advisor opus`, `--advisor`, or
`advisorModel` in settings) makes every subsequent `/v1/messages` request fail
locally with `400 Invalid request payload`. Deleting `advisorModel` from
settings makes the conversation work again.

The failing payload is not malformed. Claude Code appends a mid-conversation
system message that turns the advisor tool on, and the proxy's ingress schema
only allowed `text` blocks in a `role: "system"` message's `content` array:

```json
{
  "role": "system",
  "content": [
    { "type": "text", "text": "# Advisor Tool\n..." },
    {
      "type": "tool_addition",
      "tool": { "type": "tool_reference", "name": "advisor" },
      "cache_control": { "type": "ephemeral" }
    }
  ],
  "output_config": { "effort": "medium" }
}
```

The same request declares the tool in `tools` as
`{ "type": "advisor_20260301", "name": "advisor", "model": "...",
"defer_loading": true }`. The tool entry already validated because
`isAnthropicBuiltinTool` treats every typed tool as built-in; only the system
message's second content block failed.

Anthropic documents both block types — `tool_addition` and `tool_removal` are
content blocks of a `role: "system"` message, mixed freely with `text` — and
documents `tool_reference` as the tool handle inside them. Claude Code v2.1.300
emits exactly the captured shape above for an advisor turn.

## Fix

- Ingress accepts `tool_addition` / `tool_removal` in mid-conversation system
  messages, with any typed tool reference object (for example
  `tool_reference`, `mcp_tool_reference`, `mcp_toolset_reference`) and an
  optional full `definition`. Unknown system block types still fail validation.
- Ingress also accepts `advisor_tool_result` in assistant history, so the reply
  from a working advisor call can be replayed on the next turn instead of
  failing locally.
- Native `/v1/messages` forwards the message unchanged, including the
  `advisor_20260301` tool entry. The `advisor-*` beta value passes through
  `processAnthropicBetaHeader`; that function still strips `context-*` and
  `mid-conversation-system-*`.
- The Responses translator and the Chat Completions fallback drop
  `tool_addition` (those paths declare every function tool up front and cannot
  carry a server tool) and flatten `tool_removal` to `[tool removed: <name>]`.
  A system message left with no blocks is omitted, so the turn is neither sent
  empty nor rejected.
- A `tool_addition` that defines the tool inline is rejected with
  `unsupported_tool_addition_definition` on both translated paths: those
  carriers cannot introduce a tool that `tools` does not already declare.
- The `advisor_20260301` entry itself still returns `unsupported_server_tool` on
  translated paths, before any system block is handled. The advisor is only
  reachable when the selected model serves native Messages.

## What is verified and what is not

Verified: the shape above validates, forwards unchanged on the native path, and
flattens on both translated paths (`tests/validation.test.ts`,
`tests/messages-routing.test.ts`, `tests/anthropic-translation.test.ts`).

Not verified: whether Copilot's upstream `/v1/messages` accepts
`advisor_20260301` or a `tool_addition` block. This proxy has no live probe for
either. The upstream does parse tool references in `tool_result` content (the
`acceptToolReference` experiments in issue 124), but that is a different
mechanism. If the upstream rejects the advisor tool as an unrecognized type,
Claude Code's gateway protocol says it retries once without that tool entry and
its beta value, then omits the advisor for later requests. That recovery is
unverified for this upstream and is exactly what the TODO probe measures. If the
upstream rejects the `tool_addition` block or the `role: "system"` message
instead, no known retry removes it and the conversation can stay poisoned.

## Related

- `docs/solutions/integration-issues/claude-code-messages-startup-payloads.md`
  — the same class of defect from the other direction: an under-modelled inbound
  Claude Code payload rejected at the public boundary.
- `docs/solutions/conventions/upstream-types-are-not-contract-evidence.md` — the
  block was rejected because it was absent from our hand-written union, not
  because anyone had probed it.
- `docs/TODO.md` — the upstream acceptance probe this fix does not cover.
