import type { WhitespaceRunState } from '~/core/responses-upstream/function-call-stream-guard'

export interface FunctionCallStreamState {
  blockIndex: number
  toolCallId: string
  name: string
  whitespace: WhitespaceRunState
  started: boolean
  closed: boolean
}

export interface ResponsesStreamState {
  messageStartSent: boolean
  messageCompleted: boolean
  nextContentBlockIndex: number
  activeScalarBlockKey: string | null
  activeScalarBlockIndex: number | null
  blockHasDelta: Set<number>
  /** `"${output_index}:${summary_index}"` parts that already streamed a delta. */
  summaryPartHasDelta: Set<string>
  functionCallStateByOutputIndex: Map<number, FunctionCallStreamState>
}
