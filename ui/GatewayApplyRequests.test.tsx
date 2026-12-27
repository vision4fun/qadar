// @vitest-environment jsdom
// 首页审批卡片测试：mine/queue 拆分、approve/reject/cancel 的 API 形状、
// 执行中/待核对状态、无待办/非网关形态不渲染。数据源替身按网关
// /api/apply-requests 的真实形状返回。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayApplyRequests } from './GatewayApplyRequests'

let gatewayCapable = true
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useCapabilitiesContext: () => ({ multiClusterGateway: gatewayCapable }),
}))

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]

const ownPending = {
  id: 1, cluster: 'alpha', requester: 'bob@example.com', method: 'POST',
  path: '/c/alpha/api/resources/apply', summary: 'apply Deployment shop/web',
  namespaces: ['shop'], status: 'pending', createdAt: '2026-12-18T08:00:00Z',
  body: 'kind: Deployment',
}
const reviewablePending = {
  id: 2, cluster: 'alpha', requester: 'carol@example.com', method: 'DELETE',
  path: '/c/alpha/api/resources/deployments/shop/api', summary: 'DELETE deployments shop/api',
  namespaces: ['shop'], status: 'pending', createdAt: '2026-12-18T08:05:00Z',
}
const reviewableFailed = {
  id: 3, cluster: 'alpha', requester: 'carol@example.com', method: 'PUT',
  path: '/c/alpha/api/resources/deployments/shop/web', summary: 'PUT deployments shop/web',
  namespaces: ['shop'], status: 'failed', applyError: 'child answered 409: drift',
  createdAt: '2026-12-18T08:10:00Z',
}

function stubFetch(requests: unknown[] = [ownPending, reviewablePending, reviewableFailed]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body as string | undefined })
      if (url === '/api/apply-requests' && method === 'GET') {
        return Response.json({ username: 'bob@example.com', admin: false, requests })
      }
      if (url === '/api/apply-requests/2/approve' && method === 'POST') return Response.json({ ...reviewablePending, status: 'applied' })
      if (url === '/api/apply-requests/2/reject' && method === 'POST') return Response.json({ ...reviewablePending, status: 'rejected' })
      if (url === '/api/apply-requests/1/cancel' && method === 'POST') return Response.json({ cancelled: 1 })
      return new Response('unexpected', { status: 500 })
    }),
  )
}

beforeEach(() => {
  calls = []
  gatewayCapable = true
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
        <GatewayApplyRequests active />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

function buttons(label: string): HTMLButtonElement[] {
  return [...container.querySelectorAll('button')].filter(b => b.textContent?.includes(label)) as HTMLButtonElement[]
}

async function click(label: string, index = 0) {
  const el = buttons(label)[index]
  if (!el) throw new Error(`button not found: ${label}`)
  await act(async () => el.click())
}

async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('GatewayApplyRequests', () => {
  it('splits own requests from the reviewable queue', async () => {
    stubFetch()
    await render()
    expect(calls.some(c => c.url === '/api/apply-requests' && c.method === 'GET')).toBe(true)
    const text = container.textContent ?? ''
    expect(text).toContain('Writes to review')
    expect(text).toContain('My write requests')
    expect(text).toContain('#1 · alpha')
    expect(text).toContain('#2 · alpha')
    expect(text).toContain('apply Deployment shop/web')
    // Own pending ask offers Cancel; the reviewable one offers Approve.
    expect(buttons('Cancel')).toHaveLength(1)
    expect(buttons('Approve')).toHaveLength(1)
    // 执行失败只展示结果，不提供再次批准入口。
    expect(buttons('Retry apply')).toHaveLength(0)
    expect(text).toContain('Execution follow-up')
    expect(text).toContain('child answered 409: drift')
  })

  it('approves a reviewable request with an empty comment', async () => {
    stubFetch()
    await render()
    await click('Approve')
    const post = calls.find(c => c.url === '/api/apply-requests/2/approve')
    expect(post?.method).toBe('POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ comment: '' })
  })

  it('rejects with a typed comment', async () => {
    stubFetch()
    await render()
    await click('Reject')
    const input = container.querySelector('input[aria-label="Rejection comment"]') as HTMLInputElement
    expect(input).toBeTruthy()
    await type(input, 'not during the freeze')
    await click('Confirm reject')
    const post = calls.find(c => c.url === '/api/apply-requests/2/reject')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ comment: 'not during the freeze' })
  })

  it('shows executing and unknown without allowing another action', async () => {
    stubFetch([
      { ...ownPending, status: 'executing' },
      { ...reviewablePending, status: 'unknown' },
    ])
    await render()
    expect(container.textContent).toContain('Executing')
    expect(container.textContent).toContain('Needs verification')
    expect(container.textContent).toContain('Check the live resource')
    expect(container.querySelectorAll('button')).toHaveLength(0)
  })

  it('cancels own pending request', async () => {
    stubFetch()
    await render()
    await click('Cancel')
    expect(calls.some(c => c.url === '/api/apply-requests/1/cancel' && c.method === 'POST')).toBe(true)
  })

  it('renders nothing when nothing needs action', async () => {
    stubFetch([])
    await render()
    expect(container.textContent).toBe('')
  })

  it('renders nothing for terminal own history alone', async () => {
    stubFetch([{ ...ownPending, status: 'applied' }, { ...ownPending, id: 4, status: 'cancelled' }])
    await render()
    expect(container.textContent).toBe('')
  })

  it('stays hidden and never fetches outside the gateway', async () => {
    gatewayCapable = false
    stubFetch()
    await render()
    expect(container.textContent).toBe('')
    expect(calls).toHaveLength(0)
  })
})