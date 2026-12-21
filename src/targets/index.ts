export { requireOp } from './capabilities'
export { createRouteTarget } from './factory'
export type { RouteTargetFactoryDeps } from './factory'
export { createGitHubCopilotTarget } from './github-copilot'
export type { GitHubCopilotTargetDeps } from './github-copilot'
export { createM365LokiTarget } from './m365-loki'
export { createM365SbtTarget } from './m365-sbt'
export type { M365TargetDeps } from './m365-shared'
export { configureUpstreamRequestQueue } from './queue-registry'
export { isNonStreamingChatResponse } from './types'
export type {
  ChatCompletionsCallOptions,
  ChatCompletionsFace,
  DecisionsFace,
  EmbeddingsFace,
  ImagesFace,
  MessagesCallOptions,
  MessagesFace,
  ResourceCallOptions,
  ResponseResourcesFace,
  ResponsesCallOptions,
  ResponsesFace,
  RouteTarget,
  RouteTargetHealth,
  RouteTargetMetadata,
  RouteTargetPolicy,
  RouteTargetSummary,
  StreamableResult,
  SystemOneCallOptions,
  SystemOneFace,
  TargetCallContext,
  TargetReadiness,
  UpstreamCapability,
  UpstreamErrorMapper,
  UpstreamOps,
} from './types'
