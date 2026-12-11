import { afterEach, describe, expect, jest, test } from 'bun:test'

import { CopilotClient } from '~/clients'
import {
  COPILOT_REFRESH_RETRY_DELAY_MS,
  copilotRefreshDelayMs,
  MIN_COPILOT_REFRESH_DELAY_MS,
  nextCopilotRefreshDelayMs,
  refreshCopilotTokenOnDemand,
} from '~/clients/copilot-token'
import { UpstreamRequestQueue } from '~/clients/upstream-queue'

const TOKEN_RESPONSE = {
  token: 'fresh-token',
  expires_at: Math.floor(Date.now() / 1000) + 1_800,
  refresh_in: 1_800,
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function stubGitHubTokenFetch(onToken?: () => void, tokenResponse: object = TOKEN_RESPONSE) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith('/copilot_internal/v2/token')) {
      onToken?.()
      return Response.json(tokenResponse)
    }
    throw new Error(`Unexpected fetch: ${String(input)}`)
  }) as typeof fetch
}

function buildClient(
  auth: { githubToken?: string, copilotToken?: string, copilotTokenExpiresAt?: number },
  fetchImpl: typeof fetch,
) {
  return new CopilotClient(
    auth,
    { accountType: 'individual', vsCodeVersion: '1.99.0' },
    { fetch: fetchImpl },
  )
}

const payload = {
  model: 'gpt-5.6-sol',
  messages: [{ role: 'user' as const, content: 'hi' }],
}

const completion = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'gpt-5.6-sol',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
}

describe('copilot refresh scheduling', () => {
  test('recomputes the next delay from the refreshed token instead of the initial interval', () => {
    expect(copilotRefreshDelayMs(1_800)).toBe(1_740_000)
    expect(copilotRefreshDelayMs(120)).toBe(60_000)
    expect(nextCopilotRefreshDelayMs({ refreshed: true, refreshIn: 120 })).toBe(60_000)
    expect(nextCopilotRefreshDelayMs({ refreshed: true, refreshIn: 1_800 })).toBe(1_740_000)
  })

  test('floors a tiny refresh_in so a short-lived token cannot spin the timer', () => {
    expect(copilotRefreshDelayMs(10)).toBe(MIN_COPILOT_REFRESH_DELAY_MS)
  })

  test('retries a failed refresh quickly instead of waiting for the old TTL', () => {
    expect(nextCopilotRefreshDelayMs({ refreshed: false })).toBe(COPILOT_REFRESH_RETRY_DELAY_MS)
    expect(COPILOT_REFRESH_RETRY_DELAY_MS).toBeLessThan(60_000)
  })
})

