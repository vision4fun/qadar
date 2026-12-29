// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayAckAgentSettings } from './GatewayAckAgentSettings'

vi.mock('@radar-web/api/config', () => ({ getBasename: () => '/c/alpha' }))

const empty = { configured: false, globalAvailable: false, region: '', clusterId: '', accessKeyId: '', language: 'zh', timeoutSeconds: 45 }
const stored = { ...empty, configured: true, region: 'cn-hangzhou', clusterId: 'fixture-alpha', accessKeyId: 'fixture-key-a' }
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]

function mockGateway(initial = stored, denied = false) {
  let current = { ...initial }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: init?.body as string | undefined })
    if (url === '/api/clusters?managed=1') return Response.json([{ name: 'beta' }, { name: 'alpha' }, { name: 'retiring', removing: true }])
    if (url === '/api/ack-agent/test?cluster=alpha' && method === 'POST') {
      return denied ? new Response('Could not reach ACK Agent.', { status: 502 }) : Response.json({ ok: true })
    }
    if (url === '/api/ack-agent/config?cluster=beta' && method === 'GET') return Response.json(empty)
    if (url === '/api/ack-agent/config?cluster=alpha') {
      if (method === 'PUT') {
        const { region, clusterId, accessKeyId, language, timeoutSeconds } = JSON.parse(String(init?.body))
        current = { configured: true, globalAvailable: initial.globalAvailable, region, clusterId, accessKeyId, language, timeoutSeconds }
      } else if (method === 'DELETE') {
        current = { ...empty, globalAvailable: initial.globalAvailable }
      }
      return Response.json(current)
    }
    return new Response('unexpected', { status: 500 })
  }))
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  calls = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient()
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  client.clear()
  vi.unstubAllGlobals()
})

async function render() {
  await act(async () => root.render(<QueryClientProvider client={client}><GatewayAckAgentSettings /></QueryClientProvider>))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}

function field<T extends HTMLInputElement | HTMLSelectElement>(label: string): T {
  const element = [...container.querySelectorAll('label')].find(el => el.firstElementChild?.textContent === label)?.querySelector('input, select')
  if (!element) throw new Error(`Field not found: ${label}`)
  return element as T
}

function button(label: string) {
  const element = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
  if (!element) throw new Error(`Button not found: ${label}`)
  return element
}

