import { z } from 'zod'

export const M365_DEFAULT_ENDPOINT = 'https://loki.delve.office.com/api/v1/llmapi'

export const M365_BUILTIN_ENDPOINTS: readonly string[] = [
  M365_DEFAULT_ENDPOINT,
  'https://df.loki.delve.office.com/api/v1/llmapi',
  'https://msit.loki.delve.office.com/api/v1/llmapi',
]

const TRAILING_SLASHES_RE = /\/+$/
const TRAILING_DOT_RE = /\.$/

/**
 * Hosts the M365 gateway lives on. The target sends the user's Microsoft
 * bearer token to whatever endpoint is configured, so only Microsoft-owned
 * names are accepted: an arbitrary HTTPS host would turn the Dashboard
 * endpoint picker into authenticated SSRF and token exfiltration.
 *
 * The suffix check requires the leading dot, so `office.com.attacker.test`
 * and bare IP literals (loopback, RFC1918, link-local, or public) never pass.
 */
const TRUSTED_M365_HOSTS: Record<string, true> = {
  'delve.office.com': true,
  'office.com': true,
  'microsoft.com': true,
}
const TRUSTED_M365_HOST_SUFFIXES = ['.delve.office.com', '.office.com', '.microsoft.com'] as const

export function isTrustedM365Hostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(TRAILING_DOT_RE, '')
  return TRUSTED_M365_HOSTS[normalized] === true
    || TRUSTED_M365_HOST_SUFFIXES.some(suffix => normalized.endsWith(suffix))
}

export const m365EndpointSchema = z.string().trim().url().refine((value) => {
  try {
    const url = new URL(value)
    return url.protocol === 'https:'
      && !url.username
      && !url.password
      && !value.includes('?')
      && !value.includes('#')
      && isTrustedM365Hostname(url.hostname)
  }
  catch {
    return false
  }
}, 'M365 endpoints must use HTTPS on a Microsoft host without credentials, a query, or a fragment.').transform(value => value.replace(TRAILING_SLASHES_RE, ''))
