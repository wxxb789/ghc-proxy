import { colorize } from 'consola/utils'

import { getEffectiveModelFallbackConfig } from '~/lib/model-resolver'
import { getCurrentAccountName, getCurrentRouteTarget } from '~/state'
import { VERSION } from '~/util/version'

export function printStartupBanner(serverUrl: string): void {
  const lines = [`ghc-proxy v${VERSION}`, '']

  const info = (label: string, value: string) =>
    `  ${colorize('dim', label.padEnd(12))}${value}`

  const summary = getCurrentRouteTarget().metadata.summary()
  const account = summary.identity
  const dashboardUrl = new URL('/dashboard', serverUrl)
  dashboardUrl.hostname = '127.0.0.1'
  const endpoint = summary.endpointUrl ?? 'Unavailable (see M365 target status)'
  lines.push(
    info('Account', account ?? getCurrentAccountName()),
    info('Endpoint', endpoint),
    info('Dashboard', dashboardUrl.href),
    info('Local Proxy', colorize('cyan', serverUrl)),
  )

  const fallbacks = getEffectiveModelFallbackConfig()
  lines.push('')
  lines.push(`  ${colorize('bold', 'Fallbacks')}`)
  lines.push(`    ${colorize('dim', 'claude-opus-*')}    -> ${fallbacks.claudeOpus}`)
  lines.push(`    ${colorize('dim', 'claude-sonnet-*')}  -> ${fallbacks.claudeSonnet}`)
  lines.push(`    ${colorize('dim', 'claude-haiku-*')}   -> ${fallbacks.claudeHaiku}`)

  console.log(lines.join('\n'))
}
