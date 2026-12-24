// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AcrImagePicker, gatewayClusterFromPath } from './AcrImagePicker'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: string[]
let picked: string[]

// 按三级接口路由的 fetch 替身：namespaces 恒定，repos/tags 按查询参数应答。
function stubFetch(opts: { namespacesOk?: boolean; reposOk?: boolean; tagsOk?: boolean } = {}) {
  const { namespacesOk = true, reposOk = true, tagsOk = true } = opts
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url)
      if (url.startsWith('/api/acr/namespaces')) {
        return namespacesOk
          ? Response.json({ configured: true, registry: 'r.example.com', namespaces: ['shop', 'infra'] })
          : new Response('boom', { status: 502 })
      }
      if (url.startsWith('/api/acr/repos')) {
        return reposOk ? Response.json({ repos: ['api', 'worker'] }) : new Response('boom', { status: 502 })
      }
      if (url.startsWith('/api/acr/tags')) {
        return tagsOk ? Response.json({ tags: ['v3', 'v2', 'v1'] }) : new Response('boom', { status: 502 })
      }
      return new Response('unexpected', { status: 500 })
    }),
  )
}

// 受控外壳：镜像草稿由宿主持有（与弹窗/表单同一形态）。
function Harness({ enabled = true, initialValue = '' }: { enabled?: boolean; initialValue?: string }) {
  const [value, setValue] = useState(initialValue)
  return (
    <AcrImagePicker
      enabled={enabled}
      value={value}
      ariaLabel="New image"
      onChange={(image) => { picked.push(image); setValue(image) }}
    />
  )
}

