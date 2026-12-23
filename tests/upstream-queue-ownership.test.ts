import type { AccountRuntime } from '~/state'

import { describe, expect, spyOn, test } from 'bun:test'
import { compileAccountRouting } from '~/lib/account-routing'
import {
  configureAccountRuntimes,
  createAccountRuntime,
  resetAccountRuntimes,
} from '~/state'
import { configureUpstreamRequestQueue } from '~/targets'
import { UpstreamRequestQueue } from '~/targets/upstream-queue'

import { buildGptModel, buildModelsResponse } from './helpers'

function holdModelsResponse() {
  const entered = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Response>()
  return {
    entered: entered.promise,
    fetch: () => {
      entered.resolve()
      return response.promise
    },
    release: (model: string) => response.resolve(Response.json(buildModelsResponse(buildGptModel(model)))),
  }
}

function publishQueueRuntimes(control: AccountRuntime, ...others: Array<AccountRuntime>) {
  const runtimes = [control, ...others]
  const names = runtimes.map(runtime => runtime.name)
  configureAccountRuntimes(compileAccountRouting({
    baseHostname: 'localhost',
    defaultAccount: control.name,
    hostnames: Object.fromEntries(names.map(name => [`${name}.localhost`, name])),
  }, names), runtimes)
}

describe('account queue ownership', () => {
  test('stops broadcasting updates to replaced and removed runtimes without moving their work', async () => {
    const previousResponse = holdModelsResponse()
    const unchangedResponse = holdModelsResponse()
    const asFetch = (dispatch: () => Promise<Response>) => Object.assign(dispatch, { preconnect: fetch.preconnect })
    const unchanged = createAccountRuntime('default', { copilotToken: 'unchanged' }, { fetch: asFetch(unchangedResponse.fetch) })
    const previous = createAccountRuntime('work', { copilotToken: 'previous' }, { fetch: asFetch(previousResponse.fetch) })
    const replacementFetch = asFetch(async () => Response.json(buildModelsResponse(buildGptModel('replacement-model'))))
    const updateOptions = spyOn(UpstreamRequestQueue.prototype, 'updateOptions')
    const snapshot = spyOn(UpstreamRequestQueue.prototype, 'snapshot')

    try {
      configureUpstreamRequestQueue({ concurrency: 1, maxQueueDepth: 7 })
      publishQueueRuntimes(unchanged, previous)
      const previousWork = previous.target.getModels()
      const unchangedWork = unchanged.target.getModels()
      await Promise.all([previousResponse.entered, unchangedResponse.entered])
      expect(previous.target.getQueueSnapshot()).toMatchObject({ active: 1, concurrency: 1, maxPending: 7 })
      expect(unchanged.target.getQueueSnapshot()).toMatchObject({ active: 1, concurrency: 1, maxPending: 7 })

      for (let round = 0; round < 3; round++) {
        if (round > 0) {
          const next = createAccountRuntime('work')
          publishQueueRuntimes(unchanged, next)
          expect(next.target.getQueueSnapshot()).toMatchObject({ active: 0, concurrency: 1, maxPending: 7 })
        }

        const replacement = createAccountRuntime('work', { copilotToken: 'replacement' }, { fetch: replacementFetch })
        publishQueueRuntimes(unchanged, replacement)
        expect(replacement.target.getQueueSnapshot()).toMatchObject({ active: 0, concurrency: 1, maxPending: 7 })
        if (round === 0)
          await expect(replacement.target.getModels()).resolves.toMatchObject({ data: [{ id: 'replacement-model' }] })
        publishQueueRuntimes(unchanged)
        expect(unchanged.target.getQueueSnapshot()).toMatchObject({ active: 1, concurrency: 1, maxPending: 7 })
      }

      expect(previous.target.getQueueSnapshot().active).toBe(1)
      previousResponse.release('previous-model')
      await expect(previousWork).resolves.toMatchObject({ data: [{ id: 'previous-model' }] })
      expect(previous.target.getQueueSnapshot().active).toBe(0)
      expect(unchanged.target.getQueueSnapshot().active).toBe(1)

      updateOptions.mockClear()
      configureUpstreamRequestQueue({ concurrency: 3 })
      expect(updateOptions).toHaveBeenCalledTimes(1)
      snapshot.mockClear()
      expect(unchanged.target.getQueueSnapshot()).toMatchObject({ active: 1, concurrency: 3, maxPending: 7 })
      const unchangedQueue = snapshot.mock.contexts[0]

      const newRuntime = createAccountRuntime('work')
      publishQueueRuntimes(unchanged, newRuntime)
      expect(newRuntime.target.getQueueSnapshot()).toMatchObject({ active: 0, concurrency: 3, maxPending: 7 })
      const newQueue = snapshot.mock.contexts[1]

      updateOptions.mockClear()
      configureUpstreamRequestQueue({ maxQueueDepth: 8 })
      expect(updateOptions.mock.calls).toEqual([[{ maxQueueDepth: 8 }], [{ maxQueueDepth: 8 }]])
      expect(updateOptions.mock.contexts.filter(queue => queue === unchangedQueue)).toHaveLength(1)
      expect(updateOptions.mock.contexts.filter(queue => queue === newQueue)).toHaveLength(1)
      expect(newRuntime.target.getQueueSnapshot()).toMatchObject({ active: 0, concurrency: 3, maxPending: 8 })
      expect(unchanged.target.getQueueSnapshot()).toMatchObject({ active: 1, concurrency: 3, maxPending: 8 })

      unchangedResponse.release('unchanged-model')
      await expect(unchangedWork).resolves.toMatchObject({ data: [{ id: 'unchanged-model' }] })
      expect(unchanged.target.getQueueSnapshot().active).toBe(0)
    }
    finally {
      previousResponse.release('previous-model')
      unchangedResponse.release('unchanged-model')
      snapshot.mockRestore()
      updateOptions.mockRestore()
      configureUpstreamRequestQueue({ concurrency: 32, maxQueueDepth: 1_000 })
      resetAccountRuntimes()
    }
  })

  test('catches up a queue that missed an update before its runtime was published', () => {
    const control = createAccountRuntime('default')
    const updateOptions = spyOn(UpstreamRequestQueue.prototype, 'updateOptions')

    try {
      publishQueueRuntimes(control)
      configureUpstreamRequestQueue({ concurrency: 2 })
      const runtime = createAccountRuntime('work')
      expect(runtime.target.getQueueSnapshot().concurrency).toBe(2)

      updateOptions.mockClear()
      configureUpstreamRequestQueue({ concurrency: 3 })
      expect(updateOptions).toHaveBeenCalledTimes(1)
      expect(control.target.getQueueSnapshot().concurrency).toBe(3)
      publishQueueRuntimes(control, runtime)

      // Reading a target snapshot also syncs options, so check publication first.
      expect(updateOptions.mock.calls).toEqual([[{ concurrency: 3 }], [{ concurrency: 3 }]])
      expect(runtime.target.getQueueSnapshot().concurrency).toBe(3)
    }
    finally {
      updateOptions.mockRestore()
      resetAccountRuntimes()
      configureUpstreamRequestQueue({ concurrency: 32 })
    }
  })

  test('preserves defined overrides when a later update explicitly passes undefined', () => {
    const control = createAccountRuntime('default')

    try {
      publishQueueRuntimes(control)
      configureUpstreamRequestQueue({ concurrency: 2, maxQueueDepth: 7 })
      expect(control.target.getQueueSnapshot()).toMatchObject({ concurrency: 2, maxPending: 7 })
      const warmed = createAccountRuntime('work')
      expect(warmed.target.getQueueSnapshot()).toMatchObject({ concurrency: 2, maxPending: 7 })

      configureUpstreamRequestQueue({ concurrency: 3 })
      configureUpstreamRequestQueue({ concurrency: undefined })
      const fresh = createAccountRuntime('fresh')
      expect(fresh.target.getQueueSnapshot()).toMatchObject({ concurrency: 3, maxPending: 7 })
      configureUpstreamRequestQueue({ maxQueueDepth: 8 })
      publishQueueRuntimes(control, warmed, fresh)

      expect(control.target.getQueueSnapshot()).toMatchObject({ concurrency: 3, maxPending: 8 })
      expect(warmed.target.getQueueSnapshot()).toMatchObject({ concurrency: 3, maxPending: 8 })
      expect(fresh.target.getQueueSnapshot()).toMatchObject({ concurrency: 3, maxPending: 8 })
    }
    finally {
      resetAccountRuntimes()
      configureUpstreamRequestQueue({ concurrency: 32, maxQueueDepth: 1_000 })
    }
  })

  test('isolates concurrency slots across distinct upstream endpoints within the same target', async () => {
    const messagesHold = holdModelsResponse()
    const responsesHold = holdModelsResponse()
    const asFetch = (dispatch: (input: string | URL | Request) => Promise<Response>) =>
      Object.assign(dispatch, { preconnect: fetch.preconnect })

    const runtime = createAccountRuntime('default', { copilotToken: 'tok' }, {
      fetch: asFetch((input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('/v1/messages'))
          return messagesHold.fetch()
        return responsesHold.fetch()
      }),
    })

    try {
      configureUpstreamRequestQueue({ concurrency: 1 })
      publishQueueRuntimes(runtime)

      // Fill the 1-slot concurrency limit on /v1/messages.
      const messagesReq = runtime.target.ops.messages!({
        model: 'claude-opus-5.5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      })
      await messagesHold.entered

      // A request to /responses must proceed concurrently without waiting for /v1/messages.
      const responsesReq = runtime.target.ops.responses!({
        model: 'gpt-5.4',
        input: 'hi',
      })
      await responsesHold.entered

      expect(runtime.target.getQueueSnapshot()).toMatchObject({
        active: 2,
        concurrency: 1,
        pending: 0,
      })

      messagesHold.release('claude-opus-5.5')
      responsesHold.release('gpt-5.4')
      await Promise.all([messagesReq, responsesReq])
      expect(runtime.target.getQueueSnapshot().active).toBe(0)
    }
    finally {
      messagesHold.release('claude-opus-5.5')
      responsesHold.release('gpt-5.4')
      resetAccountRuntimes()
      configureUpstreamRequestQueue({ concurrency: 32 })
    }
  })
})
