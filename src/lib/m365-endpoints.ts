import { isIP } from 'node:net'
import { z } from 'zod'

const TRAILING_SLASHES_RE = /\/+$/
const TRAILING_DOT_RE = /\.+$/
const IP_BRACKETS_RE = /^\[|\]$/g

export const m365EndpointSchema = z.string().trim().url().refine((value) => {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password || value.includes('?') || value.includes('#')) {
    return false
  }
  const hostname = url.hostname.replace(TRAILING_DOT_RE, '').replace(IP_BRACKETS_RE, '')
  return hostname.includes('.') && !isIP(hostname)
    && hostname !== 'localhost' && !hostname.endsWith('.localhost')
}, 'M365 endpoints must use an HTTPS DNS hostname without credentials, a query, or a fragment.').transform(value => new URL(value).href.replace(TRAILING_SLASHES_RE, ''))
