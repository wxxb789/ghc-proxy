<script lang='ts'>
  import type { M365TargetSummary, MscAccount } from '@contract'
  import CodeBlock from '../../components/CodeBlock.svelte'
  import Icon from '../../components/Icon.svelte'
  import Lamp from '../../components/Lamp.svelte'
  import Panel from '../../components/Panel.svelte'
  import ReasonButton from '../../components/ReasonButton.svelte'
  import Tag from '../../components/Tag.svelte'
  import { removeTarget } from '../../lib/account-actions.svelte.ts'
  import { selectValue } from '../../lib/actions/selectValue.ts'
  import { formatClock } from '../../lib/format.ts'
  import {
    m365AccountCandidates,
    m365EndpointStatus,
    m365OnboardingAvailable,
    m365RegisterAccount,
    m365SelectedAccount,
    m365TargetAction,
    registerM365,
    saveM365Endpoint,
    saveM365Hostname,
    selectM365Account,
    signInM365,
  } from '../../lib/m365-actions.svelte.ts'
  import { m365ActiveTarget, m365StatusText, m365TargetList, probeM365, selectM365TargetTab } from '../../lib/m365-load.svelte.ts'
  import { buildHash } from '../../lib/router.svelte.ts'
  import { app } from '../../lib/store.svelte.ts'

  const m365 = app.m365
  const busy = app.busy
  const view = $derived(m365.view)
  const targets = $derived(m365TargetList(view))
  const active = $derived(m365ActiveTarget(view))
  const onboarding = $derived(m365OnboardingAvailable())
  const locked = $derived(!onboarding || busy.m365Target)
  const endpoints = $derived(view?.endpoints ?? [])
  const brokerAccounts = $derived(m365.probe?.accounts ?? [])
  const registerAccount = $derived(m365RegisterAccount())
  const candidates = $derived(m365AccountCandidates())
  const selectedAccount = $derived(m365SelectedAccount(candidates))
  const signInBlocked = $derived(!(active?.endpoint ?? view?.endpoint) || (!!m365.probe && (!m365.probe.platformSupported || !m365.probe.brokerAvailable)))
  const unavailable = $derived((active?.availability ?? view?.availability)?.status === 'unavailable')
  const routing = $derived(view?.routing ?? [])
  const removeReason = $derived.by(() => {
    if (!active)
      return null
    if (routing.length <= 1)
      return 'The M365 target is the only target and cannot be removed.'
    if (routing.some(row => row.target === active.name && row.isDefault))
      return 'Choose another default target before removing the M365 target.'
    return null
  })
  const statusResting = $derived(!!view && !m365.statusIsError && (view.registered || onboarding) && m365.status === m365StatusText(view))

  function summaryParts(state: M365TargetSummary): string[] {
    const parts: string[] = []
    if (state.username)
      parts.push(state.username)
    else if (state.account)
      parts.push(state.account.includes('@') ? state.account : `account ${state.account.slice(0, 12)}…`)
    parts.push(`${state.modelCount} models`)
    if (state.tokenExpiresAt)
      parts.push(`token until ${formatClock(state.tokenExpiresAt, false)}`)
    return parts
  }

  const accountLabel = (account: MscAccount) => `${account.upn || 'Email unavailable'} — ${account.homeAccountId.slice(0, 12)}… (${account.environment})`

  /** Every form handler prevents the default submission (`form-action 'none'`). */
  const submit = (action: () => unknown) => (event: SubmitEvent) => {
    event.preventDefault()
    void action()
  }
</script>

