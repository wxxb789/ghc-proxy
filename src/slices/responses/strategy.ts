import type { CapiRequestContext } from '~/core/capi'
import type { ExecutionStrategy, SSEStreamChunk } from '~/lib/execution-strategy'
import type { RouteTarget, TargetCallContext } from '~/targets'
import type { ResponsesPayload, ResponsesResult } from '~/types'
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import consola from 'consola'

import { HTTPError } from '~/lib/error'
import { passthroughSSEChunk } from '~/lib/execution-strategy'
import { PATHS } from '~/lib/paths'
import { runtimeStore } from '~/state'
import { requireOp } from '~/targets'
import { isAsyncIterable } from '~/util/async-iterable'
import { isRecord } from '~/util/record'

interface StreamIdState {
  responseId?: string
  itemIdsByOutputIndex: Map<number, string>
}

interface ProcessedStreamChunk {
  data: string
  terminalResponse?: ResponsesResult
}

const TERMINAL_RESPONSE_EVENTS: Record<string, true> = {
  'response.completed': true,
  'response.incomplete': true,
  'response.failed': true,
}

/**
 * The one parse per SSE chunk on this hot path.
 *
 * Stabilizes response/item ids (upstream re-emits new ones mid-stream),
 * applies the emulator decorator, and recognizes a terminal response — the
 * three concerns that used to parse and re-serialize the same chunk up to
 * three times. A chunk with no mutation keeps its original bytes.
 */
function processStreamChunk(
  rawData: string,
  eventName: string | undefined,
  state: StreamIdState,
  mapResponse?: (response: ResponsesResult) => ResponsesResult,
): ProcessedStreamChunk {
  if (!rawData) {
    return { data: rawData }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawData)
  }
  catch {
    return { data: rawData }
  }
  // Valid JSON can still be `null`, a number, or a string; those carry no
  // response event and must pass through untouched.
  if (!isRecord(parsed)) {
    return { data: rawData }
  }

  let mutated = false
  const response = isRecord(parsed.response) ? parsed.response : undefined
  if (typeof response?.id === 'string') {
    if (!state.responseId) {
      state.responseId = response.id
    }
    else if (response.id !== state.responseId) {
      response.id = state.responseId
      mutated = true
    }
  }

  if (eventName === 'response.output_item.added' || eventName === 'response.output_item.done') {
    const outputIndex = typeof parsed.output_index === 'number' ? parsed.output_index : undefined
    const item = isRecord(parsed.item) ? parsed.item : undefined
    if (outputIndex !== undefined && typeof item?.id === 'string') {
      const stableId = state.itemIdsByOutputIndex.get(outputIndex)
      if (!stableId) {
        state.itemIdsByOutputIndex.set(outputIndex, item.id)
      }
      else if (item.id !== stableId) {
        item.id = stableId
        mutated = true
      }
    }
  }

  if (typeof parsed.output_index === 'number' && typeof parsed.item_id === 'string') {
    const stableId = state.itemIdsByOutputIndex.get(parsed.output_index)
    if (stableId && parsed.item_id !== stableId) {
      parsed.item_id = stableId
      mutated = true
    }
  }

  if (mapResponse && response) {
    parsed.response = mapResponse(response as unknown as ResponsesResult)
    mutated = true
  }

  const terminalResponse
    = typeof parsed.type === 'string'
      && TERMINAL_RESPONSE_EVENTS[parsed.type] === true
      && isRecord(parsed.response)
      ? parsed.response as unknown as ResponsesResult
      : undefined

  return {
    data: mutated ? JSON.stringify(parsed) : rawData,
    terminalResponse,
  }
}

export function createResponsesPassthroughStrategy(
  routeTarget: RouteTarget,
  payload: ResponsesPayload,
  options: TargetCallContext & {
    vision: boolean
    initiator: 'user' | 'agent'
    requestContext: Partial<CapiRequestContext>
    signal: AbortSignal
    mapResponse?: (response: ResponsesResult) => ResponsesResult
    onTerminalResponse?: (response: ResponsesResult) => void
    onStreamEndWithoutTerminal?: () => void
  },
): ExecutionStrategy<ResponsesResult | AsyncIterable<SSEStreamChunk>, SSEStreamChunk> {
  const tracker: StreamIdState = { itemIdsByOutputIndex: new Map() }
  let terminalResponseSeen = false

  return {
    async execute() {
      try {
        return await requireOp(routeTarget, 'responses')(payload, options) as ResponsesResult | AsyncIterable<SSEStreamChunk>
      }
      catch (error) {
        if (runtimeStore.dumpFailedPayloads && error instanceof HTTPError && error.status === 400) {
          dumpFailedPayload(payload, error).catch(() => {})
        }
        throw error
      }
    },

    isStream(result): result is AsyncIterable<SSEStreamChunk> {
      return Boolean(payload.stream) && isAsyncIterable(result)
    },

    translateResult(result) {
      const response = result as ResponsesResult
      const mapped = options.mapResponse ? options.mapResponse(response) : response
      // The callback combines metadata observation with optional emulator
      // persistence. It remains synchronous and process-local.
      options.onTerminalResponse?.(mapped)
      return mapped
    },

    translateStreamChunk(chunk) {
      const processed = processStreamChunk(chunk.data ?? '', chunk.event, tracker, options.mapResponse)
      if (processed.terminalResponse) {
        terminalResponseSeen = true
        options.onTerminalResponse?.(processed.terminalResponse)
      }
      return passthroughSSEChunk(chunk, processed.data)
    },

    onStreamDone() {
      if (!terminalResponseSeen)
        options.onStreamEndWithoutTerminal?.()
      return null
    },
  }
}

const MAX_DUMPS = 20
const TIMESTAMP_CHARS_RE = /[:.]/g
const DUMP_FILE_RE = /^\d{3}-/

async function dumpFailedPayload(payload: unknown, error: HTTPError): Promise<void> {
  try {
    const dumpDir = join(PATHS.APP_DIR, 'dumps')
    await mkdir(dumpDir, { recursive: true, mode: 0o700 })
    const now = new Date().toISOString()
    const ts = now.replace(TIMESTAMP_CHARS_RE, '-')
    const file = join(dumpDir, `${error.status}-${ts}.json`)
    await writeFile(file, JSON.stringify({
      timestamp: now,
      error: { status: error.status, message: error.message },
      payload,
    }, null, 2), { mode: 0o600 })
    consola.warn(`Dumped failed /responses payload → ${file}`)
    const files = await readdir(dumpDir)
    const dumps = files.filter(f => DUMP_FILE_RE.test(f) && f.endsWith('.json')).sort()
    if (dumps.length > MAX_DUMPS) {
      await Promise.all(dumps.slice(0, dumps.length - MAX_DUMPS).map(f => unlink(join(dumpDir, f)).catch(() => {})))
    }
  }
  catch {
    // Never let dump logic affect the request
  }
}
