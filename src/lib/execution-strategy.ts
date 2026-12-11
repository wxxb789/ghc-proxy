export interface SSEOutput {
  id?: string
  event?: string
  data: string
}

export interface SSEStreamChunk {
  id?: number | string
  event?: string
  data?: string
}

export type ExecutionResult
  = | { kind: 'json', data: unknown }
    | { kind: 'stream', generator: AsyncGenerator<SSEOutput> }

export interface ExecutionStrategy<TResult, TChunk> {
  execute: () => Promise<TResult>
  isStream: (result: TResult) => result is TResult & AsyncIterable<TChunk>
  translateResult: (result: TResult) => unknown
  translateStreamChunk: (chunk: TChunk) => SSEOutput | SSEOutput[] | null
  onStreamDone?: () => SSEOutput | SSEOutput[] | null
  onStreamError?: (error: unknown) => SSEOutput | SSEOutput[] | null
  shouldBreakStream?: (chunk: TChunk) => boolean
}

/**
 * Strategy runner. Returns a discriminated union
 * instead of a framework-specific Response.
 */
export async function runStrategy<TResult, TChunk>(
  strategy: ExecutionStrategy<TResult, TChunk>,
  signal: {
    signal: AbortSignal
    clientSignal?: AbortSignal
    cleanup: () => void
  },
  observer?: { onStreamError?: (error: unknown) => void },
): Promise<ExecutionResult> {
  let cleanedUp = false
  const cleanup = () => {
    if (cleanedUp)
      return
    cleanedUp = true
    signal.cleanup()
  }

  let result: TResult
  try {
    result = await strategy.execute()
  }
  catch (error) {
    cleanup()
    throw error
  }

  if (!strategy.isStream(result)) {
    cleanup()
    return { kind: 'json', data: strategy.translateResult(result) }
  }

  // The returned generator's body does not run until the framework pulls the
  // first chunk. If the client aborts or the upstream deadline fires in that
  // window, the 30-minute timer would otherwise keep running until process
  // exit; the finally below is the only other caller.
  const unlinkAbort = linkStreamCleanup(signal, cleanup)

  async function* generateSSE(): AsyncGenerator<SSEOutput> {
    try {
      for await (const chunk of result as AsyncIterable<TChunk>) {
        const outputs = normalizeOutputs(strategy.translateStreamChunk(chunk))
        for (const output of outputs) {
          yield output
        }
        if (strategy.shouldBreakStream?.(chunk as TChunk)) {
          break
        }
      }
      const doneOutputs = normalizeOutputs(strategy.onStreamDone?.() ?? null)
      for (const output of doneOutputs) {
        yield output
      }
    }
    catch (error) {
      // Client cancellation is a delivery outcome, not an upstream failure.
      // Upstream timeouts (proxy-side abort) still reach both observability
      // and the strategy so the protocol can emit its normal SSE error event.
      if (!signal.clientSignal?.aborted) {
        observer?.onStreamError?.(error)
        const errOutputs = normalizeOutputs(strategy.onStreamError?.(error) ?? null)
        for (const output of errOutputs) {
          yield output
        }
      }
    }
    finally {
      unlinkAbort()
      cleanup()
    }
  }

  return { kind: 'stream', generator: generateSSE() }
}

function linkStreamCleanup(
  signal: { signal: AbortSignal, clientSignal?: AbortSignal },
  cleanup: () => void,
): () => void {
  const signals = [signal.signal, signal.clientSignal]
    .filter((candidate): candidate is AbortSignal => candidate !== undefined)
  const listening = signals.filter(candidate => !candidate.aborted)

  if (listening.length !== signals.length) {
    cleanup()
    return () => {}
  }

  for (const candidate of listening)
    candidate.addEventListener('abort', cleanup, { once: true })

  return () => {
    for (const candidate of listening)
      candidate.removeEventListener('abort', cleanup)
  }
}

function normalizeOutputs(value: SSEOutput | SSEOutput[] | null): SSEOutput[] {
  if (!value) {
    return []
  }
  return Array.isArray(value) ? value : [value]
}

/**
 * Creates an SSEOutput by copying SSE metadata fields from a raw chunk
 * and replacing the data field with the provided value.
 */
export function passthroughSSEChunk(chunk: SSEStreamChunk, data: string): SSEOutput {
  return {
    ...(chunk.event ? { event: chunk.event } : {}),
    ...(chunk.id !== undefined ? { id: String(chunk.id) } : {}),
    data,
  }
}