describe('on-demand copilot token refresh', () => {
  test('refreshes an expired token before dispatching the request', async () => {
    let tokenFetches = 0
    stubGitHubTokenFetch(() => tokenFetches++)
    const authorizations: Array<string | null> = []
    const auth = {
      githubToken: 'github-token',
      copilotToken: 'expired-token',
      copilotTokenExpiresAt: Date.now() - 1,
    }
    const client = buildClient(auth, (async (_input, init) => {
      authorizations.push(new Headers(init?.headers).get('authorization'))
      return Response.json(completion)
    }) as typeof fetch)

    await client.createChatCompletions(payload)

    expect(tokenFetches).toBe(1)
    expect(authorizations).toEqual(['Bearer fresh-token'])
    expect(auth.copilotTokenExpiresAt).toBeGreaterThan(Date.now())
  })

  test('shares one refresh across concurrent 401s and retries each request once', async () => {
    let tokenFetches = 0
    stubGitHubTokenFetch(() => tokenFetches++)
    const authorizations: Array<string | null> = []
    const auth = {
      githubToken: 'github-token',
      copilotToken: 'stale-token',
      copilotTokenExpiresAt: Date.now() + 60_000,
    }
    const client = buildClient(auth, (async (_input, init) => {
      const authorization = new Headers(init?.headers).get('authorization')
      authorizations.push(authorization)
      return authorization === 'Bearer stale-token'
        ? new Response('unauthorized', { status: 401 })
        : Response.json(completion)
    }) as typeof fetch)

    const [first, second] = await Promise.all([
      client.createChatCompletions(payload),
      client.createChatCompletions(payload),
    ])

    expect(first).toMatchObject({ id: 'chatcmpl-1' })
    expect(second).toMatchObject({ id: 'chatcmpl-1' })
    expect(tokenFetches).toBe(1)
    expect(authorizations.filter(value => value === 'Bearer stale-token')).toHaveLength(2)
    expect(authorizations.filter(value => value === 'Bearer fresh-token')).toHaveLength(2)
  })

  test('retries a 401 against a rotated Copilot API base', async () => {
    stubGitHubTokenFetch(undefined, {
      ...TOKEN_RESPONSE,
      endpoints: { api: 'https://rotated.example.test/' },
    })
    const urls: string[] = []
    const auth = {
      githubToken: 'github-token',
      copilotToken: 'stale-token',
      copilotTokenExpiresAt: Date.now() + 60_000,
    }
    const client = new CopilotClient(
      auth,
      {
        accountType: 'individual',
        vsCodeVersion: '1.99.0',
        copilotApiBase: 'https://original.example.test',
      },
      {
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          urls.push(String(input))
          return new Headers(init?.headers).get('authorization') === 'Bearer stale-token'
            ? new Response('unauthorized', { status: 401 })
            : Response.json(completion)
        }) as typeof fetch,
      },
    )

    await client.createChatCompletions(payload)

    expect(urls).toEqual([
      'https://original.example.test/chat/completions',
      'https://rotated.example.test/chat/completions',
    ])
  })

  test('does not contact GitHub when the auth object has no GitHub token', async () => {
    let tokenFetches = 0
    globalThis.fetch = (async () => {
      tokenFetches++
      return Response.json(TOKEN_RESPONSE)
    }) as unknown as typeof fetch

    const refreshed = await refreshCopilotTokenOnDemand(
      { copilotToken: 'stale-token' },
      { accountType: 'individual' },
    )

    expect(refreshed).toBe(false)
    expect(tokenFetches).toBe(0)
  })

  test('starts the cooldown when the refresh finishes, not when it starts', async () => {
    jest.useFakeTimers()
    try {
      jest.setSystemTime(1_000)
      const gate = Promise.withResolvers<void>()
      let tokenFetches = 0
      globalThis.fetch = (async () => {
        tokenFetches++
        await gate.promise
        return Response.json(TOKEN_RESPONSE)
      }) as unknown as typeof fetch
      const auth = {
        githubToken: 'github-token',
        copilotToken: 'stale-token',
      }
      const config = { accountType: 'individual' as const }

      const first = refreshCopilotTokenOnDemand(auth, config)
      // The refresh is still running long after the 5s cooldown would have
      // expired had it been recorded at the start.
      jest.setSystemTime(60_000)
      gate.resolve()
      expect(await first).toBe(true)

      expect(await refreshCopilotTokenOnDemand(auth, config)).toBe(true)
      expect(tokenFetches).toBe(1)
    }
    finally {
      jest.useRealTimers()
    }
  })
})

describe('abortable on-demand refresh', () => {
  function stubSlowTokenFetch() {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    globalThis.fetch = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/copilot_internal/v2/token')) {
        started.resolve()
        await release.promise
        return Response.json(TOKEN_RESPONSE)
      }
      throw new Error(`Unexpected fetch: ${String(input)}`)
    }) as unknown as typeof fetch
    return { started: started.promise, release: release.resolve }
  }

  test('cancels a 401 wait on a slow refresh and frees the queue slot', async () => {
    const refresh = stubSlowTokenFetch()
    const requestQueue = new UpstreamRequestQueue({ concurrency: 1, maxRetries: 0 })
    const controller = new AbortController()
    const client = new CopilotClient(
      {
        githubToken: 'github-token',
        copilotToken: 'stale-token',
        copilotTokenExpiresAt: Date.now() + 60_000,
      },
      { accountType: 'individual', vsCodeVersion: '1.99.0' },
      {
        requestQueue,
        fetch: (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch,
      },
    )

    const pending = client.createChatCompletions(payload, { signal: controller.signal })
    await refresh.started
    expect(requestQueue.snapshot().active).toBe(0)

    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    refresh.release()
  })

  test('cancels an expired-token refresh before dispatch', async () => {
    const refresh = stubSlowTokenFetch()
    let upstreamCalls = 0
    const controller = new AbortController()
    const client = new CopilotClient(
      {
        githubToken: 'github-token',
        copilotToken: 'expired-token',
        copilotTokenExpiresAt: Date.now() - 1,
      },
      { accountType: 'individual', vsCodeVersion: '1.99.0' },
      {
        fetch: (async () => {
          upstreamCalls++
          return Response.json(completion)
        }) as unknown as typeof fetch,
      },
    )

    const pending = client.createChatCompletions(payload, { signal: controller.signal })
    await refresh.started
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(upstreamCalls).toBe(0)
    refresh.release()
  })
})
