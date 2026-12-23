import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, expect, test } from 'bun:test'

import { createTargetRuntime, initializeM365Target } from '~/accounts/target-runtime'
import { PATHS } from '~/lib/paths'
import {
  activateBuiltInMicrosoftProviderDefaults,
  getBuiltInMicrosoftProbeConfig,
  getM365ProviderEndpoints,
  isBuiltInMicrosoftProviderDefaultsActive,
  isMicrosoftTenantIdentity,
  loadProviderConfig,
  mergeProviderConfigs,
  providerConfigSchema,
  resolveM365ProviderEndpoint,
  resolveProviderConfigPath,
  setProviderConfigForTests,
} from '~/lib/provider-config'
import { getTargetAvailability } from '~/state/account-runtime'
import { LOKI, SBT } from './helpers/m365'

afterEach(() => setProviderConfigForTests())

test('uses CLI then environment then default path, caches the selected file, and picks its default endpoint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghc-provider-config-'))
  const savedEnv = process.env.GHC_PROVIDER_CONFIG
  try {
    const cli = join(dir, 'cli.json')
    const env = join(dir, 'env.json')
    delete process.env.GHC_PROVIDER_CONFIG
    expect(resolveProviderConfigPath()).toBe(PATHS.PROVIDER_CONFIG_PATH)
    process.env.GHC_PROVIDER_CONFIG = env
    writeFileSync(env, JSON.stringify({ m365: { endpoints: [LOKI] } }))
    writeFileSync(cli, JSON.stringify({ m365: { endpoints: [LOKI, SBT], defaultEndpoint: `${SBT.endpoint}/` } }))
    expect(loadProviderConfig().path).toBe(env)
    expect(resolveM365ProviderEndpoint()).toEqual(LOKI)
    expect(loadProviderConfig(cli).path).toBe(cli)
    rmSync(cli)
    expect(resolveM365ProviderEndpoint()).toEqual(SBT)
    expect(resolveM365ProviderEndpoint(LOKI.endpoint)).toEqual(LOKI)
    expect(() => resolveM365ProviderEndpoint('https://outside.example.test')).toThrow('not configured')
  }
  finally {
    if (savedEnv === undefined)
      delete process.env.GHC_PROVIDER_CONFIG
    else
      process.env.GHC_PROVIDER_CONFIG = savedEnv
    rmSync(dir, { recursive: true, force: true })
  }
})

test.each(['http://host.example.test', 'https://user:pass@host.example.test', 'https://host.example.test/api?', 'https://host.example.test/api#', 'https://127.1', 'https://[::1]', 'https://a.localhost.'])('rejects unsafe provider endpoint %s', (endpoint) => {
  expect(providerConfigSchema.safeParse({ m365: { endpoints: [{ ...LOKI, endpoint }] } }).success).toBe(false)
})

test.each([
  { m365: { endpoints: [LOKI], defaultEndpoint: SBT.endpoint } },
  { m365: { endpoints: [LOKI, { ...LOKI, endpoint: `${LOKI.endpoint}/` }] } },
  { m365: { endpoints: [{ ...LOKI, clientId: 'invalid' }] } },
  { m365: { endpoints: [{ ...LOKI, scope: ' ' }] } },
  { m365: { endpoints: [{ ...SBT, taxonomy: { agent: 'one\r\ntwo' } }] } },
  { m365: { endpoints: [{ ...SBT, scenarioGuid: 'not-a-guid' }] } },
  { m365: { endpoints: [{ ...LOKI, appId: LOKI.clientId }] } },
])('rejects conflicting, malformed, or unknown configuration', (input) => {
  expect(providerConfigSchema.safeParse(input).success).toBe(false)
})

test('missing and malformed provider files leave only M365 unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghc-provider-missing-'))
  const path = join(dir, 'provider-config.json')
  try {
    const github = createTargetRuntime('default', 'github', { auth: { githubToken: 'github-test-token' } })
    const m365 = createTargetRuntime('m365', 'm365')
    loadProviderConfig(path)
    await initializeM365Target(m365)
    expect(getTargetAvailability(m365)).toMatchObject({ status: 'unavailable', cause: `M365 provider is not configured; create ${path} with m365.endpoints.` })
    expect(github.auth.githubToken).toBe('github-test-token')
    expect(getTargetAvailability(github)).toBeUndefined()
    writeFileSync(path, '{')
    loadProviderConfig(path)
    expect(() => resolveM365ProviderEndpoint()).toThrow('invalid JSON')
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recognizes Microsoft tenant identities and merges built-in defaults with user overrides', () => {
  expect(isMicrosoftTenantIdentity({ upn: 'alice@microsoft.com' })).toBe(true)
  expect(isMicrosoftTenantIdentity({ upn: 'ALICE@MICROSOFT.COM' })).toBe(true)
  expect(isMicrosoftTenantIdentity({ account: 'uid.72f988bf-86f1-41af-91ab-2d7cd011db47' })).toBe(true)
  expect(isMicrosoftTenantIdentity({ tenantId: '72f988bf-86f1-41af-91ab-2d7cd011db47' })).toBe(true)
  expect(isMicrosoftTenantIdentity({ upn: 'bob@contoso.com', tenantId: '11111111-1111-1111-1111-111111111111' })).toBe(false)

  const probe = getBuiltInMicrosoftProbeConfig()
  expect(probe?.tenantId).toBe('72f988bf-86f1-41af-91ab-2d7cd011db47')

  const merged = mergeProviderConfigs(
    { m365: { defaultEndpoint: LOKI.endpoint, endpoints: [LOKI, SBT] } },
    { m365: { defaultEndpoint: SBT.endpoint, endpoints: [{ ...SBT, serviceTier: 'custom' }] } },
  )
  expect(merged.m365?.defaultEndpoint).toBe(SBT.endpoint)
  expect(merged.m365?.endpoints).toHaveLength(2)
  expect(merged.m365?.endpoints.find(entry => entry.endpoint === SBT.endpoint)?.serviceTier).toBe('custom')
  expect(merged.m365?.endpoints.find(entry => entry.endpoint === LOKI.endpoint)).toEqual(LOKI)
})

test('activating built-in Microsoft defaults loads binary defaults and lets user config override by URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghc-provider-builtin-'))
  const path = join(dir, 'provider-config.json')
  try {
    loadProviderConfig(path)
    expect(isBuiltInMicrosoftProviderDefaultsActive()).toBe(false)
    expect(getM365ProviderEndpoints()).toHaveLength(0)

    expect(activateBuiltInMicrosoftProviderDefaults()).toBe(true)
    expect(isBuiltInMicrosoftProviderDefaultsActive()).toBe(true)
    const defaults = getM365ProviderEndpoints()
    expect(defaults.length).toBeGreaterThanOrEqual(2)

    const firstDefault = defaults[0]!
    writeFileSync(path, JSON.stringify({
      m365: {
        defaultEndpoint: LOKI.endpoint,
        endpoints: [
          { ...firstDefault, serviceTier: 'user-override' },
          LOKI,
        ],
      },
    }))
    loadProviderConfig(path)
    const merged = getM365ProviderEndpoints()
    expect(merged.length).toBe(defaults.length + 1)
    expect(merged.find(entry => entry.endpoint === firstDefault.endpoint)?.serviceTier).toBe('user-override')
    expect(resolveM365ProviderEndpoint().endpoint).toBe(LOKI.endpoint)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
