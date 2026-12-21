/** Which upstream API the proxy talks to. */
export type UpstreamKind = 'github' | 'm365'

export interface ClientAuth {
  githubToken?: string
  copilotToken?: string
  /** Copilot API base reported with the current token; a refresh can rotate it. */
  copilotApiBase?: string
  /**
   * Epoch millis reported by GitHub for the Copilot token. Optional because
   * hand-built clients (tests, M365) never fetch one.
   */
  copilotTokenExpiresAt?: number
}

export interface ClientConfig {
  accountType: 'individual' | 'business' | 'enterprise'
  /** Defaults to `github` when omitted. */
  upstream?: UpstreamKind
  m365Endpoint?: string
  vsCodeVersion?: string
  copilotApiBase?: string
  githubBaseUrl?: string
  githubApiBaseUrl?: string
}

export interface ClientDeps {
  fetch?: typeof fetch
}
