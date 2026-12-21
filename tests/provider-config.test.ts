import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, expect, test } from 'bun:test'

import { createTargetRuntime, initializeM365Target } from '~/accounts/target-runtime'
import { PATHS } from '~/lib/paths'
import { loadProviderConfig, providerConfigSchema, resolveM365ProviderEndpoint, resolveProviderConfigPath, setProviderConfigForTests } from '~/lib/provider-config'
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
