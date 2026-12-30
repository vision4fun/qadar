// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayCostPrometheusAction, GatewayCostWeightsAction, weightsSourceLabel } from './GatewayCostWeightsAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// 门控三要素各自可拨：网关 capability、超管判定、路由 basename。
let gatewayCapable = true
let adminFlag = true
let basename = '/c/alpha'
vi.mock('@radar-web/api/client', () => ({
  useCapabilities: () => ({ data: { multiClusterGateway: gatewayCapable }, isError: false }),
}))
vi.mock('@radar-web/api/config', () => ({ getBasename: () => basename }))
vi.mock('./GatewayClustersSettings', () => ({
  useGatewayAdminMeQuery: (enabled: boolean) => ({
    data: enabled ? { username: 'alice@example.com', admin: adminFlag } : undefined,
    isError: false,
  }),
}))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let puts: { cpu: number; memory: number }[]
let adapterInstalled: boolean
let current: { cpu: number; memory: number }
let putFails: boolean
let recommend: Record<string, number> | undefined

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/clusters/alpha/cost-weights' && method === 'GET') {
        return Response.json({ adapter: adapterInstalled, cpu: current.cpu, memory: current.memory, source: 'args', ...(recommend ? { recommend } : {}) })
      }
      if (url === '/api/clusters/alpha/cost-weights' && method === 'PUT') {
        if (putFails) return new Response('adapter rollout failed', { status: 502 })
        const body = JSON.parse(String(init?.body)) as { cpu: number; memory: number }
        puts.push(body)
        current = { cpu: body.cpu, memory: body.memory }
        return Response.json({ adapter: true, cpu: body.cpu, memory: body.memory, source: 'args' })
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
  adapterInstalled = true
  current = { cpu: 1, memory: 0 }
  putFails = false
  recommend = undefined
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
        <GatewayCostWeightsAction />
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

function slider(): HTMLInputElement {
  return document.body.querySelector('input[type="range"]') as HTMLInputElement
}

function setSliderValue(value: number) {
  const input = slider()
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, String(value))
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

async function openDialog() {
  await click(buttonByText('Cost weights')!)
}

describe('ACK 成本空态配置检查', () => {
  async function mountDiagnostic(onSynced = vi.fn()) {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><GatewayCostPrometheusAction onSynced={onSynced} /></QueryClientProvider>)
    })
    await tick()
  }

  it('普通用户不发诊断请求', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    adminFlag = false
    await mountDiagnostic()
    expect(request).not.toHaveBeenCalled()
  })

  it('未安装时给出 ACK 官方指引，安装后可重新检查', async () => {
    const request = vi.fn(async () => Response.json({ status: 'unverified' }))
      .mockResolvedValueOnce(Response.json({ status: 'not_installed' }))
    vi.stubGlobal('fetch', request)
    await mountDiagnostic()
    expect(container.textContent).toContain('install ack-alibaba-cloud-metrics-adapter')
    const guide = container.querySelector('a')
    expect(guide?.textContent).toBe('View ACK installation guide')
    expect(guide?.href).toBe('https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/call-the-cost-v2-api-to-query-cost-data')
    expect(buttonByText('Sync cluster configuration')).toBeUndefined()

    await click(buttonByText('Recheck adapter')!)
    expect(request).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('Open Applications → Helm in the ACK console')
    expect(container.querySelector('a')?.textContent).toBe('View ACK Prometheus configuration guide')
    expect(buttonByText('Sync cluster configuration')).toBeUndefined()
  })

  it.each([
    ['读取适配器失败', () => Response.json({ status: 'check_failed' })],
    ['诊断请求失败', () => new Response(null, { status: 502 })],
  ])('%s时不提示安装或同步', async (_name, response) => {
    vi.stubGlobal('fetch', vi.fn(async () => response()))
    await mountDiagnostic()
    expect(container.textContent).toContain('Could not check whether the adapter is installed.')
    expect(container.querySelector('a')).toBeNull()
    expect(buttonByText('Recheck adapter')).toBeDefined()
    expect(buttonByText('Sync cluster configuration')).toBeUndefined()
  })

  it('已安装但 Radar 缺少 Prometheus URL 时提示先补配置', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'no_cluster_config' })))
    await mountDiagnostic()
    expect(container.textContent).toContain('Set the Prometheus URL in the Radar cluster settings before synchronizing.')
    expect(buttonByText('Sync cluster configuration')).toBeUndefined()
  })

  it('配置一致但仍无成本数据时引导检查 Cost V2，不提示重复同步', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'match' })))
    await mountDiagnostic()
    expect(container.textContent).toContain('The Helm Prometheus settings match this cluster.')
    expect(container.querySelector('a')?.textContent).toBe('View ACK Cost V2 guide')
    expect(buttonByText('Sync cluster configuration')).toBeUndefined()
  })

  it('鉴权值无法自动同步时保留 ACK 控制台指引', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'mismatch', authMismatch: true, requiresManualAuth: true })))
    await mountDiagnostic()
    expect(container.textContent).toContain('Authorization differs.')
    expect(container.textContent).toContain('Configure authentication in the ACK console.')
    expect(buttonByText('Sync cluster configuration')).toBeUndefined()
  })

  it('需要双人审批时不显示直接同步按钮', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'mismatch', urlMismatch: true, authMismatch: true, requiresApproval: true })))
    await mountDiagnostic()
    expect(container.textContent).toContain('This cluster requires two-person approval')
    expect(buttonByText('Sync cluster configuration')).toBeUndefined()
  })

  it('URL 和鉴权有差异时都可同步，确认后发送空 POST', async () => {
    const onSynced = vi.fn()
    const endpoint = '/api/clusters/alpha/cost-prometheus'
    const request = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? Response.json({ synced: true, costReady: false })
      : Response.json({ status: 'mismatch', urlMismatch: true, authMismatch: true, canSync: true }))
    vi.stubGlobal('fetch', request)
    await mountDiagnostic(onSynced)
    expect(request.mock.calls.map(([url]) => url)).toEqual([endpoint])
    expect(container.textContent).toContain('Authorization differs.')
    expect(container.textContent).not.toContain('Open Applications → Helm')
    await click(buttonByText('Sync cluster configuration')!)
    expect(document.body.textContent).toContain('the Helm chart stores it in the release record')
    expect(request).toHaveBeenCalledTimes(1)
    await click(buttonByText('Confirm sync')!)
    expect(request).toHaveBeenLastCalledWith(endpoint, { method: 'POST', credentials: 'same-origin' })
    expect(container.textContent).toContain('Cost data is not confirmed yet')
    expect(buttonByText('Sync cluster configuration')).toBeUndefined()
    expect(onSynced).toHaveBeenCalledTimes(1)
  })
})

