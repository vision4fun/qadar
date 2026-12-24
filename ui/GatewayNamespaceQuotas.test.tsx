// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayCapacityGate, GatewayNamespaceQuotas, quantityValue } from './GatewayNamespaceQuotas'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// Upstream wiring is not this panel's subject: stub the data hooks and the
// shared dialog, keep the workflow fetches real (stubbed at the fetch layer).
let gatewayCapable = true
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useCapabilitiesContext: () => ({ multiClusterGateway: gatewayCapable }),
}))
vi.mock('@radar-web/api/config', () => ({ getBasename: () => '/c/alpha' }))
vi.mock('@radar-web/api/client', () => ({
  useNamespaces: () => ({ data: [{ name: 'shop', status: 'Active' }, { name: 'logs', status: 'Active' }], isLoading: false }),
}))
vi.mock('@radar-web/api/quotas', () => ({
  useNamespaceQuotas: (ns: string) => ({
    data: ns === 'shop'
      ? [{
          metadata: { name: 'team-quota', namespace: 'shop' },
          spec: { hard: { 'requests.cpu': '4', pods: '10' } },
          status: { hard: { 'requests.cpu': '4', pods: '10' }, used: { 'requests.cpu': '3500m', pods: '8' } },
        }, ...(extraShopQuota ? [extraShopQuota] : [])]
      : [],
    isLoading: false,
  }),
}))
vi.mock('@radar-web/components/capacity/shared', () => ({
  SectionCard: ({ title, actions, children }: any) => <section><h2>{title}</h2>{actions}{children}</section>,
  ScrollableContent: ({ children }: any) => <div data-testid="scroll">{children}</div>,
  formatQuantity: (_resource: string, value: string) => value,
  resourceLabel: (r: string) => (r === 'cpu' ? 'CPU' : r === 'memory' ? 'Memory' : r === 'pods' ? 'Pods' : r),
  quantityResourceRank: () => 0,
}))
vi.mock('./GatewayClustersSettings', () => ({
  useGatewayAdminMe: () => ({ username: 'alice@example.com', admin: adminFlag }),
}))
vi.mock('@skyhook-io/k8s-ui', () => ({
  Tooltip: ({ content, children }: any) => <span>{children}<span data-testid="tooltip-content">{content}</span></span>,
  ActionConfirmDialog: (props: any) => (
    <div data-testid="quota-dialog">
      <h2>{props.title}</h2>
      <span>{props.subject?.kind}/{props.subject?.namespace}/{props.subject?.name}</span>
      {props.effect && <p>{props.effect}</p>}
      {props.children}
      {props.incompleteReason && <p>{props.incompleteReason}</p>}
      <button onClick={props.onClose}>Close dialog</button>
      <button disabled={!props.onConfirm} onClick={() => props.onConfirm?.()}>{props.confirmLabel}</button>
    </div>
  ),
}))

let adminFlag = false
let extraShopQuota: any = null
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]

const bobRequest = {
  id: 1,
  cluster: 'alpha',
  namespace: 'shop',
  quotaName: 'team-quota',
  requester: 'bob@example.com',
  hard: { 'requests.cpu': '8' },
  reason: 'launch week',
  status: 'pending',
  createdAt: '2026-12-16T00:00:00Z',
}