beforeEach(() => {
  calls = []
  picked = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  client.clear()
  window.history.replaceState(null, '', '/')
  vi.unstubAllGlobals()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

async function render(enabled = true, initialValue = '') {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <Harness enabled={enabled} initialValue={initialValue} />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

function input(): HTMLInputElement {
  const el = container.querySelector('input[aria-label="New image"]')
  if (!el) throw new Error('image input not found')
  return el as HTMLInputElement
}

function column(label: string): HTMLUListElement | null {
  // 面板经 portal 挂 body，不在组件 root 内。
  return document.querySelector(`ul[aria-label="${label}"]`)
}

function options(label: string): string[] {
  const ul = column(label)
  if (!ul) throw new Error(`column not found: ${label}`)
  return [...ul.querySelectorAll('button span')].map((s) => s.textContent ?? '')
}

async function focusInput() {
  // jsdom 的 click() 不转移焦点：先 blur 保证 focus 事件必然触发。
  await act(async () => { input().blur(); input().focus() })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

async function clickOption(label: string, text: string) {
  const ul = column(label)
  if (!ul) throw new Error(`column not found: ${label}`)
  const btn = [...ul.querySelectorAll('button')].find((b) => b.querySelector('span')?.textContent === text)
  if (!btn) throw new Error(`option not found: ${label}/${text}`)
  await act(async () => { btn.click() })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

async function typeImage(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('gatewayClusterFromPath', () => {
  it('derives the cluster from the /c/<name>/ basename', () => {
    window.history.replaceState(null, '', '/c/alpha/workloads')
    expect(gatewayClusterFromPath()).toBe('alpha')
    window.history.replaceState(null, '', '/c/prod-eu/')
    expect(gatewayClusterFromPath()).toBe('prod-eu')
  })

  it('returns empty for standalone Radar paths', () => {
    window.history.replaceState(null, '', '/workloads')
    expect(gatewayClusterFromPath()).toBe('')
  })
})

describe('AcrImagePicker cascader', () => {
  it('drills namespace → repo → tag live and picks the full reference', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    stubFetch()
    await render()
    // 挂载只取命名空间一级；面板未聚焦不展开
    expect(calls).toEqual(['/api/acr/namespaces?cluster=alpha'])
    expect(column('ACR namespace')).toBeNull()

    await focusInput()
    expect(options('ACR namespace')).toEqual(['shop', 'infra'])
    // 面板脱离弹窗滚动容器裁剪：portal 到 body 而非组件 root 内
    expect(container.querySelector('ul[aria-label="ACR namespace"]')).toBeNull()
    // 恒三栏：未选级的列以引导空态占位，不随选择增删
    expect(column('ACR repository')).not.toBeNull()
    expect(column('ACR tag')).not.toBeNull()
    expect(column('ACR repository')?.textContent).toContain('Select a namespace first')
    expect(column('ACR tag')?.textContent).toContain('Select a repository first')

    // 选命名空间才取仓库
    await clickOption('ACR namespace', 'shop')
    expect(calls.at(-1)).toBe('/api/acr/repos?cluster=alpha&namespace=shop')
    expect(options('ACR repository')).toEqual(['api', 'worker'])

    // 选仓库才取 tag
    await clickOption('ACR repository', 'api')
    expect(calls.at(-1)).toBe('/api/acr/tags?cluster=alpha&namespace=shop&repo=api')
    expect(options('ACR tag')).toEqual(['v3', 'v2', 'v1'])

    // 点 tag 回传完整引用、写入输入框并收起面板
    await clickOption('ACR tag', 'v2')
    expect(picked.at(-1)).toBe('r.example.com/shop/api:v2')
    expect(input().value).toBe('r.example.com/shop/api:v2')
    expect(column('ACR namespace')).toBeNull()
  })

  it('accepts fully custom input alongside the panel', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    stubFetch()
    await render()
    await focusInput()
    await typeImage('nginx:1.25')
    expect(picked.at(-1)).toBe('nginx:1.25')
    expect(input().value).toBe('nginx:1.25')
  })

  it('resets downstream levels when the namespace changes', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    stubFetch()
    await render()
    await focusInput()
    await clickOption('ACR namespace', 'shop')
    await clickOption('ACR repository', 'api')
    await clickOption('ACR tag', 'v1')
    await focusInput()
    await clickOption('ACR namespace', 'infra')
    expect(column('ACR repository')).not.toBeNull()
    // 第三栏常驻：换命名空间后回到引导空态而非消失
    expect(column('ACR tag')).not.toBeNull()
    expect(column('ACR tag')?.textContent).toContain('Select a repository first')
    expect(calls.at(-1)).toBe('/api/acr/repos?cluster=alpha&namespace=infra')
  })

  it('seeds the selected path from an existing reference and highlights it', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    stubFetch()
    await render(true, 'r.example.com/shop/api:v2')
    await focusInput()
    // 展开即按现有引用回填路径并拉取仓库/tag
    expect(calls).toContain('/api/acr/repos?cluster=alpha&namespace=shop')
    expect(calls).toContain('/api/acr/tags?cluster=alpha&namespace=shop&repo=api')
    expect(options('ACR repository')).toEqual(['api', 'worker'])
    expect(options('ACR tag')).toEqual(['v3', 'v2', 'v1'])
    const highlighted = (label: string, text: string) => {
      const btn = [...column(label)!.querySelectorAll('button')].find((b) => b.querySelector('span')?.textContent === text)
      return btn?.className.includes('bg-skyhook-500/15') ?? false
    }
    expect(highlighted('ACR namespace', 'shop')).toBe(true)
    expect(highlighted('ACR repository', 'api')).toBe(true)
    expect(highlighted('ACR tag', 'v2')).toBe(true)
  })

  it('clears the draft via the clear button', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    stubFetch()
    await render()
    await focusInput()
    await clickOption('ACR namespace', 'shop')
    await clickOption('ACR repository', 'api')
    await clickOption('ACR tag', 'v2')
    const clear = container.querySelector('button[aria-label="Clear image"]')
    if (!clear) throw new Error('clear button not found')
    await act(async () => { (clear as HTMLButtonElement).click() })
    expect(picked.at(-1)).toBe('')
    expect(input().value).toBe('')
  })

  it('refetches namespaces on every mount (no stale cache)', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    stubFetch()
    await render()
    expect(calls).toHaveLength(1)
    await act(async () => root.unmount())
    root = createRoot(container)
    await render()
    expect(calls).toHaveLength(2)
  })

  it('degrades to a plain input when ACR is not configured or the API fails', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ configured: false, namespaces: [] })))
    await render()
    await focusInput()
    expect(column('ACR namespace')).toBeNull()
    expect(input()).not.toBeNull()

    stubFetch({ namespacesOk: false })
    await act(async () => root.unmount())
    root = createRoot(container)
    client.clear()
    await render()
    await focusInput()
    expect(column('ACR namespace')).toBeNull()
  })

  it('shows a retry hint on drill-down failure and refetches on re-select', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    stubFetch({ reposOk: false })
    await render()
    await focusInput()
    await clickOption('ACR namespace', 'shop')
    expect(document.body.textContent).toContain('Failed to load from ACR')
    const before = calls.length
    await clickOption('ACR namespace', 'shop')
    expect(calls.length).toBe(before + 1)
  })

  it('closes the panel on Escape and outside click', async () => {
    window.history.replaceState(null, '', '/c/alpha/')
    stubFetch()
    await render()
    await focusInput()
    expect(column('ACR namespace')).not.toBeNull()
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(column('ACR namespace')).toBeNull()
    await focusInput()
    expect(column('ACR namespace')).not.toBeNull()
    await act(async () => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(column('ACR namespace')).toBeNull()
  })

  it('does not fetch outside the gateway or when disabled', async () => {
    stubFetch()
    window.history.replaceState(null, '', '/')
    await render()
    await focusInput()
    expect(calls).toEqual([])
    expect(column('ACR namespace')).toBeNull()

    window.history.replaceState(null, '', '/c/alpha/')
    await render(false)
    await focusInput()
    expect(calls).toEqual([])
  })
})