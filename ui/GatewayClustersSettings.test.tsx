// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayClustersSettings } from './GatewayClustersSettings'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]

// Routes by URL: the management API lives at the origin root, not under any
// cluster base path — the component must fetch '/api/clusters' verbatim.
function stubFetch(
  clusters: unknown = [{ name: 'alpha', url: '/c/alpha/', ready: true, context: 'ctx-one' }],
  adopt = () => Promise.resolve(new Response('{"name":"beta"}', { status: 201 })),
) {
  // Stored child-param overrides: PUT persists, the follow-up GET reflects
  // them so the panel re-renders the saved state after a restart.
  let childParamOverrides: Record<string, string> = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body as string | undefined })
      if (url === '/api/clusters?managed=1' && method === 'GET') return Response.json(clusters)
      if (url === '/api/clusters' && method === 'POST') return adopt()
      if (url === '/api/clusters/alpha' && method === 'DELETE') return Response.json({ removed: 'alpha' })
      if (url === '/api/clusters/alpha' && method === 'PATCH') return Response.json({ name: 'alpha', ready: false })
      if (url === '/api/child-params/catalog' && method === 'GET') {
        return Response.json({ params: [
          { key: 'debug-image', kind: 'image', label: 'Debug image', description: 'Debug containers.', default: 'registry.cn-beijing.aliyuncs.com/acs/busybox:latest' },
          { key: 'reachability-image', kind: 'image', label: 'Reachability probe image', description: 'Probe Job.', default: '' },
          { key: 'disable-exec', kind: 'bool', label: 'Disable exec', description: 'Turn off pod exec.', default: '' },
        ] })
      }
      if (url === '/api/clusters/alpha/child-params' && method === 'GET') {
        return Response.json({ params: [
          { key: 'debug-image', kind: 'image', label: 'Debug image', description: 'Debug containers.', default: 'registry.cn-beijing.aliyuncs.com/acs/busybox:latest', value: childParamOverrides['debug-image'] ?? '', effective: childParamOverrides['debug-image'] || 'registry.cn-beijing.aliyuncs.com/acs/busybox:latest' },
          { key: 'reachability-image', kind: 'image', label: 'Reachability probe image', description: 'Probe Job.', default: '', value: childParamOverrides['reachability-image'] ?? '', effective: childParamOverrides['reachability-image'] ?? '' },
          { key: 'disable-exec', kind: 'bool', label: 'Disable exec', description: 'Turn off pod exec.', default: '', value: childParamOverrides['disable-exec'] ?? '', effective: childParamOverrides['disable-exec'] ?? '' },
        ] })
      }
      if (url === '/api/clusters/alpha/child-params' && method === 'PUT') {
        childParamOverrides = (JSON.parse((init?.body as string) ?? '{}') as { params?: Record<string, string> }).params ?? {}
        return Response.json({ params: [] })
      }
      if (url === '/api/admins/me' && method === 'GET') return Response.json({ username: 'alice@example.com', admin: true })
      return new Response('unexpected', { status: 500 })
    }),
  )
}

beforeEach(() => {
  calls = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  client.clear()
  vi.unstubAllGlobals()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

async function render(active = true) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <GatewayClustersSettings active={active} />
      </QueryClientProvider>,
    )
  })
  // Let the clusters query's fetch promise settle before asserting.
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

function button(label: string): HTMLButtonElement {
  const el = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label))
  if (!el) throw new Error(`button not found: ${label}`)
  return el as HTMLButtonElement
}

async function click(label: string) {
  await act(async () => button(label).click())
}

async function clickAria(label: string) {
  const el = container.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement | null
  if (!el) throw new Error(`aria button not found: ${label}`)
  await act(async () => el.click())
}

// The adopt form is collapsed by default: the first "Adopt cluster" click
// opens it; once open, the same label matches the submit button.
async function openAdoptForm() {
  await click('Adopt cluster')
}

function inputByPlaceholder(placeholder: string): HTMLInputElement {
  const el = container.querySelector(`input[placeholder="${placeholder}"]`)
  if (!el) throw new Error(`input not found: ${placeholder}`)
  return el as HTMLInputElement
}

function kubeconfigInput(): HTMLTextAreaElement {
  const el = container.querySelector('textarea')
  if (!el) throw new Error('kubeconfig textarea not found')
  return el
}

async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
      'value',
    )?.set
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