function stubFetch(requests: unknown[] = [bobRequest]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body as string | undefined })
      if (url === '/api/admins/me' && method === 'GET') {
        return Response.json({ username: 'alice@example.com', admin: adminFlag })
      }
      if (url === '/api/quota-requests' && method === 'GET') {
        return Response.json({ username: 'bob@example.com', admin: adminFlag, requests })
      }
      if (url === '/api/quota-requests' && method === 'POST') {
        return new Response(JSON.stringify({ ...bobRequest, id: 2 }), { status: 201 })
      }
      if (url === '/api/quota-requests/1/approve' && method === 'POST') {
        return Response.json({ ...bobRequest, status: 'applied', reviewer: 'alice@example.com' })
      }
      if (url === '/api/quota-requests/1/reject' && method === 'POST') {
        return Response.json({ ...bobRequest, status: 'rejected' })
      }
      if (url === '/api/quota-requests/1/cancel' && method === 'POST') {
        return Response.json({ cancelled: 1 })
      }
      if (url === '/api/clusters/alpha/namespaces' && method === 'GET') {
        return Response.json({ namespaces: ['logs', 'shop'], psa: { shop: 'baseline' } })
      }
      if (url === '/api/clusters/alpha/namespaces' && method === 'POST') {
        return new Response(JSON.stringify({ name: 'team-a', psaEnforce: 'baseline', quota: true }), { status: 201 })
      }
      const psaToggle = /^\/api\/clusters\/alpha\/namespaces\/(.+)\/psa$/.exec(url)
      if (psaToggle && method === 'PUT') {
        return Response.json({ namespace: psaToggle[1], enforce: JSON.parse(init!.body as string).enforce })
      }
      return new Response('unexpected', { status: 500 })
    }),
  )
}

