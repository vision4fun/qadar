// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayAcrSettings } from './GatewayAcrSettings'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]

// 配置 API 在网关根路径；secret 永不回显（GET 视图无 accessKeySecret）。
function stubFetch(opts: { configured?: boolean; testFails?: boolean; globalAvailable?: boolean; inherit?: boolean } = {}) {
  const globalAvailable = opts.globalAvailable ?? false
  let current: { configured: boolean; globalAvailable: boolean; region?: string; instanceId?: string; accessKeyId?: string; registryDomain?: string } =
    opts.configured === false ? { configured: false, globalAvailable } : {
      configured: !opts.inherit || globalAvailable, globalAvailable, region: 'cn-hangzhou',
      instanceId: 'cri-test123', accessKeyId: opts.inherit ? undefined : 'LTAI-test',
    }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body as string | undefined })
      if (url === '/api/acr/config' && method === 'GET') {
        return Response.json(current)
      }
      if (url === '/api/acr/config' && method === 'PUT') {
        const body = JSON.parse(init?.body as string) as Record<string, string>
        current = {
          configured: true, globalAvailable, region: body.region, instanceId: body.instanceId,
          accessKeyId: body.accessKeyId || undefined, registryDomain: body.registryDomain || undefined,
        }
        return Response.json(current)
      }
      if (url === '/api/acr/config' && method === 'DELETE') {
        current = { configured: false, globalAvailable }
        return Response.json({ removed: true })
      }
      if (url === '/api/acr/test' && method === 'POST') {
        return opts.testFails
          ? Response.json({ error: 'NoPrivilege: the AccessKey is not authorized' }, { status: 502 })
          : Response.json({ ok: true })
      }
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

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <GatewayAcrSettings active />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

function input(ariaLabel: string): HTMLInputElement {
  const el = container.querySelector(`[aria-label="${ariaLabel}"]`) as HTMLInputElement | null
  if (!el) throw new Error(`input not found: ${ariaLabel}`)
  return el
}

function setInput(ariaLabel: string, value: string) {
  const el = input(ariaLabel)
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function button(label: string): HTMLButtonElement {
  const el = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label))
  if (!el) throw new Error(`button not found: ${label}`)
  return el as HTMLButtonElement
}

