<script lang='ts'>
  import type { ModelRewriteRule } from '@contract'
  import Panel from '../../components/Panel.svelte'
  import { api } from '../../lib/api.ts'
  import { refreshSelectedView } from '../../lib/poller.svelte.ts'
  import { app, faultMessage } from '../../lib/store.svelte.ts'

  const PRESETS: Array<{ label: string, from: string, to: string }> = [
    { label: 'Claude Opus → claude-opus-5.5', from: 'claude-opus-*', to: 'claude-opus-5.5' },
    { label: 'Claude Sonnet → claude-sonnet-5.5', from: 'claude-sonnet-*', to: 'claude-sonnet-5.5' },
    { label: 'Claude Haiku → claude-haiku-5.5', from: 'claude-haiku-*', to: 'claude-haiku-5.5' },
    { label: 'Codex / GPT-5 → gpt-5.4', from: 'gpt-5*', to: 'gpt-5.4' },
  ]

  let rules = $state<ModelRewriteRule[]>([])
  let dirty = $state(false)
  let saving = $state(false)
  let status = $state('')
  let statusTone = $state<'' | 'ok' | 'bad'>('')
  let lastSyncedKey = $state('')

  const serverRules = $derived(app.data.behavior?.modelRouting.rewrites ?? [])
  const knownModels = $derived(app.data.models?.models.map(model => model.id) ?? [])

  $effect(() => {
    const key = JSON.stringify(serverRules)
    if (!dirty && key !== lastSyncedKey) {
      rules = serverRules.map(rule => ({ ...rule }))
      lastSyncedKey = key
    }
  })

  function addRow(from = '', to = '') {
    rules = [...rules, { from, to }]
    dirty = true
    status = ''
    statusTone = ''
  }

  function removeRow(index: number) {
    rules = rules.filter((_, idx) => idx !== index)
    dirty = true
    status = ''
    statusTone = ''
  }

  function moveRow(index: number, delta: -1 | 1) {
    const nextIndex = index + delta
    if (nextIndex < 0 || nextIndex >= rules.length)
      return
    const copy = [...rules]
    const [moved] = copy.splice(index, 1)
    copy.splice(nextIndex, 0, moved!)
    rules = copy
    dirty = true
    status = ''
    statusTone = ''
  }

  function updateField(index: number, field: 'from' | 'to', value: string) {
    rules = rules.map((rule, idx) => (idx === index ? { ...rule, [field]: value } : rule))
    dirty = true
    status = ''
    statusTone = ''
  }

  function applyPreset(preset: { from: string, to: string }) {
    const existingIndex = rules.findIndex(rule => rule.from === preset.from)
    if (existingIndex >= 0) {
      rules = rules.map((rule, idx) => (idx === existingIndex ? { ...preset } : rule))
    }
    else {
      rules = [...rules, { from: preset.from, to: preset.to }]
    }
    dirty = true
    status = ''
    statusTone = ''
  }

  function resetDraft() {
    rules = serverRules.map(rule => ({ ...rule }))
    dirty = false
    status = ''
    statusTone = ''
  }

  async function save(event: SubmitEvent) {
    event.preventDefault()
    if (saving)
      return
    const cleaned = rules
      .map(rule => ({ from: rule.from.trim(), to: rule.to.trim() }))
      .filter(rule => rule.from.length > 0 || rule.to.length > 0)
    if (cleaned.some(rule => !rule.from || !rule.to)) {
      status = 'Every rule needs both a source pattern ("from") and a target model ("to").'
      statusTone = 'bad'
      return
    }
    saving = true
    status = 'Saving…'
    statusTone = ''
    try {
      const response = await api.saveModelRewrites({ modelRewrites: cleaned })
      rules = response.modelRewrites.map(rule => ({ ...rule }))
      lastSyncedKey = JSON.stringify(response.modelRewrites)
      dirty = false
      await refreshSelectedView('behavior')
      status = 'Saved. Rewrite rules apply immediately to new requests.'
      statusTone = 'ok'
    }
    catch (error) {
      status = faultMessage(error)
      statusTone = 'bad'
    }
    finally {
      saving = false
    }
  }
</script>