beforeEach(() => {
  adminFlag = false
  extraShopQuota = null
  gatewayCapable = true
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

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <GatewayNamespaceQuotas />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

function button(label: string): HTMLButtonElement {
  const el = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
  if (!el) throw new Error(`button not found: ${label}`)
  return el as HTMLButtonElement
}

async function click(label: string) {
  await act(async () => button(label).click())
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

async function typeAria(label: string, value: string) {
  const el = document.body.querySelector(`[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement
  if (!el) throw new Error(`aria input not found: ${label}`)
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('quantityValue', () => {
  it('parses Kubernetes quantity suffixes', () => {
    expect(quantityValue('3500m')).toBeCloseTo(3.5)
    expect(quantityValue('16Gi')).toBe(16 * 1024 ** 3)
    expect(quantityValue('8')).toBe(8)
    expect(quantityValue('')).toBe(0)
    expect(Number.isNaN(quantityValue('bogus'))).toBe(true)
  })
})

describe('GatewayCapacityGate', () => {
  async function renderGate() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <GatewayCapacityGate><p>denied block</p></GatewayCapacityGate>
        </QueryClientProvider>,
      )
    })
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  }

  it('renders the upstream block unchanged outside the gateway', async () => {
    gatewayCapable = false
    stubFetch()
    await renderGate()
    expect(container.textContent).toBe('denied block')
  })

  it('keeps the denied block and adds the quota panel in gateway mode', async () => {
    stubFetch()
    await renderGate()
    expect(container.textContent).toContain('denied block')
    expect(container.textContent).toContain('Namespace quotas')
    expect(container.textContent).toContain('shop')
    expect(container.querySelector('[data-testid="scroll"]')).toBeTruthy()
  })
})

describe('GatewayNamespaceQuotas', () => {
  it('renders nothing outside the gateway', async () => {
    gatewayCapable = false
    stubFetch()
    await render()
    expect(container.textContent).toBe('')
  })

  it('shows accessible namespaces with quota usage and no admin queue for users', async () => {
    stubFetch()
    await render()
    expect(container.textContent).toContain('Namespace quotas')
    expect(container.textContent).toContain('shop')
    expect(container.textContent).toContain('logs')
    // The quota object's name no longer earns a usage row (it only remains in
    // the request ledger); the ask button sits on the namespace header.
    expect(container.textContent).not.toContain('team-quotaRequest increase')
    expect(container.textContent).toContain('shopRequest increase')
    expect(container.textContent).toContain('CPU requests')
    expect(container.textContent).toContain('Pods')
    expect(container.textContent).toContain('3500m')
    expect(container.textContent).toContain('used')
    expect(container.textContent).toContain('hard limit')
    expect(container.textContent).toContain('88%')
    expect(container.textContent).toContain('No ResourceQuota in this namespace.')
    expect(container.textContent).toContain('My quota requests')
    expect(container.textContent).toContain('Pending review')
    expect(container.textContent).not.toContain('Quota requests to review')
  })

  it('submits an increase request with only the changed entries', async () => {
    stubFetch()
    await render()
    await click('Request increase')
    expect(document.body.querySelector('[data-testid="quota-dialog"]')).toBeTruthy()
    // Confirm stays disabled until a value actually changes.
    expect(button('Submit request').disabled).toBe(true)
    await typeAria('Requested requests.cpu', '8')
    await typeAria('Request reason', 'launch week')
    expect(button('Submit request').disabled).toBe(false)
    await click('Submit request')
    const post = calls.find((c) => c.url === '/api/quota-requests' && c.method === 'POST')
    expect(post).toBeTruthy()
    expect(JSON.parse(post!.body!)).toEqual({
      cluster: 'alpha',
      namespace: 'shop',
      quotaName: 'team-quota',
      hard: { 'requests.cpu': '8' },
      reason: 'launch week',
    })
  })

  it('offers quota creation for a namespace without one', async () => {
    stubFetch([])
    await render()
    await click('Request quota')
    expect(document.body.querySelector('[data-testid="quota-dialog"]')!.textContent).toContain('radar-quota')
    await typeAria('Requested pods', '50')
    await click('Submit request')
    const post = calls.find((c) => c.url === '/api/quota-requests' && c.method === 'POST')
    expect(JSON.parse(post!.body!)).toMatchObject({ namespace: 'logs', quotaName: 'radar-quota', hard: { pods: '50' } })
  })

  it('lets a namespace with several quotas pick the increase target', async () => {
    extraShopQuota = {
      metadata: { name: 'burst-quota', namespace: 'shop' },
      spec: { hard: { pods: '200' } },
      status: { hard: { pods: '200' }, used: { pods: '10' } },
    }
    stubFetch()
    await render()
    await click('Request increase')
    const select = document.body.querySelector('[aria-label="Target quota"]') as HTMLSelectElement
    expect(select).toBeTruthy()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'burst-quota')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await typeAria('Requested pods', '300')
    await click('Submit request')
    const post = calls.find((c) => c.url === '/api/quota-requests' && c.method === 'POST')
    expect(JSON.parse(post!.body!)).toMatchObject({ namespace: 'shop', quotaName: 'burst-quota', hard: { pods: '300' } })
  })

  it('converts plain numbers through the fixed units', async () => {
    stubFetch([])
    await render()
    await click('Request quota')
    const dialog = document.body.querySelector('[data-testid="quota-dialog"]')!
    expect(dialog.textContent).toContain('core')
    expect(dialog.textContent).toContain('Gi')
    expect(dialog.textContent).toContain('个')
    await typeAria('Requested requests.cpu', '3.5')
    await typeAria('Requested limits.memory', '16')
    await typeAria('Requested pods', '50')
    await click('Submit request')
    const post = calls.find((c) => c.url === '/api/quota-requests' && c.method === 'POST')
    expect(JSON.parse(post!.body!).hard).toEqual({ 'requests.cpu': '3.5', 'limits.memory': '16Gi', pods: '50' })
  })

  it('blocks suffixed input in fixed-unit fields', async () => {
    stubFetch([])
    await render()
    await click('Request quota')
    await typeAria('Requested limits.memory', '16Gi')
    expect(button('Submit request').disabled).toBe(true)
    const field = document.body.querySelector('[aria-label="Requested limits.memory"]') as HTMLInputElement
    expect(field.getAttribute('aria-invalid')).toBe('true')
    await typeAria('Requested limits.memory', '16')
    expect(field.getAttribute('aria-invalid')).toBeNull()
    expect(button('Submit request').disabled).toBe(false)
  })

  it('prefills fixed-unit fields from cluster quantities', async () => {
    extraShopQuota = {
      metadata: { name: 'burst-quota', namespace: 'shop' },
      spec: { hard: { 'requests.cpu': '3500m', 'limits.memory': '8Gi' } },
      status: { hard: { 'requests.cpu': '3500m', 'limits.memory': '8Gi' }, used: {} },
    }
    stubFetch()
    await render()
    await click('Request increase')
    const select = document.body.querySelector('[aria-label="Target quota"]') as HTMLSelectElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'burst-quota')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const cpu = document.body.querySelector('[aria-label="Requested requests.cpu"]') as HTMLInputElement
    const mem = document.body.querySelector('[aria-label="Requested limits.memory"]') as HTMLInputElement
    expect(cpu.value).toBe('3.5')
    expect(mem.value).toBe('8')
  })

  it('lets the requester cancel a pending ask', async () => {
    stubFetch()
    await render()
    await click('Cancel')
    expect(calls.some((c) => c.url === '/api/quota-requests/1/cancel' && c.method === 'POST')).toBe(true)
  })

  it('admins approve from the review queue', async () => {
    adminFlag = true
    stubFetch()
    await render()
    expect(container.textContent).toContain('Quota requests to review')
    expect(container.textContent).toContain('bob@example.com')
    await click('Approve')
    const post = calls.find((c) => c.url === '/api/quota-requests/1/approve' && c.method === 'POST')
    expect(post).toBeTruthy()
  })

  it('admins reject with a comment', async () => {
    adminFlag = true
    stubFetch()
    await render()
    await click('Reject')
    await typeAria('Rejection comment', 'too large')
    await click('Confirm reject')
    const post = calls.find((c) => c.url === '/api/quota-requests/1/reject' && c.method === 'POST')
    expect(post).toBeTruthy()
    expect(JSON.parse(post!.body!)).toEqual({ comment: 'too large' })
  })

  it('shows PSA shields and management entries to admins only', async () => {
    stubFetch()
    await render()
    expect(container.textContent).not.toContain('Create namespace')
    expect(container.querySelector('[aria-label="PodSecurity baseline enforced"]')).toBeNull()
    expect(container.textContent).not.toContain('Enable protection')
    client.clear()
    adminFlag = true
    await render()
    expect(container.textContent).toContain('Create namespace')
    // shop is baseline-enforced (green shield), logs unlabeled (gray shield);
    // hovering either explains what admission refuses.
    expect(container.querySelector('[aria-label="PodSecurity baseline enforced"]')).toBeTruthy()
    expect(container.querySelector('[aria-label="No PodSecurity protection"]')).toBeTruthy()
    expect(container.textContent).toContain('privileged containers, hostPath volumes')
    expect(container.textContent).toContain('Disable protection')
    expect(container.textContent).toContain('Enable protection')
  })

  it('toggles the enforce label with one click in both directions', async () => {
    adminFlag = true
    stubFetch()
    await render()
    await click('Disable protection')
    const off = calls.find((c) => c.url === '/api/clusters/alpha/namespaces/shop/psa' && c.method === 'PUT')
    expect(off).toBeTruthy()
    expect(JSON.parse(off!.body!)).toEqual({ enforce: '' })
    await click('Enable protection')
    const on = calls.find((c) => c.url === '/api/clusters/alpha/namespaces/logs/psa' && c.method === 'PUT')
    expect(on).toBeTruthy()
    expect(JSON.parse(on!.body!)).toEqual({ enforce: 'baseline' })
  })

  it('creates a namespace with the optional quota in one step', async () => {
    adminFlag = true
    stubFetch()
    await render()
    await click('Create namespace')
    const dialog = document.body.querySelector('[data-testid="quota-dialog"]')!
    expect(dialog.textContent).toContain('pod-security.kubernetes.io/enforce=baseline')
    const confirm = [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Create namespace') as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    await typeAria('Namespace name', 'Bad_NS')
    expect(confirm.disabled).toBe(true)
    await typeAria('Namespace name', 'team-a')
    await typeAria('Initial requests.cpu', '4')
    await typeAria('Initial pods', '20')
    expect(confirm.disabled).toBe(false)
    await act(async () => confirm.click())
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    const post = calls.find((c) => c.url === '/api/clusters/alpha/namespaces' && c.method === 'POST')
    expect(post).toBeTruthy()
    expect(JSON.parse(post!.body!)).toEqual({ name: 'team-a', hard: { 'requests.cpu': '4', pods: '20' } })
  })
})