async function click(label: string) {
  await act(async () => button(label).click())
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

function modeSelect() {
  return container.querySelector('select') as HTMLSelectElement
}

async function selectMode(value: 'global' | 'local') {
  await act(async () => {
    const select = modeSelect()
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

describe('GatewayAcrSettings', () => {
  it('prefills non-secret fields and never echoes a secret', async () => {
    stubFetch()
    await render()
    expect(input('ACR region').value).toBe('cn-hangzhou')
    expect(input('ACR instance ID').value).toBe('cri-test123')
    expect(input('ACR AccessKey ID').value).toBe('LTAI-test')
    expect(input('ACR AccessKey Secret').value).toBe('')
    expect(input('ACR AccessKey Secret').placeholder).toContain('Leave empty to keep')
  })

  it('saves the connection and clears the secret input afterwards', async () => {
    stubFetch()
    await render()
    setInput('ACR region', 'cn-shanghai')
    setInput('ACR AccessKey Secret', 'sk-new')
    await click('Save')
    const put = calls.find(c => c.url === '/api/acr/config' && c.method === 'PUT')
    expect(put?.body).toBe(JSON.stringify({
      region: 'cn-shanghai', instanceId: 'cri-test123', accessKeyId: 'LTAI-test',
      accessKeySecret: 'sk-new', registryDomain: '',
    }))
    expect(container.textContent).toContain('Saved.')
    expect(input('ACR AccessKey Secret').value).toBe('')
  })

  it('submits an empty secret to keep the stored one', async () => {
    stubFetch()
    await render()
    await click('Save')
    const put = calls.find(c => c.method === 'PUT')
    expect(JSON.parse(put!.body!).accessKeySecret).toBe('')
  })

  it('reports a successful connection test', async () => {
    stubFetch()
    await render()
    await click('Test connection')
    const test = calls.find(c => c.url === '/api/acr/test' && c.method === 'POST')
    expect(test).toBeTruthy()
    // 测试直接携带表单当前值；secret 留空即沿用已存值。
    expect(JSON.parse(test!.body!)).toEqual({
      region: 'cn-hangzhou', instanceId: 'cri-test123', accessKeyId: 'LTAI-test',
      accessKeySecret: '', registryDomain: '',
    })
    expect(container.textContent).toContain('Connection OK.')
  })

  it('tests unsaved edits without saving them first', async () => {
    stubFetch()
    await render()
    setInput('ACR region', 'cn-shanghai')
    setInput('ACR instance ID', 'cri-edited')
    setInput('ACR AccessKey Secret', 'sk-new')
    await click('Test connection')
    const test = calls.find(c => c.url === '/api/acr/test' && c.method === 'POST')
    expect(JSON.parse(test!.body!)).toEqual({
      region: 'cn-shanghai', instanceId: 'cri-edited', accessKeyId: 'LTAI-test',
      accessKeySecret: 'sk-new', registryDomain: '',
    })
    // 测试不触发保存，已存连接不受影响；表单值也不被清空。
    expect(calls.some(c => c.method === 'PUT')).toBe(false)
    expect(input('ACR region').value).toBe('cn-shanghai')
    expect(input('ACR AccessKey Secret').value).toBe('sk-new')
    expect(container.textContent).toContain('Connection OK.')
  })

  it('surfaces the gateway error detail from a failed test', async () => {
    stubFetch({ testFails: true })
    await render()
    await click('Test connection')
    expect(container.textContent).toContain('NoPrivilege: the AccessKey is not authorized')
  })

  it('removes the connection only after confirmation', async () => {
    stubFetch()
    await render()
    await click('Remove connection')
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
    expect(container.textContent).toContain('Remove the ACR connection?')
    await click('Remove')
    expect(calls.some(c => c.url === '/api/acr/config' && c.method === 'DELETE')).toBe(true)
    expect(container.textContent).toContain('ACR connection removed.')
  })

  it('tests a draft global selection without sending or overwriting the independent key', async () => {
    stubFetch({ globalAvailable: true })
    await render()
    expect(modeSelect().value).toBe('local')
    await act(async () => setInput('ACR AccessKey Secret', 'fixture-draft-secret'))
    await selectMode('global')
    expect(container.querySelector('[aria-label="ACR AccessKey Secret"]')).toBeNull()
    expect(container.textContent).toContain('removes the stored independent credential')
    await click('Test connection')
    const request = calls.find(c => c.method === 'POST')
    expect(JSON.parse(request!.body!)).toMatchObject({ accessKeyId: '', accessKeySecret: '' })
    expect(calls.some(c => c.method === 'PUT')).toBe(false)
    await selectMode('local')
    expect(input('ACR AccessKey ID').value).toBe('LTAI-test')
    expect(input('ACR AccessKey Secret').value).toBe('fixture-draft-secret')
    await selectMode('global')
    await click('Save')
    const put = calls.find(c => c.method === 'PUT')
    expect(JSON.parse(put!.body!)).toMatchObject({ accessKeyId: '', accessKeySecret: '' })
    expect(modeSelect().value).toBe('global')
    await selectMode('local')
    expect(input('ACR AccessKey ID').value).toBe('')
    expect(input('ACR AccessKey Secret').value).toBe('')
    expect(button('Save').disabled).toBe(true)
  })

  it('keeps a stored global selection visible if the startup credential is missing', async () => {
    stubFetch({ inherit: true })
    await render()
    expect(modeSelect().value).toBe('global')
    expect(container.textContent).toContain('No global Aliyun AccessKey is configured on the gateway.')
    expect(button('Test connection').disabled).toBe(true)
    expect(button('Save').disabled).toBe(true)
  })

  it('allows testing a first-time form before anything is saved', async () => {
    stubFetch({ configured: false })
    await render()
    // 未保存且表单未填齐：不可测试，也不展示移除按钮。
    expect(button('Test connection').disabled).toBe(true)
    expect([...container.querySelectorAll('button')].some(b => b.textContent?.includes('Remove connection'))).toBe(false)
    setInput('ACR region', 'cn-hangzhou')
    setInput('ACR instance ID', 'cri-first')
    setInput('ACR AccessKey ID', 'LTAI-first')
    // 首次填写没有已存 secret，必须填 secret 才可测试。
    expect(button('Test connection').disabled).toBe(true)
    setInput('ACR AccessKey Secret', 'sk-first')
    expect(button('Test connection').disabled).toBe(false)
    await click('Test connection')
    const test = calls.find(c => c.url === '/api/acr/test' && c.method === 'POST')
    expect(JSON.parse(test!.body!).accessKeySecret).toBe('sk-first')
    expect(calls.some(c => c.method === 'PUT')).toBe(false)
    expect(container.textContent).toContain('Connection OK.')
  })
})