async function type(label: string, value: string) {
  const input = field<HTMLInputElement>(label)
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function select(label: string, value: string) {
  await act(async () => {
    const input = field<HTMLSelectElement>(label)
    input.value = value
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}

const click = async (label: string) => { await act(async () => button(label).click()) }

describe('网关 ACK Agent 设置', () => {
  it('没有纳管集群时仍显示付费提示和积分入口', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])))
    await render()
    expect(container.textContent).toContain('No managed clusters are available.')
    expect(container.textContent).toContain('ACK Agent is a paid feature.')
    const link = container.querySelector('a')
    expect(link?.textContent?.trim()).toBe('View usage and purchase credits')
    expect(link?.href).toBe('https://ecs.console.aliyun.com/ecagent/usage')
    expect(link?.target).toBe('_blank')
  })

  it('默认选当前集群，切换时不带上一个集群的草稿或密钥', async () => {
    mockGateway()
    await render()
    const picker = field<HTMLSelectElement>('Managed cluster')
    expect(picker.value).toBe('alpha')
    expect([...picker.options].map(option => option.value)).toEqual(['beta', 'alpha'])
    expect(field('ACK cluster ID').value).toBe('fixture-alpha')
    expect(field<HTMLInputElement>('AccessKey Secret').type).toBe('password')
    expect(field('AccessKey Secret').value).toBe('')
    await type('AccessKey Secret', 'fixture-new-secret')
    await select('Managed cluster', 'beta')
    expect(field('ACK cluster ID').value).toBe('')
    expect(field('AccessKey Secret').value).toBe('')
    expect(button('Test connection').disabled).toBe(true)
    await select('Managed cluster', 'alpha')
    expect(field('ACK cluster ID').value).toBe('fixture-alpha')
    expect(field('AccessKey Secret').value).toBe('')
  })

  it('首次可用草稿试连，只有保存才提交配置', async () => {
    mockGateway(empty)
    await render()
    await type('ACK region', 'cn-beijing')
    await type('ACK cluster ID', 'fixture-draft')
    await type('AccessKey ID', 'fixture-key-draft')
    await type('AccessKey Secret', 'fixture-secret-draft')
    await type('Timeout (seconds)', '9')
    expect(button('Test connection').disabled).toBe(true)
    await type('Timeout (seconds)', '60')
    await select('Agent language', 'en')
    await click('Test connection')
    expect(calls.filter(call => call.method !== 'GET')).toEqual([{
      url: '/api/ack-agent/test?cluster=alpha', method: 'POST', body: expect.any(String),
    }])
    expect(JSON.parse(calls.at(-1)!.body!)).toMatchObject({ clusterId: 'fixture-draft', accessKeySecret: 'fixture-secret-draft', language: 'en', timeoutSeconds: 60 })
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Nothing was saved.')
    expect(container.textContent).toContain('Not configured')
    await click('Save')
    expect(calls.at(-1)).toMatchObject({ url: '/api/ack-agent/config?cluster=alpha', method: 'PUT' })
    expect(field('AccessKey Secret').value).toBe('')
    expect(container.querySelector('[role="status"]')?.textContent).toBe('ACK Agent settings saved.')
  })

  it('相同 AccessKey 可留空保留 Secret，换 ID 则要求新 Secret', async () => {
    mockGateway()
    await render()
    expect(button('Save').disabled).toBe(false)
    expect(container.textContent).toContain('Leave empty to keep the stored secret')
    await type('AccessKey ID', 'fixture-new-key')
    expect(button('Save').disabled).toBe(true)
    expect(button('Test connection').disabled).toBe(true)
    expect(container.textContent).toContain('Enter the secret for this AccessKey ID.')
    await type('AccessKey Secret', 'fixture-new-secret')
    expect(button('Test connection').disabled).toBe(false)
  })

  it('切换为全局凭据后可免保存试连，保存时才清除已存独立凭据', async () => {
    mockGateway({ ...stored, globalAvailable: true })
    await render()
    expect(field('Authentication mode').value).toBe('local')
    await type('AccessKey Secret', 'fixture-draft-secret')
    await select('Authentication mode', 'global')
    expect(() => field('AccessKey Secret')).toThrow('Field not found')
    expect(container.textContent).toContain('removes the stored independent credential')
    await click('Test connection')
    const request = calls.find(call => call.method === 'POST')
    expect(JSON.parse(request!.body!)).toEqual({
      region: 'cn-hangzhou', clusterId: 'fixture-alpha', language: 'zh', timeoutSeconds: 45,
      accessKeyId: '', accessKeySecret: '',
    })
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
    await select('Authentication mode', 'local')
    expect(field('AccessKey ID').value).toBe('fixture-key-a')
    expect(field('AccessKey Secret').value).toBe('fixture-draft-secret')
    await select('Authentication mode', 'global')
    await click('Save')
    const put = calls.find(call => call.method === 'PUT')
    expect(JSON.parse(put!.body!)).toMatchObject({ accessKeyId: '', accessKeySecret: '' })
    expect(field('Authentication mode').value).toBe('global')
    await select('Authentication mode', 'local')
    expect(field('AccessKey ID').value).toBe('')
    expect(field('AccessKey Secret').value).toBe('')
    expect(button('Save').disabled).toBe(true)
  })

  it('全局凭据未加载时仍显示此前的全局选择，并禁止试连和保存', async () => {
    mockGateway({ ...stored, configured: false, accessKeyId: '' })
    await render()
    expect(field('Authentication mode').value).toBe('global')
    expect(container.textContent).toContain('No global Aliyun AccessKey is configured on the gateway.')
    expect(button('Test connection').disabled).toBe(true)
    expect(button('Save').disabled).toBe(true)
  })

  it('试连失败保留配置和草稿；移除需要确认', async () => {
    mockGateway(stored, true)
    await render()
    await type('ACK region', 'cn-beijing')
    await click('Test connection')
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not reach ACK Agent.')
    expect(field('ACK region').value).toBe('cn-beijing')
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
    await click('Remove connection')
    await click('Cancel')
    expect(calls.some(call => call.method === 'DELETE')).toBe(false)
    await click('Remove connection')
    await click('Remove')
    expect(calls.at(-1)).toMatchObject({ url: '/api/ack-agent/config?cluster=alpha', method: 'DELETE' })
    expect(field('ACK region').value).toBe('')
    expect(container.textContent).toContain('Not configured')
  })
})
