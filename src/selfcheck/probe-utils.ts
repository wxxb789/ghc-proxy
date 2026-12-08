import { request as httpRequest } from 'node:http'
import { networkInterfaces } from 'node:os'
import process from 'node:process'

export interface HttpProbeResult {
  body: string
  headers: Headers
  status: number
}

export interface LocalRequestOptions {
  body?: string
  headers?: Record<string, string>
  method?: string
}

export function assertProbe(condition: unknown, message: string): asserts condition {
  if (!condition)
    throw new Error(message)
}

export function firstNonLoopbackIpv4Address(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal)
        return address.address
    }
  }
}

export function requestLocal(
  address: string,
  port: number,
  host: string,
  requestPath: string,
  options: LocalRequestOptions = {},
): Promise<HttpProbeResult> {
  const { promise, resolve, reject } = Promise.withResolvers<HttpProbeResult>()
  let timeout: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const finishResolve = (result: HttpProbeResult) => {
    if (settled)
      return
    settled = true
    clearTimeout(timeout)
    resolve(result)
  }
  const finishReject = (error: unknown) => {
    if (settled)
      return
    settled = true
    clearTimeout(timeout)
    reject(error)
  }

  const request = httpRequest({
    headers: {
      connection: 'close',
      host,
      ...(options.body !== undefined
        ? { 'content-length': String(new TextEncoder().encode(options.body).byteLength) }
        : {}),
      ...options.headers,
    },
    hostname: address,
    method: options.method ?? 'GET',
    path: requestPath,
    port,
  }, (response) => {
    let body = ''
    const headers = new Headers()
    for (let index = 0; index < response.rawHeaders.length; index += 2)
      headers.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!)
    response.setEncoding('utf8')
    response.on('data', chunk => body += chunk)
    response.on('error', finishReject)
    response.on('aborted', () => finishReject(new Error(`local listener probe aborted for ${address}`)))
    response.on('end', () => {
      if (!response.complete) {
        finishReject(new Error(`local listener probe ended with truncated body for ${address}`))
        return
      }
      finishResolve({
        body,
        headers,
        status: response.statusCode ?? 0,
      })
    })
  })

  request.on('error', finishReject)
  timeout = setTimeout(() => {
    request.destroy(new Error(`local listener probe timed out for ${address}`))
  }, 5_000)
  if (options.body)
    request.write(options.body)
  request.end()
  return promise
}

export async function requestAccountRoute(
  port: number,
  hostname: string,
  requestPath = '/token',
  options: LocalRequestOptions = {},
): Promise<HttpProbeResult> {
  try {
    if (process.versions.bun) {
      const response = await fetch(`http://127.0.0.1:${port}${requestPath}`, {
        body: options.body,
        signal: AbortSignal.timeout(5_000),
        headers: {
          ...options.headers,
          host: `${hostname}:${port}`,
        },
        method: options.method ?? 'GET',
      })
      return {
        body: await response.text(),
        headers: response.headers,
        status: response.status,
      }
    }
    return await requestLocal('127.0.0.1', port, `${hostname}:${port}`, requestPath, options)
  }
  catch (error) {
    throw new Error(`account-routing request for ${hostname} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