describe('GatewayCostWeightsAction', () => {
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

  it('stays hidden when the adapter is not installed or the probe fails', async () => {
    stubFetch()
    adapterInstalled = false
    await render()
    expect(buttonByText('Cost weights')).toBeUndefined()
    // Probe failure (500 on every call) must not surface an entry either.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 502 })))
    client.clear()
    await render()
    expect(buttonByText('Cost weights')).toBeUndefined()
  })

  it('shows the current weights and seeds the slider from them', async () => {
    stubFetch()
    current = { cpu: 0.6, memory: 0.4 }
    await render()
    await openDialog()
    expect(document.body.textContent).toContain('Current: CPU 60% · Memory 40%')
    expect(document.body.textContent).toContain('adapter args')
    expect(slider().value).toBe('60')
    // Unchanged draft: Apply stays disabled.
    expect(buttonByText('Apply')!.disabled).toBe(true)
  })

  it('dragging the slider keeps the two shares summing to 100 and applies on demand', async () => {
    stubFetch()
    // Seed cost caches so the post-apply invalidation is observable.
    client.setQueryData(['opencost-summary', []], { available: true })
    client.setQueryData(['opencost-nodes'], { available: true })
    client.setQueryData(['opencost-trend', '24h'], { available: true })
    await render()
    await openDialog()
    await act(async () => setSliderValue(30))
    expect(document.body.textContent).toContain('30%')
    expect(document.body.textContent).toContain('70%')
    expect(buttonByText('Apply')!.disabled).toBe(false)
    await click(buttonByText('Apply')!)
    expect(puts).toEqual([{ cpu: 0.3, memory: 0.7 }])
    // Dialog closed, cost caches invalidated, weights refetched with the new values.
    expect(slider()).toBeNull()
    expect(client.getQueryState(['opencost-summary', []])?.isInvalidated).toBe(true)
    expect(client.getQueryState(['opencost-nodes'])?.isInvalidated).toBe(true)
    expect(client.getQueryState(['opencost-trend', '24h'])?.isInvalidated).toBe(true)
    await openDialog()
    expect(slider().value).toBe('30')
  })

  it('presets jump the slider to the extremes and the midpoint', async () => {
    stubFetch()
    await render()
    await openDialog()
    await click(buttonByText('Memory only')!)
    expect(slider().value).toBe('0')
    await click(buttonByText('Balanced')!)
    expect(slider().value).toBe('50')
    await click(buttonByText('CPU only')!)
    expect(slider().value).toBe('100')
    // Back at the current value: Apply disabled again.
    expect(buttonByText('Apply')!.disabled).toBe(true)
  })

  it('keeps the dialog open and surfaces the error when the write fails', async () => {
    stubFetch()
    putFails = true
    await render()
    await openDialog()
    await act(async () => setSliderValue(40))
    await click(buttonByText('Apply')!)
    expect(puts).toEqual([])
    expect(document.body.textContent).toContain('adapter rollout failed')
    expect(slider().value).toBe('40')
  })

  it('cancel closes without writing', async () => {
    stubFetch()
    await render()
    await openDialog()
    await act(async () => setSliderValue(20))
    await click(buttonByText('Cancel')!)
    expect(slider()).toBeNull()
    expect(puts).toEqual([])
  })

  it('shows the watermark recommendation and applies it on demand', async () => {
    stubFetch()
    recommend = {
      cpuLevel: 0.4, memoryLevel: 0.8, cpu: 0.3333, memory: 0.6667, nodes: 3, pods: 42,
      cpuRequest: 4, cpuCapacity: 10, memoryRequest: 16 * 1024 ** 3, memoryCapacity: 20 * 1024 ** 3, virtualNodes: 0,
    }
    await render()
    await openDialog()
    expect(document.body.textContent).toContain('Recommended split')
    expect(document.body.textContent).toContain('CPU 33% · Memory 67%')
    expect(document.body.textContent).toContain('Scheduling watermark: CPU 40% · Memory 80% · 3 Nodes / 42 Pods')
    expect(document.body.textContent).toContain('Requests ÷ capacity: CPU 4 / 10 cores · Memory 16 / 20 Gi')
    expect(document.body.textContent).not.toContain('Capacity excludes')
    // 采用推荐只填草稿，仍需 Apply 才写。
    expect(puts).toEqual([])
    await click(buttonByText('Use recommended')!)
    expect(slider().value).toBe('33')
    expect(buttonByText('Apply')!.disabled).toBe(false)
    await click(buttonByText('Apply')!)
    expect(puts).toEqual([{ cpu: 0.33, memory: 0.67 }])
  })

  it('keeps sub-percent watermarks visible and flags excluded virtual nodes', async () => {
    stubFetch()
    recommend = {
      cpuLevel: 0.0049, memoryLevel: 0.0002, cpu: 0.96, memory: 0.04, nodes: 6, pods: 40,
      cpuRequest: 4.9, cpuCapacity: 1000, memoryRequest: 0.4 * 1024 ** 3, memoryCapacity: 2048 * 1024 ** 3, virtualNodes: 1,
    }
    await render()
    await openDialog()
    // 不足 1% 的水位保留两位小数，不能被舍入成 0%。
    expect(document.body.textContent).toContain('Scheduling watermark: CPU 0.49% · Memory 0.02% · 6 Nodes / 40 Pods')
    expect(document.body.textContent).toContain('Requests ÷ capacity: CPU 4.9 / 1000 cores · Memory 0.4 / 2048 Gi')
    expect(document.body.textContent).toContain('Capacity excludes 1 virtual node')
  })

  it('hides the recommendation block when the gateway cannot compute one', async () => {
    stubFetch()
    await render()
    await openDialog()
    expect(document.body.textContent).not.toContain('Recommended split')
    expect(buttonByText('Use recommended')).toBeUndefined()
  })
})

describe('weightsSourceLabel', () => {
  it('maps the three probe sources', () => {
    expect(weightsSourceLabel('args')).toBe('adapter args')
    expect(weightsSourceLabel('helm')).toBe('Helm values')
    expect(weightsSourceLabel('default')).toBe('component default')
    expect(weightsSourceLabel('')).toBe('component default')
  })
})