import type { AuthStore } from '~/state/auth'
import type { RouteTarget, TargetCallContext } from '~/targets'
import type { UpstreamRequestQueueOptions } from '~/targets/upstream-queue'

import { createAccountRuntime } from '~/state'
import { createGitHubCopilotTarget } from '~/targets'
import { UpstreamRequestQueue } from '~/targets/upstream-queue'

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

export function createTestGitHubTarget(
  fetchImpl: (...args: Parameters<typeof fetch>) => Promise<Response>,
  extraDeps: {
    queue?: UpstreamRequestQueue
    auth?: Partial<AuthStore>
  } = {},
): { target: RouteTarget, runtime: ReturnType<typeof createAccountRuntime>, defaultCall?: TargetCallContext } {
  const runtime = createAccountRuntime('test-github', {
    copilotToken: 'test-token',
    accountType: 'individual',
    ...extraDeps.auth,
  })
  runtime.models.setVSCodeVersion('1.99.0')
  const target = createGitHubCopilotTarget(runtime, {
    fetch: fetchImpl as unknown as typeof fetch,
    queue: extraDeps.queue,
  })
  runtime.target = target
  return { target, runtime }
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
