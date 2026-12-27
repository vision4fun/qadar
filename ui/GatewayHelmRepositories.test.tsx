// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayHelmRepositories } from './GatewayHelmRepositories'

const mocks = vi.hoisted(() => ({
  admin: false,
  apiFetch: vi.fn(),
  refresh: vi.fn(),
}))
vi.mock('./GatewayClustersSettings', () => ({ useGatewayAdminMe: () => ({ admin: mocks.admin }) }))
vi.mock('@radar-web/api/config', () => ({ getApiBase: () => '/c/alpha/api' }))
vi.mock('@radar-web/api/client', () => ({
  apiFetch: mocks.apiFetch,
  useHelmRepositories: () => ({ data: [{ name: 'demo', url: 'https://charts.example.org' }] }),
  useUpdateRepositorySilent: () => ({ mutateAsync: mocks.refresh }),
}))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let queryClient: QueryClient
const onRemoved = vi.fn()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.clearAllMocks()
  mocks.admin = false
  mocks.apiFetch.mockResolvedValue(Response.json({ name: 'demo' }))
  mocks.refresh.mockResolvedValue(undefined)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  queryClient = new QueryClient()
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  queryClient.clear()
  vi.unstubAllGlobals()
})

async function click(label: string) {
  const button = [...document.querySelectorAll('button')].find(
    el => el.getAttribute('aria-label') === label || el.textContent?.trim() === label,
  )
  if (!button) throw new Error(`未找到按钮：${label}`)
  await act(async () => button.click())
}

async function open(admin: boolean) {
  mocks.admin = admin
  await act(async () => root.render(<QueryClientProvider client={queryClient}><GatewayHelmRepositories onRemoved={onRemoved} /></QueryClientProvider>))
  await click(admin ? 'Manage repositories' : 'View repositories')
}

describe('Helm 仓库', () => {
  it('非超管可刷新索引，但没有添加和移除入口', async () => {
    await open(false)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('https://charts.example.org')
    expect(document.querySelector('[role="dialog"] form')).toBeNull()
    expect(document.querySelector('[aria-label="Remove repository"]')).toBeNull()
    await click('Refresh index')
    expect(mocks.refresh).toHaveBeenCalledWith('demo')
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it('超管确认后才移除当前集群的仓库，并刷新目录缓存', async () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    await open(true)
    expect(document.querySelector('[role="dialog"] form')).not.toBeNull()
    await click('Remove repository')
    expect(document.body.textContent).toContain('Installed Releases are not uninstalled')
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    await click('Confirm removal')
    expect(mocks.apiFetch).toHaveBeenCalledWith('/c/alpha/api/helm/repositories', expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ name: 'demo', url: 'https://charts.example.org' }),
    }))
    expect(onRemoved).toHaveBeenCalledWith('demo')
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['helm-charts'] })
  })
})
