import type { Model, ModelsResponse } from '~/types'

export const RESPONSES_ENDPOINT = '/responses' as const
export const MESSAGES_ENDPOINT = '/v1/messages' as const
export const SYSTEMONE_ENDPOINT = '/v1/systemone' as const
export const DECISIONS_ENDPOINT = '/v1/decisions' as const

/**
 * Models whose upstream `/v1/messages` endpoint rejects the `output_config`
 * field with "Extra inputs are not permitted".
 *
 * Verified via `scripts/probes/messages/output-config.ts` (2026-03-14); the
 * probe enumerates the live `/models` surface, so this list only ever covers
 * models that existed on the probe date. `claude-sonnet-4` was dropped
 * 2026-07-26 after leaving that surface.
 * When new models appear, re-run the probe and update this list.
 */
const MODELS_REJECTING_OUTPUT_CONFIG = new Set([
  'claude-sonnet-4.5',
  'claude-haiku-4.5',
])

/**
 * Models that advertise `structured_outputs` but cannot serve it on native
 * `/v1/messages`, because a Google Cloud organization policy blocks the feature
 * for the Vertex-served deployment:
 *
 *   Organization Policy constraint constraints/vertexai.allowedPartnerModelFeatures
 *   violated for `projects/<id>` attempting to use a disallowed feature
 *   structured_outputs for Partner model claude-opus-4-7
 *
 * Probed 2026-07-26 (`scripts/probes/messages/output-format.ts`). This is an
 * account-scoped policy rather than a protocol limit — it names a specific GCP
 * project, so another Copilot subscriber may see different results, and the
 * policy can be changed without notice. It is therefore an explicit ID list
 * bounded in time, not a rule derived from the payload shape: re-run the probe
 * when models change, and delete entries that start passing.
 */
const MODELS_BLOCKING_NATIVE_STRUCTURED_OUTPUT = new Set([
  'claude-opus-4.7',
  'claude-sonnet-4.6',
])

export function normalizeModelId(modelId: string): string {
  return modelId.replaceAll('.', '-')
}

export class ModelCache {
  private models?: ModelsResponse
  private byId?: ReadonlyMap<string, Model>
  private byNormalizedId?: ReadonlyMap<string, string>
  private idSet?: ReadonlySet<string>
  private vsCodeVersion?: string

  cacheModels(models: ModelsResponse): void {
    this.models = models
    const byId = new Map<string, Model>()
    const byNormalizedId = new Map<string, string>()
    for (const model of models.data) {
      byId.set(model.id, model)
      const normalized = normalizeModelId(model.id)
      if (!byNormalizedId.has(normalized)) {
        byNormalizedId.set(normalized, model.id)
      }
    }
    this.byId = byId
    this.byNormalizedId = byNormalizedId
    this.idSet = new Set(byId.keys())
  }

  clearModels(): void {
    this.models = undefined
    this.byId = undefined
    this.byNormalizedId = undefined
    this.idSet = undefined
  }

  getModels(): ModelsResponse | undefined {
    return this.models
  }

  setVSCodeVersion(version: string): void {
    this.vsCodeVersion = version
  }

  clearVSCodeVersion(): void {
    this.vsCodeVersion = undefined
  }

  getVSCodeVersion(): string | undefined {
    return this.vsCodeVersion
  }

  findById(modelId: string): Model | undefined {
    return this.byId?.get(modelId)
  }

  /**
   * Resolve a model ID with dash/dot equivalence, e.g. the catalog's
   * `claude-sonnet-4.5` for a client-sent `claude-sonnet-4-5`.
   * Returns the exact request when it already names a cached model.
   */
  findByNormalizedId(modelId: string): string | undefined {
    if (!this.models)
      return undefined
    if (this.byId?.has(modelId))
      return modelId
    return this.byNormalizedId?.get(normalizeModelId(modelId))
  }

  getModelIds(): Array<string> {
    return this.models?.data.map(model => model.id) ?? []
  }

  getModelIdSet(): ReadonlySet<string> | undefined {
    return this.idSet
  }

  supportsEndpoint(model: Model | undefined, endpoint: string): boolean {
    return model?.supported_endpoints?.includes(endpoint) ?? false
  }

  isImageOnlyModel(model: Model | undefined): boolean {
    return (this.supportsEndpoint(model, '/v1/images/generations')
      || this.supportsEndpoint(model, '/v1/images/edits'))
    && !this.supportsEndpoint(model, '/chat/completions')
    && !this.supportsEndpoint(model, MESSAGES_ENDPOINT)
    && !this.supportsEndpoint(model, RESPONSES_ENDPOINT)
  }

  supportsToolCalls(model: Model | undefined): boolean {
    return model?.capabilities?.supports?.tool_calls ?? false
  }

  supportsAdaptiveThinking(model: Model | undefined): boolean {
    return model?.capabilities?.supports?.adaptive_thinking ?? false
  }

  supportsVision(model: Model | undefined): boolean {
    return model?.capabilities?.supports?.vision ?? false
  }

  supportsReasoningEffort(model: Model | undefined): boolean {
    return (model?.capabilities?.supports?.reasoning_effort?.length ?? 0) > 0
  }

  supportsOutputConfig(model: Model | undefined): boolean {
    if (!model)
      return true
    return !MODELS_REJECTING_OUTPUT_CONFIG.has(model.id)
  }

  supportsStructuredOutputs(model: Model | undefined): boolean {
    if (!model || MODELS_BLOCKING_NATIVE_STRUCTURED_OUTPUT.has(model.id)) {
      return false
    }
    return model.capabilities?.supports?.structured_outputs ?? false
  }
}

export const modelCache = new ModelCache()
