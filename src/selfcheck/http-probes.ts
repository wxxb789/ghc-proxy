import type { HttpProbeResult, LocalRequestOptions } from './probe-utils'
import type { RuntimeListener } from '~/lib/server-runtime'
import type { AccountRuntime } from '~/state'
import type { Model } from '~/types'

import { deepStrictEqual } from 'node:assert'

import { compileAccountRouting } from '~/lib/account-routing'
import { HTTPError } from '~/lib/error'
import { createRuntimeApp, listenRuntimeServer } from '~/lib/server-runtime'
import { createServer as createProxyServer } from '~/server'
import { DEFAULT_ACCOUNT_HOSTNAME } from '~/start'
import {
  configureAccountRuntimes,
  createAccountRuntime,
  resetAccountRuntimes,
} from '~/state'
import { assertProbe, requestAccountRoute, requestLocal } from './probe-utils'

export async function probeServerLifecycleContract(): Promise<void> {
  const requestPath = '/__selfcheck/server-lifecycle'
  const expectedBody = 'selfcheck listener ready'
  const app = createRuntimeApp().get(requestPath, () => expectedBody)
  const listener = await listenRuntimeServer(app, { hostname: '127.0.0.1', port: 0 })
  const port = listener.port

  try {
    const response = await requestLocal('127.0.0.1', port, `localhost:${port}`, requestPath)
    assertProbe(response.status === 200, `ready listener returned ${response.status}`)
    assertProbe(response.body === expectedBody, 'ready listener returned an unexpected response')
  }
  finally {
    await listener.close()
  }

  // requestLocal sends Connection: close, so this must open a fresh connection.
  // Linux completes a handshake still queued in the closing listener's backlog
  // and resets it (ECONNRESET) before the port becomes unbound; Windows refuses
  // it outright (ECONNREFUSED). Either proves no listener accepts and serves.
  let closeError: string | undefined
  try {
    await requestLocal('127.0.0.1', port, `localhost:${port}`, requestPath)
  }
  catch (error) {
    closeError = error instanceof Error && 'code' in error ? String(error.code) : undefined
  }
  assertProbe(
    closeError === 'ECONNREFUSED' || closeError === 'ECONNRESET',
    `gracefully closed listener still accepted a fresh connection (${closeError ?? 'request succeeded'})`,
  )
}

export async function probeHttpErrorResponseContract(): Promise<void> {
  const response = new HTTPError(529, {
    error: { message: 'upstream overloaded', type: 'overloaded_error' },
  }, { headers: { 'retry-after': '17' } }).toResponse()

  assertProbe(response.status === 529, `expected status 529, received ${response.status}`)
  assertProbe(response.headers.get('retry-after') === '17', 'Retry-After was not preserved')
  const payload = await response.json() as { error?: { type?: string } }
  assertProbe(payload.error?.type === 'overloaded_error', 'error payload changed during toResponse()')
}

export async function probeProtocolPayloadContract(): Promise<void> {
  const response = new HTTPError(429, {
    error: { message: 'rate limited', type: 'rate_limit_error' },
  }, { headers: { 'retry-after': '5' } }).toResponse()
  const payload = await response.json() as Record<string, unknown>
  const error = payload.error as Record<string, unknown> | undefined

  assertProbe(Object.keys(payload).join(',') === 'error', 'public error payload gained a top-level extension')
  assertProbe(
    error !== undefined && Object.keys(error).sort().join(',') === 'message,type',
    'public error object gained a recovery extension',
  )
  assertProbe(
    [...response.headers.keys()].every(name => !name.startsWith('x-ghc-')),
    'public response gained a non-standard recovery header',
  )
}

function seedOfflineDecisionsCatalog(models: AccountRuntime['models']): void {
  const systemOneModel: Model = {
    id: 'microsoft-decision-1',
    model_picker_enabled: false,
    name: 'microsoft-decision-1',
    object: 'model',
    preview: true,
    vendor: 'Experimental',
    version: 'microsoft-decision-1',
    capabilities: {
      family: 'microsoft-decision-1',
      limits: {},
      object: 'model_capabilities',
      supports: {},
      tokenizer: 'o200k_base',
      type: 'decisions',
    },
    supported_endpoints: ['/v1/systemone'],
  }
  models.cacheModels({
    object: 'list',
    data: [systemOneModel, {
      ...systemOneModel,
      id: 'gpt-6-luna-decisions',
      name: 'gpt-6-luna-decisions',
      supported_endpoints: ['/v1/decisions'],
    }],
  })
}

/**
 * Exercise a thrown `HTTPError` over a real listener.
 *
 * Elysia's composed error handler discards `toResponse()` and maps the raw
 * error, and `@elysiajs/node` checks `response instanceof Error` before
 * `toResponse()`. Compare the received body to the stored envelope as a whole
 * so a boundary rebuilding it from `name` and `message` cannot pass (#92).
 */
