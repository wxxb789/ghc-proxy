import { describe, expect, test } from 'bun:test'

import { ModelCache } from '~/state/model-cache'
import { matchesGlob } from '~/transform/model-rewrite'

import { buildModel, buildModelsResponse } from './helpers'

describe('ModelCache indexes', () => {
  test('findById reflects the latest cached catalog', () => {
    const cache = new ModelCache()
    cache.cacheModels(buildModelsResponse(buildModel('model-a'), buildModel('model-b')))
    expect(cache.findById('model-a')?.id).toBe('model-a')

    cache.cacheModels(buildModelsResponse(buildModel('model-c')))
    expect(cache.findById('model-a')).toBeUndefined()
    expect(cache.findById('model-c')?.id).toBe('model-c')
    expect(cache.getModelIdSet()?.has('model-b')).toBe(false)
  })

  test('clearModels empties every index', () => {
    const cache = new ModelCache()
    cache.cacheModels(buildModelsResponse(buildModel('model-a')))

    cache.clearModels()

    expect(cache.findById('model-a')).toBeUndefined()
    expect(cache.findByNormalizedId('model-a')).toBeUndefined()
    expect(cache.getModelIdSet()).toBeUndefined()
    expect(cache.getModelIds()).toEqual([])
  })

  test('findByNormalizedId resolves dash/dot equivalence', () => {
    const cache = new ModelCache()
    cache.cacheModels(buildModelsResponse(
      buildModel('claude-sonnet-4.5'),
      buildModel('claude-opus-4-7'),
    ))

    expect(cache.findByNormalizedId('claude-sonnet-4-5')).toBe('claude-sonnet-4.5')
    expect(cache.findByNormalizedId('claude-opus-4.7')).toBe('claude-opus-4-7')
    expect(cache.findByNormalizedId('claude-sonnet-4.5')).toBe('claude-sonnet-4.5')
    expect(cache.findByNormalizedId('unknown-model')).toBeUndefined()
  })
})

describe('matchesGlob', () => {
  test('matches repeatedly with the same result', () => {
    expect(matchesGlob('claude-*', 'claude-sonnet-4.5')).toBe(true)
    expect(matchesGlob('claude-*', 'claude-sonnet-4.5')).toBe(true)
    expect(matchesGlob('claude-*', 'gpt-5.4')).toBe(false)
  })

  test('escapes regex metacharacters in the pattern', () => {
    expect(matchesGlob('m(1)*', 'm(1)abc')).toBe(true)
    expect(matchesGlob('m(1)*', 'm1abc')).toBe(false)
    expect(matchesGlob('a.b*', 'a.bc')).toBe(true)
  })

  test('patterns without a star are exact matches', () => {
    expect(matchesGlob('claude-sonnet-4.5', 'claude-sonnet-4.5')).toBe(true)
    expect(matchesGlob('claude-sonnet-4.5', 'claude-sonnet-4-5')).toBe(false)
  })
})