<Panel title='Model autocorrect rules' id='model-rewrites-panel' headingId='model-rewrites-h'>
  {#snippet meta()}
    <span>{rules.length} {rules.length === 1 ? 'rule' : 'rules'} · first match wins</span>
  {/snippet}
  {#snippet actions()}
    <button type='button' class='btn secondary sm' onclick={() => addRow()}>+ Add rule</button>
  {/snippet}

  <div class='rewrites stack'>
    <p class='hint'>
      Map incoming client model names (such as Claude Code or Codex defaults) to provider-specific model IDs.
      Use <code class='mono'>*</code> as a wildcard (for example <code class='mono'>claude-opus-*</code> → <code class='mono'>dev-exp-claude-opus-5.5</code>).
    </p>

    <div class='presets' aria-label='Quick presets'>
      <span class='muted preset-label'>Quick presets:</span>
      {#each PRESETS as preset (preset.from)}
        <button type='button' class='btn ghost sm' onclick={() => applyPreset(preset)}>{preset.label}</button>
      {/each}
    </div>

    <form id='model-rewrites-form' class='stack' onsubmit={save}>
      {#if rules.length === 0}
        <p id='model-rewrites-empty' class='muted'>No custom rewrite rules configured. Click "+ Add rule" or pick a preset above.</p>
      {:else}
        <div class='rule-list'>
          {#each rules as rule, index (index)}
            <div class='rule-row'>
              <label class='field'>
                <span class='sr-only'>From pattern {index + 1}</span>
                <input
                  type='text'
                  class='mono'
                  placeholder='From (e.g. claude-opus-*)'
                  required
                  autocomplete='off'
                  value={rule.from}
                  oninput={event => updateField(index, 'from', event.currentTarget.value)}
                >
              </label>
              <span class='arrow' aria-hidden='true'>→</span>
              <label class='field'>
                <span class='sr-only'>Target model {index + 1}</span>
                <input
                  type='text'
                  class='mono'
                  list='known-model-ids'
                  placeholder='To (e.g. dev-exp-claude-opus-5.5)'
                  required
                  autocomplete='off'
                  value={rule.to}
                  oninput={event => updateField(index, 'to', event.currentTarget.value)}
                >
              </label>
              <div class='rule-actions'>
                <button type='button' class='btn ghost sm' aria-label='Move rule {index + 1} up' disabled={index === 0} onclick={() => moveRow(index, -1)}>↑</button>
                <button type='button' class='btn ghost sm' aria-label='Move rule {index + 1} down' disabled={index === rules.length - 1} onclick={() => moveRow(index, 1)}>↓</button>
                <button type='button' class='btn ghost sm' aria-label='Remove rule {index + 1}' onclick={() => removeRow(index)}>Remove</button>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      {#if knownModels.length > 0}
        <datalist id='known-model-ids'>
          {#each knownModels as modelId (modelId)}<option value={modelId}></option>{/each}
        </datalist>
      {/if}

      <div class='form-foot'>
        <button id='model-rewrites-save' type='submit' class='btn primary' aria-busy={saving || undefined} disabled={saving || !dirty}>Save rules</button>
        {#if dirty}
          <button type='button' class='btn ghost' disabled={saving} onclick={resetDraft}>Discard changes</button>
        {/if}
        {#if status}
          <p id='model-rewrites-status' class={['status-line', statusTone === 'ok' && 'is-ok', statusTone === 'bad' && 'is-error']} role='status' aria-live='polite'>{status}</p>
        {/if}
      </div>
    </form>
  </div>
</Panel>

<style>
  .rewrites { gap: var(--s-3); }
  .presets { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-1); }
  .preset-label { font-size: 12px; margin-right: var(--s-1); }
  .rule-list { display: grid; gap: var(--s-2); }
  .rule-row { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto; align-items: center; gap: var(--s-2); }
  .rule-row .field { min-width: 0; }
  .rule-row input { width: 100%; }
  .arrow { color: var(--text-3); font-family: var(--font-mono); }
  .rule-actions { display: inline-flex; gap: var(--s-1); }
  .form-foot { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
  @media (max-width: 720px) {
    .rule-row { grid-template-columns: minmax(0, 1fr); }
    .arrow { display: none; }
  }
</style>
