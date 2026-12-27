// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayNodeLabelsAction } from './GatewayNodeLabelsAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// 门控三要素各自可拨：网关 capability、超管判定、路由 basename。
let gatewayCapable = true
let adminFlag = true
let basename = '/c/alpha'
vi.mock('@radar-web/api/client', () => ({
  useCapabilities: () => ({ data: { multiClusterGateway: gatewayCapable }, isError: false }),
}))
vi.mock('@radar-web/api/config', () => ({ getBasename: () => basename, getApiBase: () => `${basename}/api` }))
vi.mock('./GatewayClustersSettings', () => ({
  useGatewayAdminMeQuery: (enabled: boolean) => ({ data: enabled ? { username: 'alice@example.com', admin: adminFlag } : undefined }),
}))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let puts: { node: string; labels: Record<string, string | null> }[]

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/clusters/alpha/node-labels' && method === 'GET') {
        return Response.json({
          nodes: [{
            name: 'node-a',
            namespace: 'team-a',
            labels: { 'namespace': 'team-a', pool: 'gpu' },
            ready: true,
            cordoned: false,
          }],
        })
      }
      if (url === '/api/clusters/alpha/node-labels' && method === 'PUT') {
        puts.push(JSON.parse(String(init?.body)))
        return Response.json({ node: 'node-a', labels: {} })
      }
      if (url === '/api/clusters/alpha/namespaces' && method === 'GET') {
        return Response.json({ namespaces: ['team-a', 'team-b'] })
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
        <GatewayNodeLabelsAction node="node-a" />
      </QueryClientProvider>,
    )
  })
  await tick()
}

async function tick() {
  await act(async () => { await new Promise(r => setTimeout(r, 10)) })
}

// 弹窗 portal 到 body，查询一律走 document.body。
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

async function openDialog() {
  await click(buttonByText('Labels')!)
}

describe('GatewayNodeLabelsAction', () => {
  it('renders nothing outside the gateway form, for non-admins, or without a /c/<name> basename', async () => {
    stubFetch()
    gatewayCapable = false
    await render()
    expect(container.textContent).toBe('')
    gatewayCapable = true
    adminFlag = false
    await render()
    expect(container.textContent).toBe('')
    adminFlag = true
    basename = '/'
    await render()
    expect(container.textContent).toBe('')
  })

  it('opens the editor prefilled with the node labels, sorted by key', async () => {
    stubFetch()
    await render()
    expect(buttonByText('Labels')).toBeTruthy()
    await openDialog()
    expect(document.body.textContent).toContain('Node labels')
    expect(document.body.textContent).toContain('node-a')
    const keys = Array.from(document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label key"]')).map(i => i.value)
    expect(keys).toEqual(['namespace', 'pool'])
    const values = Array.from(document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label value"]')).map(i => i.value)
    expect(values).toEqual(['team-a', 'gpu'])
    // 未改动时 Save 禁用。
    expect(buttonByText('Save')!.disabled).toBe(true)
  })

  it('saves only the changed keys as a merge patch and closes', async () => {
    stubFetch()
    await render()
    await openDialog()
    const valueInputs = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label value"]')
    // 行按键排序：namespace 在前、pool 在后，改第二行。
    await act(async () => setInputValue(valueInputs[1], 'cpu'))
    expect(buttonByText('Save')!.disabled).toBe(false)
    await click(buttonByText('Save')!)
    expect(puts).toEqual([{ node: 'node-a', labels: { pool: 'cpu' } }])
    expect(document.body.textContent).not.toContain('Node labels')
  })

  it('removing a row nulls the key in the patch', async () => {
    stubFetch()
    await render()
    await openDialog()
    await click(document.body.querySelector('button[aria-label="Remove label pool"]')!)
    await click(buttonByText('Save')!)
    expect(puts).toEqual([{ node: 'node-a', labels: { pool: null } }])
  })

  it('adds a new label row and includes it in the patch', async () => {
    stubFetch()
    await render()
    await openDialog()
    await click(buttonByText('Add label')!)
    const keyInputs = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label key"]')
    const valueInputs = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label value"]')
    await act(async () => {
      setInputValue(keyInputs[2], 'tier')
      setInputValue(valueInputs[2], 'prod')
    })
    await click(buttonByText('Save')!)
    expect(puts).toEqual([{ node: 'node-a', labels: { tier: 'prod' } }])
  })

  it('blocks duplicate keys with an inline issue instead of saving', async () => {
    stubFetch()
    await render()
    await openDialog()
    await click(buttonByText('Add label')!)
    const keyInputs = document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Label key"]')
    await act(async () => setInputValue(keyInputs[2], 'pool'))
    expect(document.body.textContent).toContain('Duplicate label key: pool')
    expect(buttonByText('Save')!.disabled).toBe(true)
    expect(puts.length).toBe(0)
  })
})