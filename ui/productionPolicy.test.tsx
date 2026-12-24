// @vitest-environment jsdom
// useProductionPolicy hook 测试：策略读取（网关根 API + 路径推导集群名）、
// ask/settle 确认承诺对、独立 Radar 零请求。宿主对话框的接线由构建期补丁
// 保证（锚点校验），此处只验 hook 自身契约。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useProductionPolicy } from './productionPolicy'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: string[]
let latest: ReturnType<typeof useProductionPolicy>

function Harness() {
  latest = useProductionPolicy()
  return <div>{latest.policy}</div>
}

function stubFetch(clusters: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url)
      if (url === '/api/clusters') return Response.json(clusters)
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

async function render(pathname: string) {
  vi.stubGlobal('location', { pathname })
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

describe('useProductionPolicy', () => {
  it('reads the confirm policy of the cluster served at this path', async () => {
    stubFetch([{ name: 'alpha', production: true, confirmPolicy: 'confirm' }])
    await render('/c/alpha/')
    expect(calls).toContain('/api/clusters')
    expect(latest.clusterName).toBe('alpha')
    expect(latest.policy).toBe('confirm')
    expect(latest.pending).toBeNull()
  })

  it('reports no policy for a non-production cluster', async () => {
    stubFetch([{ name: 'alpha', production: false, confirmPolicy: 'dual' }])
    await render('/c/alpha/')
    expect(latest.policy).toBe('')
  })

  it('defaults a production cluster without an explicit policy to confirm', async () => {
    stubFetch([{ name: 'alpha', production: true }])
    await render('/c/alpha/')
    expect(latest.policy).toBe('confirm')
  })

  it('asks then settles the confirmation promise', async () => {
    stubFetch([{ name: 'alpha', production: true, confirmPolicy: 'confirm' }])
    await render('/c/alpha/')
    let answer: boolean | undefined
    await act(async () => {
      void latest.ask(['Deployment shop/web', 'Service shop/web']).then(v => { answer = v })
    })
    expect(latest.pending).toEqual(['Deployment shop/web', 'Service shop/web'])
    await act(async () => { latest.settle(true) })
    expect(answer).toBe(true)
    expect(latest.pending).toBeNull()

    // A declined confirmation resolves false and clears the pending lines.
    await act(async () => {
      void latest.ask(['Deployment shop/web']).then(v => { answer = v })
    })
    await act(async () => { latest.settle(false) })
    expect(answer).toBe(false)
    expect(latest.pending).toBeNull()
  })

  it('stays silent on standalone Radar (no /c/<name> prefix)', async () => {
    stubFetch([])
    await render('/')
    expect(calls).not.toContain('/api/clusters')
    expect(latest.policy).toBe('')
  })
})