export async function probeHttpErrorTransportContract(): Promise<void> {
  const runtime = createAccountRuntime('default')
  runtime.auth.copilotToken = 'selfcheck-http-error-token'
  seedOfflineDecisionsCatalog(runtime.models)
  const routing = compileAccountRouting({
    baseHostname: 'localhost',
    defaultAccount: 'default',
    hostnames: { [DEFAULT_ACCOUNT_HOSTNAME]: 'default' },
  }, ['default'])
  configureAccountRuntimes(routing, [runtime])
  const app = createProxyServer({ logRequests: false })
    .get('/__selfcheck/http-error-headers', () => {
      throw new HTTPError(429, {
        error: { message: 'selfcheck rate limit', type: 'rate_limit_error' },
      }, { headers: { 'retry-after': '7' } })
    })
    .post('/__selfcheck/http-error-generator', async function* () {
      throw new HTTPError(413, {
        error: {
          code: 'payload_too_large',
          details: [{ message: 'serialized body exceeds the upstream limit', path: ['input'] }],
          message: 'selfcheck payload too large',
          type: 'invalid_request_error',
        },
      }, { headers: { 'retry-after': '11' } })
    })
  let listener: RuntimeListener | undefined

  try {
    listener = await listenRuntimeServer(app, { hostname: '127.0.0.1', port: 0 })
    const port = listener.port

    const ordinary = await requestAccountRoute(port, DEFAULT_ACCOUNT_HOSTNAME, '/__selfcheck/http-error-headers')
    assertHttpErrorEnvelope(ordinary, 'ordinary route', {
      body: { error: { message: 'selfcheck rate limit', type: 'rate_limit_error' } },
      headers: { 'retry-after': '7' },
      status: 429,
    })

    const syntheticGenerator = await requestAccountRoute(port, DEFAULT_ACCOUNT_HOSTNAME, '/__selfcheck/http-error-generator', {
      method: 'POST',
    })
    assertHttpErrorEnvelope(syntheticGenerator, 'synthetic async-generator route', {
      body: {
        error: {
          code: 'payload_too_large',
          details: [{ message: 'serialized body exceeds the upstream limit', path: ['input'] }],
          message: 'selfcheck payload too large',
          type: 'invalid_request_error',
        },
      },
      headers: { 'retry-after': '11' },
      status: 413,
    })

    const jsonPost = (body: unknown): LocalRequestOptions => ({
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })

    const generator = await requestAccountRoute(port, DEFAULT_ACCOUNT_HOSTNAME, '/v1/responses', jsonPost({
      input: 'probe',
      max_output_tokens: 1,
      model: '__selfcheck_missing_model__',
      stream: true,
    }))
    assertHttpErrorEnvelope(generator, 'async-generator /v1/responses route', {
      body: {
        error: {
          message: 'The selected model could not be resolved.',
          param: 'model',
          type: 'invalid_request_error',
        },
      },
      status: 400,
    })

    const decisions = await requestAccountRoute(port, DEFAULT_ACCOUNT_HOSTNAME, '/v1/decisions', jsonPost({
      model: 'microsoft-decision-1',
      input: 'probe',
      questions: [{
        type: 'predicate',
        instructions: [{
          type: 'input_image',
          image_url: 'https://example.invalid/probe.png',
        }],
      }],
    }))
    assertHttpErrorEnvelope(decisions, 'decisions rejection', {
      body: {
        error: {
          code: 'unsupported_decisions_image',
          message: 'Image input is not supported by System One models.',
          type: 'translation_error',
        },
      },
      status: 400,
    })

    const requestSystemOne = (state: unknown) => requestAccountRoute(
      port,
      DEFAULT_ACCOUNT_HOSTNAME,
      '/v1/systemone',
      jsonPost({ model: 'gpt-6-luna-decisions', state, questions: { probe: { type: 'noul' } } }),
    )
    assertHttpErrorEnvelope(await requestSystemOne('probe'), 'systemone model admission', {
      body: {
        error: {
          message: 'The selected model does not support the systemone endpoint.',
          param: 'model',
          type: 'invalid_request_error',
        },
      },
      status: 400,
    })
    assertHttpErrorEnvelope(await requestSystemOne(null), 'systemone state validation', {
      body: {
        error: {
          message: 'Invalid request payload',
          param: 'systemone',
          type: 'invalid_request_error',
          details: [{ path: ['state'], code: 'custom', message: 'Expected a string, object or array within the JSON size and depth limits' }],
        },
      },
      status: 400,
    })
  }
  finally {
    await listener?.close(true)
    resetAccountRuntimes()
  }
}

function assertHttpErrorEnvelope(
  result: HttpProbeResult,
  name: string,
  expected: { body: unknown, headers?: Record<string, string>, status: number },
): void {
  const contentType = result.headers.get('content-type') ?? ''
  assertProbe(
    contentType.startsWith('application/json'),
    `${name} returned content type ${JSON.stringify(contentType)}`,
  )
  assertProbe(
    result.headers.get('x-request-id') !== null,
    `${name} lost x-request-id at the transport boundary`,
  )
  assertProbe(result.status === expected.status, `${name} returned ${result.status}`)
  for (const [header, value] of Object.entries(expected.headers ?? {})) {
    assertProbe(
      result.headers.get(header) === value,
      `${name} lost ${header} at the transport boundary`,
    )
  }

  let payload: unknown
  try {
    payload = JSON.parse(result.body)
  }
  catch {
    throw new Error(`${name} returned a body that is not JSON: ${JSON.stringify(result.body)}`)
  }
  deepStrictEqual(payload, expected.body, `${name} changed the error envelope at the transport boundary`)
}
