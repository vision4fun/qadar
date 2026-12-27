// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayBulkNodeLabels, ProjectNodeMetadataActions } from './GatewayBulkNodeLabels'
import type { ProjectNodeTarget } from './useNodeLabelAdmin'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// 门控三要素各自可拨：网关 capability、超管判定、路由 basename。
let gatewayCapable = true
let adminFlag = true
let basename = '/c/alpha'
vi.mock('@radar-web/api/client', () => ({
  useCapabilities: () => ({ data: { multiClusterGateway: gatewayCapable }, isError: false }),
  apiFetch: (url: string, init: RequestInit) => fetch(url, init),
}))
vi.mock('@radar-web/api/config', () => ({
  getBasename: () => basename,
  getApiBase: () => `${basename}/api`,
  apiUrl: (route: string, base: string) => base + route,
}))
vi.mock('@radar-web/api/connectionBinding', () => ({
  useCurrentConnectionId: () => 'connection-1',
  connectionHeaders: (id: string) => ({ 'X-Radar-Connection': id }),
}))
vi.mock('./GatewayClustersSettings', () => ({
  useGatewayAdminMeQuery: (enabled: boolean) => ({ data: enabled ? { username: 'alice@example.com', admin: adminFlag } : undefined }),
}))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let puts: { node: string; labels: Record<string, string | null> }[]
let failNode = ''
let deniedTarget = ''
let posts: { name: string; uid: string | null; connection: string | null; body: unknown }[]

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const projectRoute = url.match(/^\/c\/alpha\/api\/nodes\/([^/]+)\/project-(capabilities|metadata)$/)
      if (projectRoute?.[2] === 'capabilities' && method === 'GET') {
        const target = projectRoute[1]
        if (target === deniedTarget) return Response.json({ error: 'Forbidden' }, { status: 403 })
        return Response.json({ labels: true, taints: target !== 'labels-only' })
      }
      if (projectRoute?.[2] === 'metadata' && method === 'POST') {
        const headers = new Headers(init?.headers)
        posts.push({ name: projectRoute[1], uid: headers.get('X-Radar-Node-UID'), connection: headers.get('X-Radar-Connection'), body: JSON.parse(String(init?.body)) })
        return Response.json({ status: 'ok' })
      }
      if (url === '/api/clusters/alpha/node-labels' && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { node: string; labels: Record<string, string | null> }
        puts.push(body)
        if (body.node === failNode) return new Response('boom', { status: 502 })
        return Response.json({ node: body.node, labels: body.labels })
      }
      if (url === '/api/clusters/alpha/namespaces' && method === 'GET') {
        return Response.json({ namespaces: ['team-a'] })
      }
      return new Response('unexpected', { status: 500 })
    }),
  )
}

beforeEach(() => {
  gatewayCapable = true
  adminFlag = true
  basename = '/c/alpha'
  puts = []
  posts = []
  failNode = ''
  deniedTarget = ''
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

async function render(nodes: string[], projectTargets?: ProjectNodeTarget[], detail = false) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        {detail && projectTargets ? <ProjectNodeMetadataActions targets={projectTargets} /> :
          <GatewayBulkNodeLabels nodes={nodes} projectTargets={projectTargets} />}
      </QueryClientProvider>,
    )
  })
  await tick()
}

async function tick() {
  await act(async () => { await new Promise(r => setTimeout(r, 10)) })
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll('button')).find(b => b.textContent?.trim() === text)
}

