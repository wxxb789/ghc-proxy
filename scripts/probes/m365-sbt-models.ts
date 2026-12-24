#!/usr/bin/env bun

/**
 * Probe which upstream models each M365 SBT endpoint serves.
 *
 * SBT has no discovery route (`GET /models` returns `403
 * simship_route_not_allowed`), so availability is established per model: send
 * a minimal request with the candidate in `X-ModelType` and classify the
 * answer. SBT rejects an unknown ID at its router in milliseconds
 * (`404 model_not_found`), before any generation is billed.
 *
 * Modes:
 *   (default)                     verify every configured model on its own protocol
 *   --candidates=claude,gpt,...   sweep generated upstream IDs (families below)
 *   --ids=<id,id> --api=<api>     probe explicit upstream IDs on one protocol
 *
 * Flags:
 *   --endpoint=<substring>        only endpoints whose URL contains this text
 *   --stages=dev,prod             stage prefixes for generated candidates (default: dev)
 *   --account=<home id or email>  WAM account (default: config.json m365.account)
 *   --provider-config=<path>      provider config (built-in Microsoft defaults are merged in)
 *   --json                        diffable snapshot on stdout
 *
 * Usage:
 *   bun scripts/probes/m365-sbt-models.ts
 *   bun scripts/probes/m365-sbt-models.ts --candidates=gemini,deepseek --endpoint=tdf
 *   bun scripts/probes/m365-sbt-models.ts --ids=dev-gpt-6.3-astra --api=chat --json
 *
 * WARNING: spends real SBT quota (one tiny request per available model).
 * Endpoints run in parallel, models within an endpoint sequentially; after
 * three consecutive throttles an endpoint stops and its remaining cells are
 * `unmeasured`, because the user throttle outlives the sweep (Retry-After is
 * typically an hour) and also blocks normal proxy traffic.
 */

import type { M365ProviderEndpointConfig } from '~/lib/provider-config'

import process from 'node:process'
import { getMscToken } from '~/clients/msc-auth'
import { getCachedConfig, readConfig } from '~/lib/config'
import { ensurePaths } from '~/lib/paths'
import { activateBuiltInMicrosoftProviderDefaults, getM365ProviderEndpoints, loadProviderConfig } from '~/lib/provider-config'
import { sbtHeaders } from '~/targets/m365-sbt-protocol'

import { getFlagValue, parseProbeArgs } from '../lib/probe-args'
import { extractErrorMessage, isUnmeasuredStatus, runMain, tryParseJson } from '../lib/probe-harness'
import { printBanner, writeJsonSnapshot } from '../lib/probe-report'

export type SbtApi = 'messages' | 'chat' | 'responses'

export interface SbtCandidate {
  upstreamModel: string
  api: SbtApi
}

/**
 * - `available`: 2xx, the model answered.
 * - `reachable`: a non-routing 4xx from the deployment itself (e.g. an
 *   unsupported parameter); the model exists, the probe body did not fit it.
 * - `absent`: the router or the provider does not know the ID.
 * - `unroutable`: `simship_model_mismatch`, the ID is registered but not
 *   routable for this app/scenario.
 * - `undeployed`: the route exists with no backing deployment.
 * - `unmeasured`: throttle or capacity fault; no evidence either way.
 * - `error`: auth, transport, or a probe bug (e.g. an unknown path).
 */
export type SbtVerdict = 'available' | 'reachable' | 'absent' | 'unroutable' | 'undeployed' | 'unmeasured' | 'error'

const API_PATHS: Record<SbtApi, string> = {
  messages: '/messages',
  chat: '/chat/completions',
  responses: '/responses',
}

const THROTTLE_STOP_AFTER = 3

/** Classify one SBT answer. Bodies are the observed upstream shapes (2026-12-24). */
export function classifySbtResponse(status: number, body: string): { verdict: SbtVerdict, detail: string } {
  const parsed = tryParseJson(body)
  const detail = status >= 200 && status < 300 ? '' : extractErrorMessage(parsed).slice(0, 200)
  if (status >= 200 && status < 300)
    return { verdict: 'available', detail }
  if (isUnmeasuredStatus(status))
    return { verdict: 'unmeasured', detail }
  if (body.includes('simship_model_mismatch'))
    return { verdict: 'unroutable', detail }
  if (body.includes('DeploymentNotFound') || body.includes('Resource not found'))
    return { verdict: 'undeployed', detail }
  if (status === 401 || status === 403 || body.includes('requested path was not found'))
    return { verdict: 'error', detail }
  if (status === 404)
    return { verdict: 'absent', detail }
  return { verdict: 'reachable', detail }
}

