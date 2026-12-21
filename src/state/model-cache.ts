import type { Model, ModelsResponse } from '~/types'

export {
  DECISIONS_ENDPOINT,
  MESSAGES_ENDPOINT,
  RESPONSES_ENDPOINT,
  SYSTEMONE_ENDPOINT,
} from '~/core/capabilities'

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
}

export const modelCache = new ModelCache()