// React's select onChange listens for 'change'; the edit panel's select
// renders before the adopt form's, hence index 0 when a panel is open.
async function selectMode(value: string, index = 0) {
  const el = [...container.querySelectorAll('select')][index] as HTMLSelectElement
  if (!el) throw new Error('auth mode select not found')
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    setter?.call(el, value)
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

const prometheusSwitch = 'Auto-discover Prometheus'
const psaSwitch = 'Require PodSecurity for ops'

function switchByName(label: string): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`)
  if (!el) throw new Error(`switch not found: ${label}`)
  return el
}

async function toggleSwitch(label: string) {
  await act(async () => switchByName(label).click())
}

// Bool launch parameters render as a checkbox keyed by the catalog label.
async function toggleParamCheckbox(label: string) {
  const el = container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null
  if (!el) throw new Error(`param checkbox not found: ${label}`)
  await act(async () => el.click())
}

function promUrlInputs(): HTMLInputElement[] {
  return [...container.querySelectorAll('input[placeholder="http://prometheus-server.monitoring:80"]')] as HTMLInputElement[]
}

// The trust-assertion checkbox is located by its label text — the edit
// panel may also render a "clear credential" checkbox before it.
async function toggleSingleClusterTrust() {
  const label = [...container.querySelectorAll('label')].find((l) => l.textContent?.includes('Trust single-cluster backend'))
  const box = label?.querySelector('input[type="checkbox"]') as HTMLInputElement | null
  if (!box) throw new Error('single-cluster trust checkbox not found')
  await act(async () => box.click())
}

function clusterLabelInput(): HTMLInputElement {
  return inputByPlaceholder('cluster=production')
}

describe('GatewayClustersSettings', () => {
  it('lists managed clusters from the gateway root API', async () => {
    stubFetch()
    await render()
    expect(calls.some((c) => c.url === '/api/clusters?managed=1' && c.method === 'GET')).toBe(true)
    expect(container.textContent).toContain('alpha')
    expect(container.textContent).toContain('context: ctx-one')
  })

  it('survives a non-array response instead of crashing', async () => {
    stubFetch({ not: 'an array' })
    await render()
    expect(container.textContent).toContain("Can't reach the gateway's cluster list")
  })

  // First-launch empty state suggests the one-click ROS entry that creates
  // the RAM user behind the global Aliyun AccessKey; gone once clusters exist.
  it('offers the ROS one-click RAM setup link only while no cluster is managed', async () => {
    stubFetch([])
    await render()
    expect(container.textContent).toContain('No clusters yet — adopt one below.')
    const link = [...container.querySelectorAll('a')].find((a) => a.textContent === 'Create the Radar RAM user via ROS')
    expect(link?.getAttribute('href')).toContain('templateUrl=https%3A%2F%2Fraw.githubusercontent.com%2Fvision4fun%2Fqadar%2Frefs%2Fheads%2Fmain%2Fdocs%2Fradar-ram-v2.ros.json')
    expect(link?.getAttribute('target')).toBe('_blank')
  })

  it('hides the ROS setup hint once a cluster is managed', async () => {
    stubFetch()
    await render()
    expect(container.textContent).not.toContain('Create the Radar RAM user via ROS')
  })

  it('adopts a cluster with name, kubeconfig and context', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(inputByPlaceholder('my-context'), 'ctx-two')
    await type(kubeconfigInput(), 'kind: Config')
    await click('Adopt cluster')
    const post = calls.find((c) => c.method === 'POST')
    expect(post?.url).toBe('/api/clusters')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({
      name: 'beta', kubeconfig: 'kind: Config', context: 'ctx-two',
      prometheusUrl: '', prometheusHeader: '',
      production: false, confirmPolicy: '', opsPsaExempt: false, params: {},
    })
  })

  it('shows the preflight rejection and keeps the adoption form available for retry', async () => {
    let respond!: (response: Response) => void
    stubFetch(undefined, () => new Promise<Response>(resolve => { respond = resolve }))
    await render()
    await openAdoptForm()
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(inputByPlaceholder('my-context'), 'ctx-two')
    await type(kubeconfigInput(), 'kind: Config')
    await click('Adopt cluster')
    expect(button('Checking cluster connection…').disabled).toBe(true)

    const message = 'The kubeconfig must allow listing RoleBindings across all namespaces (403).'
    await act(async () => respond(new Response(message, { status: 422 })))
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(message)
    expect(inputByPlaceholder('prod-eu').value).toBe('beta')
    expect(inputByPlaceholder('my-context').value).toBe('ctx-two')
    expect(kubeconfigInput().value).toBe('kind: Config')
    expect(button('Adopt cluster').disabled).toBe(false)
  })

  it('adopts a cluster with an optional Prometheus connection', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    // Auto-discovery is on by default: the manual form stays hidden.
    expect(promUrlInputs()).toHaveLength(0)
    expect(switchByName(prometheusSwitch).getAttribute('aria-checked')).toBe('true')
    await toggleSwitch(prometheusSwitch)
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await type(inputByPlaceholder('http://prometheus-server.monitoring:80'), 'http://prom.remote:9090')
    await type(inputByPlaceholder('Basic dXNlcjpwYXNz… or Bearer <token>'), 'Basic dXNlcjpwYXNz')
    await click('Adopt cluster')
    const post = calls.find((c) => c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toMatchObject({
      prometheusUrl: 'http://prom.remote:9090', prometheusHeader: 'Basic dXNlcjpwYXNz',
    })
  })

  // Operator trust assertions ride the adopt POST only when set; the two
  // forms are mutually exclusive (single-cluster trust disables the label).
  it('adopts with single-cluster trust asserted in one step', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await toggleSwitch(prometheusSwitch)
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await type(inputByPlaceholder('http://prometheus-server.monitoring:80'), 'http://prom.remote:9090')
    await toggleSingleClusterTrust()
    // The label input is disabled while single-cluster trust is on.
    expect(clusterLabelInput().disabled).toBe(true)
    await click('Adopt cluster')
    const post = calls.find((c) => c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toMatchObject({
      prometheusUrl: 'http://prom.remote:9090',
      prometheusSingleCluster: true, prometheusClusterLabel: '',
    })
  })

  it('adopts with a cluster label assertion', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await toggleSwitch(prometheusSwitch)
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await type(inputByPlaceholder('http://prometheus-server.monitoring:80'), 'http://prom.remote:9090')
    await type(clusterLabelInput(), 'cluster=production')
    await click('Adopt cluster')
    const post = calls.find((c) => c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toMatchObject({
      prometheusSingleCluster: false, prometheusClusterLabel: 'cluster=production',
    })
  })

  it('adopts a cluster with aliyun AK/SK derived to Basic in the browser', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await toggleSwitch(prometheusSwitch)
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await type(inputByPlaceholder('http://prometheus-server.monitoring:80'), 'https://prom.aliyuncs.com')
    await selectMode('aliyun')
    await type(inputByPlaceholder('LTAI…'), 'LTAI-test-ak')
    await type(inputByPlaceholder('AccessKey Secret'), 'sk-secret')
    await click('Adopt cluster')
    const post = calls.find((c) => c.method === 'POST')
    const body = JSON.parse(post?.body ?? '{}')
    // AK/SK never reach the API — only the finished Basic value does.
    expect(body).toMatchObject({
      prometheusUrl: 'https://prom.aliyuncs.com',
      prometheusHeader: 'Basic TFRBSS10ZXN0LWFrOnNrLXNlY3JldA==',
    })
    expect(body.prometheusAuthMode).toBeUndefined()
    expect(body.prometheusAccessKey).toBeUndefined()
    expect(body.prometheusSecretKey).toBeUndefined()
  })

  it('adopts with only the global Prometheus credential selector', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await toggleSwitch(prometheusSwitch)
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    const url = 'https://cn-hangzhou.arms.aliyuncs.com:9443/api/v1/prometheus/fixture'
    await type(inputByPlaceholder('http://prometheus-server.monitoring:80'), url)
    await selectMode('global')
    expect(container.querySelector('[placeholder="AccessKey Secret"]')).toBeNull()
    await click('Adopt cluster')
    const body = JSON.parse(calls.find(c => c.method === 'POST')?.body ?? '{}')
    expect(body).toMatchObject({ prometheusUrl: url, prometheusUseGlobalAK: true, prometheusHeader: '' })
  })

  it('refuses an incomplete aliyun pair before calling the API', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await toggleSwitch(prometheusSwitch)
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await type(inputByPlaceholder('http://prometheus-server.monitoring:80'), 'https://prom.aliyuncs.com')
    await selectMode('aliyun')
    await type(inputByPlaceholder('LTAI…'), 'LTAI-test-ak')
    await click('Adopt cluster')
    expect(container.textContent).toContain('Enter both AccessKey ID and AccessKey Secret.')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('rejects an invalid name before calling the API', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await type(inputByPlaceholder('prod-eu'), 'Bad_Name')
    await type(kubeconfigInput(), 'kind: Config')
    await click('Adopt cluster')
    expect(container.textContent).toContain('Name must be lowercase')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('keeps the adopt form collapsed until asked and collapses it after success', async () => {
    stubFetch()
    await render()
    // 默认收起：只有展开按钮，没有表单字段。
    expect(container.querySelector('textarea')).toBeNull()
    expect(container.querySelector('input[placeholder="prod-eu"]')).toBeNull()
    await openAdoptForm()
    expect(container.querySelector('textarea')).toBeTruthy()
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await click('Adopt cluster')
    expect(calls.some((c) => c.method === 'POST')).toBe(true)
    // 纳管成功后自动收起，回到展开按钮形态。
    expect(container.querySelector('textarea')).toBeNull()
  })

  it('cancels the adopt form without submitting', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await click('Cancel')
    expect(container.querySelector('textarea')).toBeNull()
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('requires two-step confirmation before removing a cluster', async () => {
    stubFetch()
    await render()
    await act(async () => (container.querySelector('[aria-label="Remove alpha"]') as HTMLButtonElement).click())
    expect(container.textContent).toContain('Stop instance & delete history?')
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    await click('Remove')
    const del = calls.find((c) => c.method === 'DELETE')
    expect(del?.url).toBe('/api/clusters/alpha')
  })

  it('shows a cluster without an instance and keeps removal available', async () => {
    stubFetch([{ name: 'alpha', ready: false, unavailable: true }])
    await render()
    expect(container.textContent).toContain('Instance unavailable')
    expect(container.querySelector('a[href="/clusters"]')).not.toBeNull()
    expect(container.querySelector('a[href="/c/alpha/"]')).toBeNull()
    await clickAria('Remove alpha')
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    await click('Remove')
    expect(calls.find((c) => c.method === 'DELETE')?.url).toBe('/api/clusters/alpha')
  })

  it('polls the removal receipt and keeps the remote cleanup warning after the row disappears', async () => {
    const receipt = '/api/clusters?managed=1&removal=offline-id'
    let removed = false
    let polls = 0
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/clusters?managed=1') return Response.json(removed ? [] : [{ name: 'alpha', ready: false, unavailable: true }])
      if (url === '/api/clusters/alpha' && init?.method === 'DELETE') {
        return new Response(null, { status: 202, headers: { Location: receipt } })
      }
      if (url === receipt) {
        if (++polls === 1) return new Response(null, { status: 202 })
        removed = true
        return Response.json({ removed: 'alpha', rbacCleanupIncomplete: true })
      }
      return new Response('unexpected', { status: 500 })
    })
    vi.stubGlobal('fetch', fetchMock)
    await render()
    vi.useFakeTimers()
    try {
      await clickAria('Remove alpha')
      await click('Remove')
      expect(fetchMock).toHaveBeenCalledWith('/api/clusters/alpha', expect.objectContaining({ headers: { Prefer: 'respond-async' } }))
      expect(container.textContent).toContain('Removing…')
      expect(container.querySelector('[role="alert"]')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(polls).toBe(1)
      expect(container.textContent).toContain('Removing…')
      await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
      expect(polls).toBe(2)
      expect(container.textContent).toContain('Unmanaged, but not all in-cluster permissions could be cleaned up.')
      expect(container.querySelector('li')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  // Removing the cluster this instance serves must not strand the tab on a
  // dead /c/<name>/ path: hop to a survivor, or the setup page when empty.
  function stubRemoveCurrent(initial: { name: string; url: string; ready: boolean }[]) {
    let list = initial
    const assign = vi.fn()
    vi.stubGlobal('location', { pathname: '/c/alpha/', search: '', assign })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        if ((url === '/api/clusters?managed=1' || url === '/api/clusters') && method === 'GET') return Response.json(list)
        if (url === '/api/clusters/alpha' && method === 'DELETE') {
          list = list.filter((c) => c.name !== 'alpha')
          return Response.json({ removed: 'alpha' })
        }
        return new Response('unexpected', { status: 500 })
      }),
    )
    return assign
  }

  it('hops to a surviving cluster when removing the current one', async () => {
    const assign = stubRemoveCurrent([
      { name: 'alpha', url: '/c/alpha/', ready: true },
      { name: 'beta', url: '/c/beta/', ready: true },
    ])
    await render()
    await act(async () => (container.querySelector('[aria-label="Remove alpha"]') as HTMLButtonElement).click())
    await click('Remove')
    expect(assign).toHaveBeenCalledWith('/c/beta/')
  })

  it('hops to the gateway setup page when removing the last cluster', async () => {
    const assign = stubRemoveCurrent([{ name: 'alpha', url: '/c/alpha/', ready: true }])
    await render()
    await act(async () => (container.querySelector('[aria-label="Remove alpha"]') as HTMLButtonElement).click())
    await click('Remove')
    expect(assign).toHaveBeenCalledWith('/')
  })

  // Super-admin roster management moved to the Access tab's user list
  // (GatewayAccessSettings.test.tsx); this page only keeps the /me gating.

  // The edit form prefills the stored URL but never the credential: an empty
  // header input means "keep", a typed one replaces, the checkbox clears.
  function editInputs(): { url: HTMLInputElement; header: HTMLInputElement } {
    const urls = [...container.querySelectorAll('input[placeholder="http://prometheus-server.monitoring:80"]')] as HTMLInputElement[]
    const headers = [...container.querySelectorAll('input[placeholder="Basic dXNlcjpwYXNz… or Bearer <token>"]')] as HTMLInputElement[]
    // The cluster list (with the open edit panel) renders before the adopt
    // form, so the edit panel's pair comes first.
    return { url: urls[0], header: headers[0] }
  }

  it('shows metrics mode per cluster and edits the connection via PATCH', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, context: 'ctx-one', prometheusUrl: 'http://old:9090', prometheusAuth: true }])
    await render()
    expect(container.textContent).toContain('metrics: http://old:9090')
    await clickAria('Edit metrics connection for alpha')
    const { url, header } = editInputs()
    expect(url.value).toBe('http://old:9090')
    expect(header.value).toBe('')
    expect(container.textContent).toContain('a credential is stored')
    await type(url, 'http://new:9090')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(patch?.url).toBe('/api/clusters/alpha')
    // Omitted header = keep the stored credential.
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: 'http://new:9090' })
  })

  it('replaces the credential when typed and clears it via the checkbox', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090', prometheusAuth: true }])
    await render()
    await clickAria('Edit metrics connection for alpha')
    await type(editInputs().header, 'Basic bmV3')
    await click('Save & restart')
    let patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: 'http://old:9090', prometheusHeader: 'Basic bmV3' })

    // Checkbox clears the credential only; the manual URL stays.
    await clickAria('Edit metrics connection for alpha')
    const clear = container.querySelector('input[type="checkbox"]') as HTMLInputElement
    await act(async () => clear.click())
    await click('Save & restart')
    patch = calls.filter((c) => c.method === 'PATCH').pop()
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: 'http://old:9090', prometheusHeader: '' })

    // Back to auto-discovery via the switch: URL and credential both clear.
    await clickAria('Edit metrics connection for alpha')
    await toggleSwitch(prometheusSwitch)
    await click('Save & restart')
    patch = calls.filter((c) => c.method === 'PATCH').pop()
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: '', prometheusHeader: '' })
  })

  it('refuses a manual connection without a URL in the edit form', async () => {
    stubFetch()
    await render()
    expect(container.textContent).toContain('metrics: auto')
    await clickAria('Edit metrics connection for alpha')
    // No stored URL: the panel opens in auto mode with the form hidden.
    expect(switchByName(prometheusSwitch).getAttribute('aria-checked')).toBe('true')
    expect(promUrlInputs()).toHaveLength(0)
    await toggleSwitch(prometheusSwitch)
    await type(editInputs().header, 'Basic x')
    await click('Save & restart')
    expect(container.textContent).toContain('Enter a Prometheus URL, or switch auto-discovery back on.')
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false)
  })

  it('switching auto-discovery back on clears the URL and credential', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090', prometheusAuth: true }])
    await render()
    await clickAria('Edit metrics connection for alpha')
    // Stored URL opens the panel in manual mode.
    expect(switchByName(prometheusSwitch).getAttribute('aria-checked')).toBe('false')
    await toggleSwitch(prometheusSwitch)
    expect(promUrlInputs()).toHaveLength(0)
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: '', prometheusHeader: '' })
  })

  it('keeps the ops PSA gate independent of the removed project Node Debug setting', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    expect(container.querySelector('[aria-label="Allow project ops node Debug"]')).toBeNull()
    expect(switchByName(psaSwitch).getAttribute('aria-checked')).toBe('true')
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await click('Adopt cluster')
    const body = JSON.parse(calls.find(c => c.method === 'POST')?.body ?? '{}')
    expect(body).not.toHaveProperty('projectNodeDebug')
    expect(body.opsPsaExempt).toBe(false)
  })

  // The ops PodSecurity gate defaults to on and is stored as an exemption.
  it('relaxes the ops PodSecurity gate via a minimal PATCH', async () => {
    stubFetch()
    await render()
    await clickAria('Edit metrics connection for alpha')
    expect(switchByName(psaSwitch).getAttribute('aria-checked')).toBe('true')
    await toggleSwitch(psaSwitch)
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: '', prometheusHeader: '', opsPsaExempt: true })
  })

  it('re-enforces the ops PodSecurity gate for an exempt cluster', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, opsPsaExempt: true }])
    await render()
    await clickAria('Edit metrics connection for alpha')
    expect(switchByName(psaSwitch).getAttribute('aria-checked')).toBe('false')
    await toggleSwitch(psaSwitch)
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: '', prometheusHeader: '', opsPsaExempt: false })
  })

  it('adopts a cluster with the ops PodSecurity gate relaxed in one step', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await toggleSwitch(psaSwitch)
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await click('Adopt cluster')
    const post = calls.find((c) => c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toMatchObject({ opsPsaExempt: true })
  })

  // Kubeconfig replacement: write-only like the Prometheus credential — the
  // textarea never prefills; a paste overwrites wholesale, empty keeps it.
  it('replaces the stored kubeconfig via a paste in the edit panel', async () => {
    stubFetch()
    await render()
    await clickAria('Edit metrics connection for alpha')
    const box = kubeconfigInput()
    expect(box.value).toBe('')
    expect(container.textContent).toContain('Kubeconfig (paste to replace — leave empty to keep)')
    await type(box, 'kind: Config\nclusters: new')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(patch?.url).toBe('/api/clusters/alpha')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: '', prometheusHeader: '', kubeconfig: 'kind: Config\nclusters: new',
    })
  })

  it('keeps the stored kubeconfig when the paste box stays empty', async () => {
    stubFetch()
    await render()
    await clickAria('Edit metrics connection for alpha')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: '', prometheusHeader: '' })
  })

  it('rides a kubeconfig replacement along with a Prometheus edit', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090' }])
    await render()
    await clickAria('Edit metrics connection for alpha')
    await type(editInputs().url, 'http://new:9090')
    await type(kubeconfigInput(), 'kind: Config\nclusters: new')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: 'http://new:9090', kubeconfig: 'kind: Config\nclusters: new',
    })
  })

  // Aliyun edit: the credential is write-only — nothing prefills, not even
  // an identifier. A full AK/SK pair overwrites it wholesale; empty keeps it.
  const aliyunCluster = [{
    name: 'alpha', url: '/c/alpha/', ready: true,
    prometheusUrl: 'https://prom.aliyuncs.com', prometheusAuth: true,
  }]

  it('overwrites the credential wholesale via a new AK/SK pair', async () => {
    stubFetch(aliyunCluster)
    await render()
    await clickAria('Edit metrics connection for alpha')
    await selectMode('aliyun')
    expect(inputByPlaceholder('LTAI…').value).toBe('')
    expect(inputByPlaceholder('AccessKey Secret').value).toBe('')
    await type(inputByPlaceholder('LTAI…'), 'LTAI-new')
    await type(inputByPlaceholder('AccessKey Secret'), 'new-sk')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: 'https://prom.aliyuncs.com',
      prometheusHeader: 'Basic TFRBSS1uZXc6bmV3LXNr',
    })
  })

  it('refuses a partial AK/SK pair in the edit panel', async () => {
    stubFetch(aliyunCluster)
    await render()
    await clickAria('Edit metrics connection for alpha')
    await selectMode('aliyun')
    await type(inputByPlaceholder('LTAI…'), 'LTAI-new') // SK left empty
    await click('Save & restart')
    expect(container.textContent).toContain('Enter both AccessKey ID and AccessKey Secret, or leave both empty.')
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false)
  })

  it('keeps the stored credential when both AK/SK inputs stay empty', async () => {
    stubFetch(aliyunCluster)
    await render()
    await clickAria('Edit metrics connection for alpha')
    await selectMode('aliyun')
    await type(inputByPlaceholder('http://prometheus-server.monitoring:80'), 'https://other.aliyuncs.com')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: 'https://other.aliyuncs.com' })
  })

  // The write protection policy select only exists while production is on.
  async function toggleProduction() {
    await toggleSwitch('Production cluster')
  }

  async function selectPolicy(value: string) {
    const el = container.querySelector('select[aria-label="Confirmation policy"]') as HTMLSelectElement
    if (!el) throw new Error('confirmation policy select not found')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      setter?.call(el, value)
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('marks a cluster production with dual approval via PATCH', async () => {
    stubFetch()
    await render()
    await clickAria('Edit metrics connection for alpha')
    await toggleProduction()
    await selectPolicy('dual')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(patch?.url).toBe('/api/clusters/alpha')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: '', prometheusHeader: '', production: true, confirmPolicy: 'dual',
    })
  })

  it('defaults production to second confirmation — no direct-write option', async () => {
    stubFetch()
    await render()
    await clickAria('Edit metrics connection for alpha')
    await toggleProduction()
    const select = container.querySelector('select[aria-label="Confirmation policy"]') as HTMLSelectElement
    expect(select.value).toBe('confirm')
    expect([...select.options].map(o => o.value)).toEqual(['confirm', 'dual'])
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: '', prometheusHeader: '', production: true, confirmPolicy: 'confirm',
    })
  })

  it('prefills confirm for a legacy production cluster with an empty policy', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, production: true }])
    await render()
    expect(container.textContent).toContain('production cluster · self confirmation')
    await clickAria('Edit metrics connection for alpha')
    expect((container.querySelector('select[aria-label="Confirmation policy"]') as HTMLSelectElement).value).toBe('confirm')
  })

  it('prefills the stored protection and clears the policy when production turns off', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, production: true, confirmPolicy: 'confirm' }])
    await render()
    expect(container.textContent).toContain('production cluster · self confirmation')
    await clickAria('Edit metrics connection for alpha')
    expect(switchByName('Production cluster').getAttribute('aria-checked')).toBe('true')
    expect((container.querySelector('select[aria-label="Confirmation policy"]') as HTMLSelectElement).value).toBe('confirm')
    await toggleProduction()
    // Policy select disappears with production off; saving clears both.
    expect(container.querySelector('select[aria-label="Confirmation policy"]')).toBeNull()
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: '', prometheusHeader: '', production: false, confirmPolicy: '',
    })
  })

  it('rides protection changes along with a Prometheus edit', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090' }])
    await render()
    await clickAria('Edit metrics connection for alpha')
    await type(editInputs().url, 'http://new:9090')
    await toggleProduction()
    await selectPolicy('confirm')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: 'http://new:9090', production: true, confirmPolicy: 'confirm',
    })
  })

  it('shows the production badge in the cluster list', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, production: true, confirmPolicy: 'dual' }])
    await render()
    expect(container.textContent).toContain('production cluster · dual approval')
  })

  // Trust assertions: prefilled from the stored record, minimal PATCH (only
  // changed fields ride along), and the list badge surfaces the assertion.
  it('prefills stored assertions and keeps the PATCH minimal when unchanged', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090', prometheusClusterLabel: 'cluster=production' }])
    await render()
    expect(container.textContent).toContain('cluster label: cluster=production')
    await clickAria('Edit metrics connection for alpha')
    expect(clusterLabelInput().value).toBe('cluster=production')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: 'http://old:9090' })
  })

  it('sends only the changed assertion on save', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090' }])
    await render()
    await clickAria('Edit metrics connection for alpha')
    await type(clusterLabelInput(), 'cluster=staging')
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: 'http://old:9090', prometheusSingleCluster: false, prometheusClusterLabel: 'cluster=staging',
    })
  })

  it('switches from a label to single-cluster trust', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090', prometheusClusterLabel: 'cluster=production' }])
    await render()
    await clickAria('Edit metrics connection for alpha')
    await toggleSingleClusterTrust()
    // Trust on disables and empties the label on save.
    expect(clusterLabelInput().disabled).toBe(true)
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      prometheusUrl: 'http://old:9090', prometheusSingleCluster: true, prometheusClusterLabel: '',
    })
  })

  it('shows the single-cluster trust badge in the cluster list', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090', prometheusSingleCluster: true }])
    await render()
    expect(container.textContent).toContain('single-cluster trust')
  })

  it('never sends assertions when switching back to auto-discovery', async () => {
    stubFetch([{ name: 'alpha', url: '/c/alpha/', ready: true, prometheusUrl: 'http://old:9090', prometheusSingleCluster: true }])
    await render()
    await clickAria('Edit metrics connection for alpha')
    await toggleSwitch(prometheusSwitch)
    await click('Save & restart')
    const patch = calls.find((c) => c.method === 'PATCH')
    // The backend clears the assertions with the URL change itself.
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({ prometheusUrl: '', prometheusHeader: '' })
  })

  // One-step adoption: production protection and whitelisted launch
  // parameters ride the same POST — no follow-up PATCH or restart.
  it('adopts with production protection and parameters in one step', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    // Catalog fetch settles after the form opens.
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await toggleProduction()
    const policy = container.querySelector('select[aria-label="Adopt confirmation policy"]') as HTMLSelectElement
    expect(policy.value).toBe('confirm')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      setter?.call(policy, 'dual')
      policy.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const debug = container.querySelector('input[aria-label="Debug image"]') as HTMLInputElement
    expect(debug.placeholder).toBe('registry.cn-beijing.aliyuncs.com/acs/busybox:latest')
    await type(debug, 'mirror.example.com/busybox:1.36')
    await toggleParamCheckbox('Disable exec')
    await click('Adopt cluster')
    const post = calls.find((c) => c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({
      name: 'beta', kubeconfig: 'kind: Config', context: '',
      prometheusUrl: '', prometheusHeader: '',
      production: true, confirmPolicy: 'dual', opsPsaExempt: false,
      params: { 'debug-image': 'mirror.example.com/busybox:1.36', 'disable-exec': 'true' },
    })
    // No follow-up PATCH/PUT: everything landed with the adoption.
    expect(calls.some((c) => c.method === 'PATCH' || c.method === 'PUT')).toBe(false)
  })

  it('leaves parameters empty to adopt with catalog defaults', async () => {
    stubFetch()
    await render()
    await openAdoptForm()
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    await type(inputByPlaceholder('prod-eu'), 'beta')
    await type(kubeconfigInput(), 'kind: Config')
    await click('Adopt cluster')
    const post = calls.find((c) => c.method === 'POST')
    const body = JSON.parse(post?.body ?? '{}')
    expect(body.params).toEqual({})
    expect(body.production).toBe(false)
  })

  // Per-cluster launch-parameter panel: same one-panel-at-a-time contract
  // as the node-label editor; saving PUTs the override set.
  it('edits launch parameters from the cluster card and saves via PUT', async () => {
    stubFetch()
    await render()
    await clickAria('Edit launch parameters for alpha')
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    const debug = container.querySelector('input[aria-label="Debug image"]') as HTMLInputElement
    expect(debug.value).toBe('')
    expect(container.textContent).toContain('--reachability-image')
    await type(debug, 'mirror.example.com/busybox:1.36')
    await click('Save & restart')
    const put = calls.find((c) => c.method === 'PUT')
    expect(put?.url).toBe('/api/clusters/alpha/child-params')
    expect(JSON.parse(put?.body ?? '{}')).toEqual({
      params: { 'debug-image': 'mirror.example.com/busybox:1.36', 'reachability-image': '', 'disable-exec': '' },
    })
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false)
  })

  // Bool parameter: the checkbox stores "true" when checked and clears
  // back to the default (no flag) when unchecked.
  it('toggles the disable-exec bool parameter from the cluster card', async () => {
    stubFetch()
    await render()
    await clickAria('Edit launch parameters for alpha')
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    const box = container.querySelector('input[aria-label="Disable exec"]') as HTMLInputElement
    expect(box.type).toBe('checkbox')
    expect(box.checked).toBe(false)
    await toggleParamCheckbox('Disable exec')
    await click('Save & restart')
    let put = calls.find((c) => c.method === 'PUT')
    expect(JSON.parse(put?.body ?? '{}')).toEqual({
      params: { 'debug-image': '', 'reachability-image': '', 'disable-exec': 'true' },
    })
    // The refetch reflects the stored override: the box stays checked.
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    expect((container.querySelector('input[aria-label="Disable exec"]') as HTMLInputElement).checked).toBe(true)
    // Unchecking clears the override back to the catalog default.
    await toggleParamCheckbox('Disable exec')
    await click('Save & restart')
    put = calls.filter((c) => c.method === 'PUT').pop()
    expect(JSON.parse(put?.body ?? '{}')).toEqual({
      params: { 'debug-image': '', 'reachability-image': '', 'disable-exec': '' },
    })
  })

  it('closes the parameter panel when another panel opens', async () => {
    stubFetch()
    await render()
    await clickAria('Edit launch parameters for alpha')
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    expect(container.querySelector('input[aria-label="Debug image"]')).toBeTruthy()
    await clickAria('Edit metrics connection for alpha')
    expect(container.querySelector('input[aria-label="Debug image"]')).toBeNull()
  })
})