async function click(el: Element) {
  await act(async () => { (el as HTMLElement).click() })
  await tick()
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
  setter.call(select, value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

async function openDialog() {
  await click(buttonByText('Edit labels')!)
}

describe('GatewayBulkNodeLabels', () => {
  it('renders nothing for non-admins and never fetches', async () => {
    adminFlag = false
    stubFetch()
    await render(['node-a'])
    expect(container.textContent).toBe('')
  })

  it('disables the button when nothing is selected', async () => {
    stubFetch()
    await render([])
    expect(buttonByText('Edit labels')!.disabled).toBe(true)
  })

  it('applies the same set/remove patch to every selected node and closes', async () => {
    stubFetch()
    await render(['node-a', 'node-b'])
    await openDialog()
    expect(document.body.textContent).toContain('Label nodes')
    expect(document.body.textContent).toContain('nodes selected')
    // 首行设置 pool=gpu。
    const keyInputs = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label key"]')
    const valueInputs = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label value"]')
    await act(async () => {
      setInputValue(keyInputs[0], 'pool')
      setInputValue(valueInputs[0], 'gpu')
    })
    // 追加一行移除 legacy。
    await click(buttonByText('Add row')!)
    const keys2 = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label key"]')
    await act(async () => setInputValue(keys2[1], 'legacy'))
    const selects = document.body.querySelectorAll<HTMLSelectElement>('select[aria-label="Label action"]')
    await act(async () => setSelectValue(selects[1], 'remove'))
    await click(buttonByText('Apply')!)
    expect(puts).toEqual([
      { node: 'node-a', labels: { pool: 'gpu', legacy: null } },
      { node: 'node-b', labels: { pool: 'gpu', legacy: null } },
    ])
    expect(document.body.textContent).not.toContain('Label nodes')
  })

  it('keeps the dialog open and reports per-node failures', async () => {
    failNode = 'node-b'
    stubFetch()
    await render(['node-a', 'node-b'])
    await openDialog()
    const keyInputs = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label key"]')
    const valueInputs = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label value"]')
    await act(async () => {
      setInputValue(keyInputs[0], 'pool')
      setInputValue(valueInputs[0], 'gpu')
    })
    await click(buttonByText('Apply')!)
    expect(puts.length).toBe(2)
    expect(document.body.textContent).toContain('Some nodes failed:')
    expect(document.body.textContent).toContain('node-b')
    expect(document.body.textContent).toContain('boom')
    expect(document.body.textContent).toContain('Label nodes')
  })

  it('keeps each action hidden unless all selected nodes allow it', async () => {
    adminFlag = false
    deniedTarget = 'node-b'
    stubFetch()
    await render(['node-a', 'node-b'], [{ name: 'node-a', uid: 'a1' }, { name: 'node-b', uid: 'b1' }])
    expect(buttonByText('Edit labels')).toBeUndefined()
    expect(buttonByText('Edit taints')).toBeUndefined()
    await render(['node-a', 'labels-only'], [{ name: 'node-a', uid: 'a1' }, { name: 'labels-only', uid: 'b2' }])
    expect(buttonByText('Edit labels')).toBeDefined()
    expect(buttonByText('Edit taints')).toBeUndefined()
  })

  it('validates the protected key and submits taint changes with each selected UID', async () => {
    adminFlag = false
    stubFetch()
    await render(['node-a', 'node-b'], [{ name: 'node-a', uid: 'a1' }, { name: 'node-b', uid: 'b1' }])
    await click(buttonByText('Edit taints')!)
    const key = document.body.querySelector<HTMLInputElement>('input[aria-label="Taint key"]')!
    const effect = document.body.querySelector<HTMLSelectElement>('select[aria-label="Taint effect"]')!
    const action = document.body.querySelector<HTMLSelectElement>('select[aria-label="Taint action"]')!
    await act(async () => setInputValue(key, 'node.kubernetes.io/not-ready'))
    expect(buttonByText('Apply')!.disabled).toBe(true)
    await act(async () => {
      setInputValue(key, 'workload.example.com/dedicated')
      setSelectValue(effect, 'NoExecute')
      setSelectValue(action, 'remove')
    })
    await click(buttonByText('Apply')!)
    const body = { taints: [{ key: 'workload.example.com/dedicated', value: null, effect: 'NoExecute' }] }
    expect(posts).toEqual([
      { name: 'node-a', uid: 'a1', connection: 'connection-1', body },
      { name: 'node-b', uid: 'b1', connection: 'connection-1', body },
    ])
    expect(puts).toEqual([])
  })

  it('closes the detail editor when the same node name resolves to a new UID', async () => {
    adminFlag = false
    stubFetch()
    await render(['node-a'], [{ name: 'node-a', uid: 'a1' }], true)
    await openDialog()
    expect(buttonByText('Apply')).toBeDefined()
    await render(['node-a'], [{ name: 'node-a', uid: 'a2' }], true)
    expect(buttonByText('Edit labels')).toBeDefined()
    expect(buttonByText('Apply')).toBeUndefined()
    expect(posts).toEqual([])
  })

  it('blocks an empty key row with an inline issue', async () => {
    stubFetch()
    await render(['node-a'])
    await openDialog()
    expect(document.body.textContent).toContain('Every label needs a key.')
    expect(buttonByText('Apply')!.disabled).toBe(true)
    expect(puts.length).toBe(0)
  })
})