/**
 * Upstream ID mistakes a catalog entry can carry that SBT answers with 404.
 * Anthropic rejects dotted versions (`claude-sonnet-5.6` → "Did you mean
 * claude-sonnet-5-6?"), and a model must be configured for the protocol its
 * deployment speaks.
 */
export function sbtUpstreamNamingIssue(model: { upstreamModel: string, api?: 'messages' | 'openai' }): string | undefined {
  const anthropic = model.upstreamModel.includes('-anthropic-')
  if ((model.api ?? 'messages') === 'messages') {
    if (!anthropic)
      return `${model.upstreamModel}: Messages models must use an Anthropic upstream ID; set api: "openai" for GPT models`
    if (model.upstreamModel.includes('.'))
      return `${model.upstreamModel}: Anthropic upstream IDs use dashes, not dots`
  }
  else if (anthropic) {
    return `${model.upstreamModel}: Anthropic upstream IDs serve Messages only; drop api: "openai"`
  }
  return undefined
}

function cross(...parts: ReadonlyArray<ReadonlyArray<string>>): string[] {
  return parts.reduce<string[]>((acc, part) => acc.flatMap(prefix => part.map(value => prefix + value)), [''])
}

/** Candidate families; spellings follow the conventions documented in docs/design/m365-upstream.md. */
export function sbtCandidates(family: string, stages: ReadonlyArray<string>): SbtCandidate[] {
  const staged = stages.map(stage => `${stage}-`)
  switch (family) {
    case 'claude':
      return cross(staged, ['anthropic-claude-'], ['opus-', 'sonnet-', 'haiku-', 'fable-'], ['4-5', '4-6', '4-7', '4-8', '5', '5-5', '5-6', '6'])
        .map(upstreamModel => ({ upstreamModel, api: 'messages' }))
    case 'gpt':
      return cross(staged, ['gpt-'], ['6', '61', '6.1', '6.2', '6.3', '6.4', '7'], ['', '-luna', '-sol', '-astra'])
        .map(upstreamModel => ({ upstreamModel, api: 'responses' }))
    case 'gemini':
      return cross(staged, ['', 'google-'], ['gemini-'], ['3-pro', '3.1-pro', '3-flash', '4', '4-pro', '4-flash', '4-neon', '4-carbon', '4-helium'])
        .map(upstreamModel => ({ upstreamModel, api: 'chat' }))
    case 'deepseek':
      return cross(staged, ['deepseek-'], ['v3', 'v3-2', 'r1', 'v4', 'v4.1', 'v4-1-flash', 'chat', 'reasoner'])
        .map(upstreamModel => ({ upstreamModel, api: 'chat' }))
    case 'kimi':
      return cross(staged, ['', 'moonshot-'], ['kimi-'], ['k2', 'k2-thinking', 'k2.5', 'k3'])
        .map(upstreamModel => ({ upstreamModel, api: 'chat' }))
    default:
      throw new Error(`Unknown candidate family "${family}"; use claude, gpt, gemini, deepseek, or kimi.`)
  }
}

function requestBody(endpoint: M365ProviderEndpointConfig, candidate: SbtCandidate): Record<string, unknown> {
  const { upstreamModel: model, api } = candidate
  if (api === 'responses')
    return { model, input: 'Reply OK', max_output_tokens: 16 }
  if (api === 'chat')
    return { model, max_completion_tokens: 64, messages: [{ role: 'user', content: 'Reply OK' }] }
  return { ...(endpoint.sendModelInBody && { model }), max_tokens: 16, messages: [{ role: 'user', content: 'Reply OK' }] }
}

interface SbtProbeRow extends SbtCandidate {
  endpoint: string
  status?: number
  verdict: SbtVerdict
  detail: string
}

