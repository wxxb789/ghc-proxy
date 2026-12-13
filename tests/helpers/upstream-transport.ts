import type { UpstreamRequestQueueOptions } from '~/clients/upstream-queue'

import { CopilotClient } from '~/clients'
import { UpstreamRequestQueue } from '~/clients/upstream-queue'

type QueueDeps = NonNullable<ConstructorParameters<typeof UpstreamRequestQueue>[1]>

export function createDeterministicQueue(
  options: Partial<UpstreamRequestQueueOptions> = {},
  deps: Partial<QueueDeps> = {},
) {
  let now = 1_000
  const sleeps: number[] = []
  const queue = new UpstreamRequestQueue(
    { concurrency: 1, maxRetries: 3, baseDelayMs: 1, maxDelayMs: 1, ...options },
    {
      now: () => now,
      sleep: (ms) => {
        sleeps.push(ms)
        now += ms
        return Promise.resolve()
      },
      logger: { warn: () => {} },
      setTimeout: ((_cb: () => void) => undefined as unknown as ReturnType<typeof setTimeout>) as typeof setTimeout,
      clearTimeout: (() => {}) as typeof clearTimeout,
      ...deps,
    },
  )
  return {
    queue,
    sleeps,
    getNow: () => now,
    advanceNow: (ms: number) => {
      now += ms
    },
  }
}

export function createTestCopilotClient(
  fetchImpl: (...args: Parameters<typeof fetch>) => Promise<Response>,
  extraDeps: Omit<NonNullable<ConstructorParameters<typeof CopilotClient>[2]>, 'fetch'> = {},
): CopilotClient {
  return new CopilotClient(
    { copilotToken: 'test-token' },
    { accountType: 'individual', vsCodeVersion: '1.99.0' },
    {
      ...extraDeps,
      fetch: fetchImpl as unknown as typeof fetch,
    },
  )
}

export function createAbortableErrorStream(
  signal: AbortSignal | null | undefined,
  onStart?: () => void,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onStart?.()
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true })
    },
  })
}
