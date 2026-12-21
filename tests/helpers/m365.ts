import type { AccountInfo } from '@azure/msal-node'
import type { MsalBroker } from '~/clients/msc-auth'
import type { M365ProviderEndpointConfig } from '~/lib/provider-config'

export const LOKI: M365ProviderEndpointConfig = {
  endpoint: 'https://gateway.example.test/api/v1/llmapi',
  protocol: 'loki',
  clientId: '00000000-0000-4000-8000-000000000001',
  scope: 'api://example/.default',
  tenantId: '00000000-0000-4000-8000-000000000002',
}

export const SUBSTRATE: M365ProviderEndpointConfig = {
  ...LOKI,
  endpoint: 'https://substrate.example.test/api/v1/llmapi',
  protocol: 'substrate',
  clientId: '00000000-0000-4000-8000-000000000003',
  scope: 'api://sample/.default',
  tenantId: '00000000-0000-4000-8000-000000000004',
}

export const BROKER_ACCOUNT: AccountInfo = {
  username: 'operator@example.com',
  homeAccountId: 'operator.tenant',
  localAccountId: 'local-operator',
  environment: 'login.example.test',
  tenantId: LOKI.tenantId,
}

export function brokerResult(account = BROKER_ACCOUNT, accessToken = 'test-token') {
  return { account, tenantId: account.tenantId, accessToken, expiresOn: new Date(Date.now() + 3_600_000) }
}

export function createTestBroker(overrides: Partial<MsalBroker> = {}): MsalBroker {
  return {
    getAllAccounts: async () => [BROKER_ACCOUNT],
    acquireTokenSilent: async request => brokerResult(request.account),
    acquireTokenInteractive: async () => brokerResult(),
    ...overrides,
  }
}
