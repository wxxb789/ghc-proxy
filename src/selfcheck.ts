#!/usr/bin/env node

import process from 'node:process'
import { defineCommand } from 'citty'

import { getTokenCount } from '~/lib/tokenizer'
import {
  probeAccountHostnameRouting,
  probeCredentialStoreMigrationContract,
  probeDashboardBundleContract,
  probeDashboardNodeListenerBoundary,
  probeDashboardNodeQuotaProjection,
  probeLegacySingleAccountRoutingMigration,
} from './selfcheck/account-dashboard-probes'
import {
  probeHttpErrorResponseContract,
  probeHttpErrorTransportContract,
  probeProtocolPayloadContract,
  probeServerLifecycleContract,
} from './selfcheck/http-probes'
import {
  probeCallerCancellation,
  probeConnectionErrorClassification,
  probeResponseBodyCancellation,
  probeResponseCommitBoundary,
} from './selfcheck/queue-probes'
import { probeResponsesChatCompletionsBridge } from './selfcheck/responses-bridge-probe'

interface RunSelfCheckOptions {
  json: boolean
}

interface EncodingProbe {
  encoding: string
  ok: boolean
  tokenCount?: number
  error?: string
}

interface RuntimeProbe {
  name: string
  ok: boolean
  error?: string
}

const PROBE_ENCODINGS = [
  'o200k_base',
  'cl100k_base',
  'p50k_base',
  'p50k_edit',
  'r50k_base',
] as const

const PROBE_MESSAGE = 'ghc-proxy selfcheck: probe text for tokenizer chunk load'

const PARALLEL_RUNTIME_PROBES = [
  ['server-lifecycle-contract', probeServerLifecycleContract],
  ['http-error-response-contract', probeHttpErrorResponseContract],
  ['connection-error-classification', probeConnectionErrorClassification],
  ['response-body-cancellation', probeResponseBodyCancellation],
  ['response-commit-boundary', probeResponseCommitBoundary],
  ['caller-cancellation', probeCallerCancellation],
  ['protocol-payload-contract', probeProtocolPayloadContract],
  ['credential-store-migration-contract', probeCredentialStoreMigrationContract],
  ['dashboard-bundle-contract', probeDashboardBundleContract],
  ['dashboard-node-listener-boundary', probeDashboardNodeListenerBoundary],
] as const

// Probes that swap process-global account runtimes or CopilotClient.prototype
// must execute sequentially in order.
const SEQUENTIAL_RUNTIME_PROBES = [
  ['account-hostname-routing', probeAccountHostnameRouting],
  ['legacy-single-account-routing-migration', probeLegacySingleAccountRoutingMigration],
  ['dashboard-node-quota-projection', probeDashboardNodeQuotaProjection],
  ['responses-chat-completions-bridge', probeResponsesChatCompletionsBridge],
  ['http-error-transport-contract', probeHttpErrorTransportContract],
] as const

async function probeEncoding(encoding: string): Promise<EncodingProbe> {
  try {
    const count = await getTokenCount(
      { messages: [{ role: 'user', content: PROBE_MESSAGE }] } as never,
      { id: `selfcheck-${encoding}`, capabilities: { tokenizer: encoding } } as never,
    )
    if (count.input <= 0) {
      // Zero tokens on non-empty input catches tsdown DCE stripping table-init side effects.
      throw new Error(`encoder for ${encoding} returned 0 tokens for non-empty input`)
    }
    return { encoding, ok: true, tokenCount: count.input }
  }
  catch (error) {
    return {
      encoding,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function runRuntimeProbe(
  name: string,
  probe: () => void | Promise<void>,
): Promise<RuntimeProbe> {
  try {
    await probe()
    return { name, ok: true }
  }
  catch (error) {
    return {
      name,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function runSelfCheck(options: RunSelfCheckOptions): Promise<void> {
  const probes = await Promise.all(PROBE_ENCODINGS.map(probeEncoding))
  const runtimeProbes: Array<RuntimeProbe> = await Promise.all(
    PARALLEL_RUNTIME_PROBES.map(([name, probe]) => runRuntimeProbe(name, probe)),
  )
  for (const [name, probe] of SEQUENTIAL_RUNTIME_PROBES) {
    runtimeProbes.push(await runRuntimeProbe(name, probe))
  }
  const failed = [...probes, ...runtimeProbes].filter(p => !p.ok)

  const result = {
    ok: failed.length === 0,
    probes,
    runtimeProbes,
    failedCount: failed.length,
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  }
  else {
    process.stdout.write(`ghc-proxy selfcheck — tokenizer dynamic-chunk load\n\n`)
    for (const probe of probes) {
      const mark = probe.ok ? 'ok ' : 'FAIL'
      const detail = probe.ok
        ? `tokens=${probe.tokenCount}`
        : `error=${probe.error}`
      process.stdout.write(`  [${mark}] ${probe.encoding.padEnd(12)} ${detail}\n`)
    }
    process.stdout.write(`\nghc-proxy runtime probes\n\n`)
    for (const probe of runtimeProbes) {
      const mark = probe.ok ? 'ok ' : 'FAIL'
      const detail = probe.ok ? '' : ` error=${probe.error}`
      process.stdout.write(`  [${mark}] ${probe.name}${detail}\n`)
    }
    const passed = probes.length + runtimeProbes.length - failed.length
    process.stdout.write(`\n${result.ok ? 'PASS' : 'FAIL'} — ${passed}/${probes.length + runtimeProbes.length} probes passed\n`)
  }

  if (!result.ok) {
    process.exitCode = 1
  }
}

export const selfcheck = defineCommand({
  meta: {
    name: 'selfcheck',
    description: 'Probe the packaged bundle for tokenizer and cross-runtime regressions.',
  },
  args: {
    json: {
      type: 'boolean',
      default: false,
      description: 'Output probe results as JSON',
    },
  },
  run({ args }) {
    return runSelfCheck({
      json: args.json,
    })
  },
})