async function probeEndpoint(
  endpoint: M365ProviderEndpointConfig,
  candidates: ReadonlyArray<SbtCandidate>,
  account: string | undefined,
): Promise<SbtProbeRow[]> {
  const rows: SbtProbeRow[] = []
  const base = { endpoint: endpoint.endpoint }
  let token: string
  try {
    token = (await getMscToken({ clientId: endpoint.clientId, scope: endpoint.scope, tenantId: endpoint.tenantId, account })).accessToken
  }
  catch (error) {
    const detail = `token: ${error instanceof Error ? error.message : String(error)}`
    return candidates.map(candidate => ({ ...base, ...candidate, verdict: 'error', detail }))
  }

  let throttled = 0
  for (const candidate of candidates) {
    if (throttled >= THROTTLE_STOP_AFTER) {
      rows.push({ ...base, ...candidate, verdict: 'unmeasured', detail: 'skipped: endpoint throttled' })
      continue
    }
    try {
      const response = await fetch(`${endpoint.endpoint}${API_PATHS[candidate.api]}`, {
        method: 'POST',
        headers: sbtHeaders(endpoint, token, candidate.upstreamModel, crypto.randomUUID()),
        body: JSON.stringify(requestBody(endpoint, candidate)),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      })
      const { verdict, detail } = classifySbtResponse(response.status, await response.text())
      throttled = response.status === 429 ? throttled + 1 : 0
      rows.push({ ...base, ...candidate, status: response.status, verdict, detail })
    }
    catch (error) {
      rows.push({ ...base, ...candidate, verdict: 'error', detail: error instanceof Error ? error.message : String(error) })
    }
  }
  return rows
}

function listFlag(name: string): string[] | undefined {
  return getFlagValue(name)?.split(',').map(value => value.trim()).filter(Boolean)
}

async function main(): Promise<void> {
  const { jsonMode } = parseProbeArgs()
  const ids = listFlag('--ids')
  const families = listFlag('--candidates')
  const api = (getFlagValue('--api') ?? 'messages') as SbtApi
  if (!Object.hasOwn(API_PATHS, api))
    throw new Error(`--api must be one of ${Object.keys(API_PATHS).join(', ')}`)
  const stages = listFlag('--stages') ?? ['dev']
  const endpointFilter = getFlagValue('--endpoint')

  await ensurePaths()
  await readConfig()
  const account = getFlagValue('--account') ?? getCachedConfig().m365?.account
  const loaded = loadProviderConfig(getFlagValue('--provider-config'))
  if (loaded.error)
    throw new Error(loaded.error)
  activateBuiltInMicrosoftProviderDefaults()
  const endpoints = getM365ProviderEndpoints()
    .filter(endpoint => endpoint.protocol === 'sbt' && (!endpointFilter || endpoint.endpoint.includes(endpointFilter)))
  if (endpoints.length === 0)
    throw new Error('No SBT endpoint matches; check --endpoint and the provider config.')

  const generated = ids?.map(upstreamModel => ({ upstreamModel, api }))
    ?? families?.flatMap(family => sbtCandidates(family, stages))
  const namingIssues = generated
    ? []
    : endpoints.flatMap(endpoint => (endpoint.models ?? []).map(sbtUpstreamNamingIssue).filter(issue => issue !== undefined))

  const rows = (await Promise.all(endpoints.map(endpoint =>
    probeEndpoint(endpoint, generated ?? (endpoint.models ?? []).map((model): SbtCandidate => ({
      upstreamModel: model.upstreamModel,
      api: model.api === 'openai' ? 'responses' : 'messages',
    })), account),
  ))).flat()

  if (jsonMode) {
    writeJsonSnapshot({ mode: ids ? 'ids' : families ? 'candidates' : 'catalog', stages, namingIssues, results: rows })
    return
  }

  printBanner(`M365 SBT model probe: ${rows.length} requests across ${endpoints.length} endpoint(s)`)
  for (const issue of namingIssues)
    process.stdout.write(`! catalog: ${issue}\n`)
  // A candidate sweep is mostly `absent`; print only the cells that carry evidence.
  const shown = generated && !ids ? rows.filter(row => row.verdict !== 'absent') : rows
  for (const row of shown) {
    const host = new URL(row.endpoint).host.padEnd(40)
    const status = String(row.status ?? '-').padStart(3)
    process.stdout.write(`${host} ${row.api.padEnd(9)} ${row.upstreamModel.padEnd(40)} ${status} ${row.verdict}${row.detail ? ` — ${row.detail}` : ''}\n`)
  }
  const tally = new Map<SbtVerdict, number>()
  for (const row of rows)
    tally.set(row.verdict, (tally.get(row.verdict) ?? 0) + 1)
  process.stdout.write(`\n${Array.from(tally, ([verdict, count]) => `${verdict}=${count}`).join(' ')}\n`)
}

if (import.meta.main)
  runMain(main)
