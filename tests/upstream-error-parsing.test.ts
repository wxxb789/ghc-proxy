import { afterEach, describe, expect, test } from 'bun:test'
import consola from 'consola'

import { throwUpstreamError } from '~/lib/error'

describe('throwUpstreamError body parsing', () => {
  const originalDebug = consola.debug
  const originalError = consola.error

  afterEach(() => {
    consola.debug = originalDebug
    consola.error = originalError
  })

  function captureLogs() {
    const debugLogs: unknown[][] = []
    const errorLogs: unknown[][] = []
    consola.debug = ((...args: unknown[]) => {
      debugLogs.push(args)
    }) as typeof consola.debug
    consola.error = ((...args: unknown[]) => {
      errorLogs.push(args)
    }) as typeof consola.error
    return { debugLogs, errorLogs }
  }

  test('keeps a structured error payload unchanged', async () => {
    const { debugLogs } = captureLogs()
    const response = Response.json({
      error: { message: 'model is required', type: 'invalid_request_error', param: 'model' },
    }, { status: 400 })

    await expect(throwUpstreamError('fallback', response)).rejects.toMatchObject({
      status: 400,
      body: {
        error: { message: 'model is required', type: 'invalid_request_error', param: 'model' },
      },
    })
    expect(debugLogs).toHaveLength(0)
  })

  test('logs a parse failure and preserves the raw body as the message', async () => {
    const { debugLogs, errorLogs } = captureLogs()
    const response = new Response('{"error":', { status: 502 })

    await expect(throwUpstreamError('fallback', response)).rejects.toMatchObject({
      status: 502,
      body: {
        error: {
          message: '{"error":',
          type: 'upstream_error',
        },
      },
    })

    expect(debugLogs).toHaveLength(1)
    expect(debugLogs[0]?.[0]).toBe('Upstream error body is not valid JSON')
    expect(debugLogs[0]?.[1]).toMatchObject({
      status: 502,
      rawBody: '{"error":',
      error: expect.any(String),
    })
    expect(errorLogs[0]?.[1]).toMatchObject({ rawBody: '{"error":' })
  })

  test('logs an unreadable body and falls back to the caller message', async () => {
    const { debugLogs, errorLogs } = captureLogs()
    const response = new Response('unused', { status: 503 })
    Object.defineProperty(response, 'text', {
      value: async () => {
        throw new Error('stream closed')
      },
    })

    await expect(throwUpstreamError('upstream failed', response)).rejects.toMatchObject({
      status: 503,
      body: {
        error: {
          message: 'upstream failed',
          type: 'upstream_error',
        },
      },
    })

    expect(debugLogs).toHaveLength(1)
    expect(debugLogs[0]?.[0]).toBe('Upstream error body could not be read')
    expect(debugLogs[0]?.[1]).toMatchObject({
      status: 503,
      error: 'stream closed',
    })
    expect(errorLogs[0]?.[1]).toMatchObject({ rawBody: '<empty>' })
  })

  test('keeps Retry-After on the thrown error for plain text responses', async () => {
    captureLogs()
    const response = new Response('slow down', {
      status: 429,
      headers: { 'retry-after': '2' },
    })

    await expect(throwUpstreamError('fallback', response)).rejects.toMatchObject({
      status: 429,
      headers: expect.any(Headers),
      body: {
        error: {
          message: 'slow down',
          type: 'rate_limit_error',
        },
      },
    })
  })
})
