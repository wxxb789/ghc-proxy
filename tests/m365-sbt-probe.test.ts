import { afterEach, describe, expect, test } from 'bun:test'

import { activateBuiltInMicrosoftProviderDefaults, getM365ProviderEndpoints, setProviderConfigForTests } from '~/lib/provider-config'

import { classifySbtResponse, sbtCandidates, sbtUpstreamNamingIssue } from '../scripts/probes/m365-sbt-models'

afterEach(() => {
  setProviderConfigForTests()
})

describe('SBT probe classification', () => {
  // Bodies observed on the live SBT endpoints (2026-12-24).
  test.each([
    [200, '{"model":"claude-sonnet-5-6","type":"message"}', 'available'],
    [400, '{ "error": { "message": "Unsupported parameter: \'max_tokens\' is not supported with this model.", "code": "unsupported_parameter" } }', 'reachable'],
    [404, '{ "error": { "message": "The requested model was not found", "type": "model_not_found" } }', 'absent'],
    [404, '{"type":"error","error":{"type":"not_found_error","message":"model: claude-opus-5.6 was not found. Did you mean claude-opus-5-6?"}}', 'absent'],
    [400, '{"error":{"type":"invalid_request_error","message":"The model does not match the requested model type.","code":"simship_model_mismatch"}}', 'unroutable'],
    [404, '{ "error": { "type": "invalid_request_error", "code": "DeploymentNotFound", "message": "The API deployment for this resource does not exist." } }', 'undeployed'],
    [429, '{ "error": { "message": "LLM API: [User IPH] Throttling enforced.", "type": "too_many_requests" } }', 'unmeasured'],
    [404, '{ "error": { "message": "LLM API: The requested path was not found.", "type": "invalid_request_error" } }', 'error'],
    [403, '{ "error": { "message": "LLM API: The route is not allowed.", "code": "simship_route_not_allowed" } }', 'error'],
  ] as const)('status %i is %s', (status, body, verdict) => {
    expect(classifySbtResponse(status, body).verdict).toBe(verdict)
  })

  test('generates candidates in the documented spellings', () => {
    const claude = sbtCandidates('claude', ['dev']).map(candidate => candidate.upstreamModel)
    expect(claude).toContain('dev-anthropic-claude-sonnet-5-6')
    expect(claude.some(id => id.includes('.'))).toBe(false)
    expect(sbtCandidates('gpt', ['dev', 'prod'])).toContainEqual({ upstreamModel: 'prod-gpt-6.3-astra', api: 'responses' })
    expect(() => sbtCandidates('unknown', ['dev'])).toThrow('Unknown candidate family')
  })
})

test('built-in SBT catalogs decode and follow SBT upstream naming', () => {
  setProviderConfigForTests({})
  activateBuiltInMicrosoftProviderDefaults()
  const sbt = getM365ProviderEndpoints().filter(endpoint => endpoint.protocol === 'sbt')

  expect(sbt.length).toBeGreaterThan(0)
  for (const endpoint of sbt) {
    expect(endpoint.models?.length).toBeGreaterThan(0)
    expect(endpoint.models!.map(sbtUpstreamNamingIssue).filter(Boolean)).toEqual([])
  }
  expect(sbtUpstreamNamingIssue({ upstreamModel: 'dev-anthropic-claude-sonnet-5.6' })).toContain('dashes')
  expect(sbtUpstreamNamingIssue({ upstreamModel: 'dev-gpt-6.3-astra' })).toContain('api: "openai"')
  expect(sbtUpstreamNamingIssue({ upstreamModel: 'dev-anthropic-claude-opus-5-5', api: 'openai' })).toContain('Messages only')
})