{#snippet accountOptions(accounts: MscAccount[])}
  {#each accounts as account (account.homeAccountId)}
    <option value={account.homeAccountId} title={account.homeAccountId}>{accountLabel(account)}</option>
  {/each}
{/snippet}

<Panel title='M365 Copilot target' id='m365-panel' headingId='m365-h'>
  {#snippet meta()}
    {#if active}
      <Tag value={active.availability?.status ?? 'unknown'} domain='availability' />
    {:else if view}
      <Tag value={onboarding ? 'not added' : 'unavailable'} tone='hollow' />
    {/if}
  {/snippet}

  <div class='m365'>
    <p id='m365-status' class={['status-line', m365.statusIsError && 'is-error', m365.status === 'Working…' && 'is-busy', m365.status === 'Saved.' && 'is-ok', statusResting && 'sr-only']}
       role='status' aria-live='polite'>{m365.status}</p>

    {#if view}
      {#if view.registered && onboarding}
        <div class='m365-target-bar' role='tablist' aria-label='M365 targets'>
          {#each targets as item (item.name)}
            <button
              type='button'
              role='tab'
              class={['btn sm', !m365.addingTarget && active?.name === item.name ? 'primary' : 'secondary']}
              aria-selected={!m365.addingTarget && active?.name === item.name}
              onclick={() => selectM365TargetTab(item.name)}
            >
              <span class='mono'>{item.name}</span>
              <span class='muted'>({item.hostname})</span>
            </button>
          {/each}
          <button
            id='m365-add-another'
            type='button'
            class={['btn sm', m365.addingTarget ? 'primary' : 'ghost']}
            aria-pressed={m365.addingTarget}
            onclick={() => {
              m365.addingTarget = !m365.addingTarget
              if (m365.addingTarget) {
                m365.drafts.registerTarget ||= `m365-${targets.length + 1}`
                m365.drafts.registerHostname = `${m365.drafts.registerTarget}.localhost`
                m365.drafts.registerEndpoint ||= endpoints[0] ?? ''
                if (!brokerAccounts.length && !busy.m365Probe)
                  void probeM365()
              }
            }}
          >
            {m365.addingTarget ? 'Cancel new target' : '+ Add M365 target'}
          </button>
        </div>
      {/if}

      <div class='m365-cols'>
        <div class='stack'>
          {#if view.registered && active && !m365.addingTarget}
            <div id='m365-active' class='stack'>
              <p id='m365-summary' class='mono'>{summaryParts(active).join(' · ')}</p>
              {#if unavailable}
                <div class='callout tone-bad'><Icon name='x' /><p class='callout-text'>{active.availability?.cause || 'The target is unavailable.'}</p></div>
              {/if}

              <form id='m365-form' class='m365-form' onsubmit={submit(selectM365Account)}>
                <label class='field'>Broker account
                  <span class='select'>
                    <select id='m365-account' title={selectedAccount} {@attach selectValue(selectedAccount, candidates)} onchange={event => m365.drafts.account = event.currentTarget.value}>
                      {@render accountOptions(candidates)}
                    </select>
                  </span>
                </label>
                <button type='submit' class='btn secondary' aria-busy={busy.m365Account || undefined} disabled={!candidates.length || busy.m365Account}>Use this account</button>
                <button type='button' class='btn secondary' aria-busy={busy.m365Probe || undefined} disabled={busy.m365Probe || busy.m365Target} onclick={probeM365}>Refresh broker accounts</button>
              </form>

              <form id='m365-hostname-form' class='m365-form' onsubmit={submit(saveM365Hostname)}>
                <label class='field'>Hostname
                  <input id='m365-hostname' type='text' maxlength='253' required autocomplete='off' class='mono'
                         value={m365.drafts.hostname} oninput={(event) => {
                           m365.drafts.hostname = event.currentTarget.value
                           m365.dirty.hostname = true
                         }}>
                </label>
                <button type='submit' class='btn secondary' aria-busy={busy.m365Hostname || undefined} disabled={busy.m365Hostname}>Save hostname</button>
              </form>

              <!-- Only when Targets can't list them (409): otherwise these rows copy the Targets table. -->
              {#if app.accountsMode === 'unavailable'}
                <div>
                  <h3 class='label'>Routing</h3>
                  {#if routing.length}
                    <ul id='m365-routing' class='routing'>
                      {#each routing as row (row.target)}
                        <li><span class='mono'>{row.target} → {row.hostname}</span> <Tag kind='outline' value={row.kind === 'm365' ? 'M365' : 'GitHub'} /> {#if row.isDefault}<Tag kind='outline' value='default' />{/if}</li>
                      {/each}
                    </ul>
                  {:else}
                    <p id='m365-routing' class='muted'>No targets registered yet.</p>
                  {/if}
                </div>
              {/if}

              {#if active.models.length}
                <div>
                  <h3 class='label'>Models</h3>
                  <!-- Index keys: the gateway catalog does not guarantee unique ids. -->
                  <p id='m365-models' class='m365-models'>{#each active.models as id, index (index)}<Tag kind='mono' value={id} />{/each}</p>
                  <a class='hint' href={buildHash('models', { target: active.name })}>View details in Models</a>
                </div>
              {/if}

              <div>
                <h3 class='label'>Client environment</h3>
                <CodeBlock id='m365-client' label='Client environment'
                           text={`ANTHROPIC_BASE_URL=${active.client?.baseUrl ?? ''}\nANTHROPIC_AUTH_TOKEN=dummy-token\nANTHROPIC_MODEL=${active.client?.model ?? ''}`} />
                <p class='hint'>{active.protocol === 'sbt' ? 'SBT serves Anthropic Messages (/v1/messages), OpenAI Responses (/v1/responses), and Chat Completions (/v1/chat/completions).' : 'Loki serves Anthropic Messages (/v1/messages) and OpenAI Responses (/v1/responses).'}</p>
              </div>
            </div>
          {:else if view.registered && m365.addingTarget}
            <div id='m365-add-target-panel' class='stack'>
              <p class='hint'>Add another M365 target with its own account, upstream endpoint, and dedicated hostname so multiple endpoints can be used simultaneously.</p>
              <form id='m365-register-form' class='m365-form' onsubmit={submit(registerM365)}>
                <label class='field'>Target name
                  <input id='m365-register-target' type='text' maxlength='64' required autocomplete='off' class='mono' placeholder='m365-sbt'
                         value={m365.drafts.registerTarget} oninput={(event) => {
                           const name = event.currentTarget.value
                           m365.drafts.registerTarget = name
                           m365.drafts.registerHostname = name.trim() ? `${name.trim()}.localhost` : ''
                         }}>
                </label>
                <label class='field'>Hostname
                  <input id='m365-register-hostname' type='text' maxlength='253' required autocomplete='off' class='mono'
                         value={m365.drafts.registerHostname} oninput={event => m365.drafts.registerHostname = event.currentTarget.value}>
                </label>
                <label class='field'>Upstream endpoint
                  <span class='select'>
                    <select id='m365-register-endpoint' class='mono' required
                            {@attach selectValue(m365.drafts.registerEndpoint, endpoints)} onchange={event => m365.drafts.registerEndpoint = event.currentTarget.value}>
                      {#each endpoints as endpoint (endpoint)}<option value={endpoint} title={endpoint}>{endpoint}</option>{/each}
                    </select>
                  </span>
                </label>
                <label class='field'>Broker account
                  <span class='select'>
                    <select id='m365-register-account' title={registerAccount}
                            {@attach selectValue(registerAccount, brokerAccounts)} onchange={event => m365.drafts.registerAccount = event.currentTarget.value}>
                      {#if !brokerAccounts.length}<option value=''>Default broker account</option>{/if}
                      {@render accountOptions(brokerAccounts)}
                    </select>
                  </span>
                </label>
                <button id='m365-register' type='submit' class='btn primary' aria-busy={m365TargetAction.current === 'register' || undefined} disabled={locked || !m365.drafts.registerEndpoint}>Add M365 target</button>
                <button type='button' class='btn secondary' aria-busy={busy.m365Probe || undefined} disabled={busy.m365Probe || busy.m365Target} onclick={probeM365}>Refresh broker accounts</button>
              </form>
            </div>
          {:else}
            <ol id='m365-absent' class='steps stack'>
              <li class='stack'>
                <p>Serve M365 next to your GitHub accounts on this same port. Requires Windows, a configured provider endpoint, and a work account with M365 Copilot access.</p>
                <div>
                  <ReasonButton reason={onboarding ? (busy.m365Target ? 'An M365 target change is in progress.' : null) : view.onboarding.reason ?? 'Onboarding is unavailable for this process.'} busy={busy.m365Probe} onclick={probeM365}>Check prerequisites</ReasonButton>
                </div>
              </li>
              <li>If your work account isn't listed, sign in with Microsoft.</li>
              {#if brokerAccounts.length}
                <li>
                  <form id='m365-register-form' class='m365-form' onsubmit={submit(registerM365)}>
                    <label class='field'>Broker account
                      <span class='select'>
                        <select id='m365-register-account' title={registerAccount}
                                {@attach selectValue(registerAccount, brokerAccounts)} onchange={event => m365.drafts.registerAccount = event.currentTarget.value}>
                          {@render accountOptions(brokerAccounts)}
                        </select>
                      </span>
                    </label>
                    <label class='field'>Hostname
                      <input id='m365-register-hostname' type='text' maxlength='253' required autocomplete='off' class='mono' value={m365.drafts.registerHostname} oninput={event => m365.drafts.registerHostname = event.currentTarget.value}>
                    </label>
                    <button id='m365-register' type='submit' class='btn primary' aria-busy={m365TargetAction.current === 'register' || undefined} disabled={locked || !view?.endpoint}>Add M365 target</button>
                  </form>
                </li>
              {/if}
            </ol>
          {/if}
        </div>

        <div class='stack'>
          <section class='stack' aria-labelledby='m365-endpoint-h'>
            <h3 id='m365-endpoint-h'>Upstream endpoint</h3>
            <form id='m365-endpoint-form' class='m365-form' onsubmit={submit(saveM365Endpoint)}>
              <label class='field'><span class='sr-only'>Upstream endpoint</span>
                <span class='select'>
                  <select id='m365-endpoint' class='mono' required disabled={locked} aria-describedby='m365-endpoint-warning' title={m365.drafts.endpoint}
                          {@attach selectValue(m365.drafts.endpoint, endpoints)} onchange={(event) => {
                            m365.drafts.endpoint = event.currentTarget.value
                            m365.dirty.endpoint = true
                          }}>
                    {#each endpoints as endpoint (endpoint)}<option value={endpoint} title={endpoint}>{endpoint}</option>{/each}
                  </select>
                </span>
              </label>
              <button id='m365-endpoint-save' type='submit' class='btn secondary' aria-busy={m365TargetAction.current === 'endpoint' || undefined} disabled={locked || busy.m365Probe || busy.m365SignIn}>Use endpoint</button>
            </form>
            <div class='callout tone-warn'>
              <Icon name='triangle' />
              <p id='m365-endpoint-warning' class='callout-text'>Your Microsoft access token is sent to the selected upstream. To add endpoints, edit provider-config.json and restart the proxy.</p>
            </div>
            <p id='m365-endpoint-status' class={['status-line', 'mono', m365EndpointStatus.tone && `is-${m365EndpointStatus.tone === 'ok' ? 'ok' : 'error'}`]}
               role='status' aria-live='polite'>{m365EndpointStatus.text}</p>
          </section>

          {#if onboarding}
            <section class='stack' aria-labelledby='m365-sign-in-h'>
              <h3 id='m365-sign-in-h'>Microsoft sign-in</h3>
              <form id='m365-sign-in-form' class='m365-form' onsubmit={submit(signInM365)}>
                <label class='field'><span>Account email <span class='optional'>(optional)</span></span>
                  <input id='m365-sign-in-upn' type='email' autocomplete='username' placeholder='you@company.com' aria-describedby='m365-sign-in-help' value={m365.drafts.signInUpn} oninput={event => m365.drafts.signInUpn = event.currentTarget.value}>
                </label>
                <button id='m365-sign-in' type='submit' class='btn secondary' aria-busy={busy.m365SignIn || undefined} disabled={signInBlocked || busy.m365SignIn || busy.m365Target} aria-describedby='m365-sign-in-help'>Sign in another M365 account</button>
              </form>
              <p id='m365-sign-in-help' class='hint'>Only Windows broker accounts are listed. Choose a work account with an M365 Copilot subscription.</p>
            </section>
          {/if}
          <div id='m365-readiness' class='readiness' role='status' aria-live='polite'>
            {#if m365.readiness.length}
              <ul>
                {#each m365.readiness as line, index (index)}
                  <li class={{ 'fg-bad': line.tone === 'bad' }}>{#if line.tone}<Lamp tone={line.tone} />{:else}<span class='lamp-slot'></span>{/if}{line.text}</li>
                {/each}
              </ul>
            {/if}
          </div>
        </div>
      </div>
      {#if view.registered && active && !m365.addingTarget}
        <div class='danger-zone'>
          <ReasonButton class='danger' reason={removeReason} busy={app.accountBusy[active.name] === 'remove'}
                        onclick={() => void removeTarget({ name: active.name, hostname: active.hostname ?? '' })}>Remove M365 target</ReasonButton>
        </div>
      {/if}
    {/if}
  </div>
</Panel>

<style>
  .m365 { display: grid; gap: var(--s-4); container-type: inline-size; }
  .m365-target-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); padding-bottom: var(--s-2); border-bottom: 1px solid var(--line); }
  .m365-cols { display: grid; gap: var(--s-6); }
  /* Panel ≥760 px = this container + border (2 × 1px) + panel-body padding (2 × --s-4); ≤900 always stacks (Target first). */
  @container (min-width: 726px) {
    .m365-cols { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  }
  @media (max-width: 900px) {
    .m365-cols { grid-template-columns: minmax(0, 1fr); }
  }
  .m365-form { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--s-2) var(--s-3); }
  .m365-form .field { flex: 1 1 14rem; min-width: 0; }
  .m365-form .field :is(input, select) { width: 100%; }
  /* The full gateway host stays readable beside the trust warning; Use endpoint wraps below. */
  #m365-endpoint-form .field { flex-basis: 100%; }
  .label { margin-bottom: var(--s-1); font-size: 12px; line-height: 16px; font-weight: 500; color: var(--text-2); }
  .routing { display: grid; gap: var(--s-1); }
  .m365-models { display: flex; flex-wrap: wrap; gap: var(--s-1); margin-bottom: var(--s-1); }
  .routing li, .readiness li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
  .readiness { display: grid; gap: var(--s-1); font-size: 12px; line-height: 16px; color: var(--text-2); }
  /* A toneless line keeps the lamp's 8 px slot, so every line's text starts at the same x. */
  .lamp-slot { flex: none; width: 8px; }
  .danger-zone { padding-top: var(--s-4); border-top: 1px solid var(--line); }
  #m365-summary { overflow-wrap: anywhere; color: var(--text-2); }
  @media (max-width: 560px) {
    .m365-form > .btn { width: 100%; }
  }
</style>
