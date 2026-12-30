// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayAckAgentSettings } from './GatewayAckAgentSettings'

vi.mock('@radar-web/api/config', () => ({ getBasename: () => '/c/alpha' }))

const empty = { configured: false, globalAvailable: false, clusterId: '', accessKeyId: '', timeoutSeconds: 45 }
const stored = { ...empty, configured: true, clusterId: 'fixture-alpha', accessKeyId: 'fixture-key-a' }
const inferredID = 'c86c498bbbf8c43a991f1eaffb330d67e'
const clusterIdLabel = 'ACK/ACS cluster ID'
const inferenceHint = 'Inferred from the kubeconfig context. Verify before saving.'
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]

function mockGateway(initial: typeof stored & { mode?: 'chat' | 'agent' } = stored, denied = false) {
  let current = { ...initial }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: init?.body as string | undefined })
    if (url === '/api/clusters?managed=1') return Response.json([
      { name: 'beta', context: `kubernetes-admin-${inferredID}-suffix` },
      { name: 'alpha', context: `kubernetes-admin-${inferredID}` },
      { name: 'retiring', removing: true },
    ])
    if (url === '/api/ack-agent/test?cluster=alpha' && method === 'POST') {
      return denied ? new Response('Could not reach ACK Agent.', { status: 502 }) : Response.json({ ok: true })
    }
    if (url === '/api/ack-agent/config?cluster=beta' && method === 'GET') return Response.json(empty)
    if (url === '/api/ack-agent/config?cluster=alpha') {
      if (method === 'PUT') {
        const { clusterId, accessKeyId, mode, timeoutSeconds } = JSON.parse(String(init?.body))
        current = { configured: true, globalAvailable: initial.globalAvailable, clusterId, accessKeyId, mode, timeoutSeconds }
      } else if (method === 'DELETE') {
        current = { ...empty, globalAvailable: initial.globalAvailable }
      }
      return Response.json(current)
    }
    return new Response('unexpected', { status: 500 })
  }))
}

beforeEach(() => {
  document.documentElement.lang = 'zh-CN'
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
  document.documentElement.removeAttribute('lang')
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

function modeButton(mode: 'chat' | 'agent') {
  return button(mode === 'chat' ? 'Chat' : 'Agent')
}

function expectSelectedMode(selected: 'chat' | 'agent') {
  for (const mode of ['chat', 'agent'] as const) {
    const option = modeButton(mode)
    expect(option.getAttribute('aria-pressed')).toBe(String(mode === selected))
    expect(option.classList.contains('btn-brand')).toBe(mode === selected)
  }
}

const chooseMode = async (mode: 'chat' | 'agent') => { await act(async () => modeButton(mode).click()) }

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
    expect(field(clusterIdLabel).value).toBe('fixture-alpha')
    expect(container.textContent).not.toContain(inferenceHint)
    expect(field<HTMLInputElement>('AccessKey Secret').type).toBe('password')
    expect(field('AccessKey Secret').value).toBe('')
    await type('AccessKey Secret', 'fixture-new-secret')
    await select('Managed cluster', 'beta')
    expect(field(clusterIdLabel).value).toBe('')
    expect(container.textContent).not.toContain(inferenceHint)
    expect(field('AccessKey Secret').value).toBe('')
    expect(button('Test connection').disabled).toBe(true)
    await select('Managed cluster', 'alpha')
    expect(field(clusterIdLabel).value).toBe('fixture-alpha')
    expect(field('AccessKey Secret').value).toBe('')
  })

  it('试连使用模式草稿但不保存，保存的模式仅在对应集群生效', async () => {
    mockGateway()
    await render()
    const modes = modeButton('chat').closest('fieldset')!
    expect(modes.querySelector('legend')?.textContent).toBe('Conversation mode')
    expect(modes.parentElement).toBe(field('Timeout (seconds)').closest('label')?.parentElement)
    expect(modeButton('agent').closest('fieldset')).toBe(modes)
    const hints = document.getElementById(modes.getAttribute('aria-describedby')!)
    expect(hints?.textContent).toContain('Chat mode analyzes only the conversation content.')
    expect(hints?.textContent).toContain('Agent mode needs to read or write cluster state. This carries risk and requires high-privilege credentials.')
    expectSelectedMode('chat')
    await chooseMode('agent')
    expectSelectedMode('agent')
    expect(calls.every(call => call.method === 'GET')).toBe(true)
    expect(container.textContent).toContain('It runs in Chat mode and does not verify Agent access to the cluster.')
    await click('Test connection')
    expect(calls.at(-1)).toMatchObject({ url: '/api/ack-agent/test?cluster=alpha', method: 'POST' })
    expect(JSON.parse(calls.at(-1)!.body!).mode).toBe('agent')
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
    await select('Managed cluster', 'beta')
    expectSelectedMode('chat')
    await select('Managed cluster', 'alpha')
    expectSelectedMode('chat')
    await chooseMode('agent')
    await click('Save')
    expect(calls.at(-1)).toMatchObject({ url: '/api/ack-agent/config?cluster=alpha', method: 'PUT' })
    expect(JSON.parse(calls.at(-1)!.body!).mode).toBe('agent')
    await select('Managed cluster', 'beta')
    expectSelectedMode('chat')
    await select('Managed cluster', 'alpha')
    expectSelectedMode('agent')
  })

  it('使用全局凭据时可来回切换模式，并保存最后所选值', async () => {
    mockGateway({ ...stored, globalAvailable: true, accessKeyId: '', mode: 'agent', timeoutSeconds: 120 })
    await render()
    expect(field('Authentication mode').value).toBe('global')
    expectSelectedMode('agent')
    await chooseMode('chat')
    expectSelectedMode('chat')
    await chooseMode('agent')
    expectSelectedMode('agent')
    await chooseMode('chat')
    expect(calls.every(call => call.method === 'GET')).toBe(true)
    await click('Save')
    expect(calls.at(-1)).toMatchObject({ url: '/api/ack-agent/config?cluster=alpha', method: 'PUT' })
    expect(JSON.parse(calls.at(-1)!.body!)).toMatchObject({ mode: 'chat', timeoutSeconds: 120, accessKeyId: '', accessKeySecret: '' })
    expectSelectedMode('chat')
  })

  it('从所选集群的 context 预填并标记推测，不自动保存', async () => {
    mockGateway({ ...empty, globalAvailable: true })
    await render()
    const input = field(clusterIdLabel)
    expect(input.value).toBe(inferredID)
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(inferenceHint)
    expect(container.textContent).not.toContain('ACK region')
    expect(calls.every(call => call.method === 'GET')).toBe(true)
    await click('Test connection')
    expect(JSON.parse(calls.at(-1)!.body!)).toEqual({
      clusterId: inferredID, language: 'zh', mode: 'chat', timeoutSeconds: 45, accessKeyId: '', accessKeySecret: '',
    })
    expect(container.textContent).toContain(inferenceHint)
    await click('Save')
    expect(JSON.parse(calls.at(-1)!.body!).clusterId).toBe(inferredID)
    expect(field(clusterIdLabel).value).toBe(inferredID)
    expect(container.textContent).not.toContain(inferenceHint)
  })

  it('首次可用草稿试连，只有保存才提交配置', async () => {
    mockGateway(empty)
    await render()
    await type(clusterIdLabel, '')
    expect(field(clusterIdLabel).value).toBe('')
    expect(container.textContent).not.toContain(inferenceHint)
    await type(clusterIdLabel, 'fixture-draft')
    await type('AccessKey ID', 'fixture-key-draft')
    await type('AccessKey Secret', 'fixture-secret-draft')
    expect(field<HTMLInputElement>('Timeout (seconds)').max).toBe('300')
    await type('Timeout (seconds)', '9')
    expect(button('Test connection').disabled).toBe(true)
    await type('Timeout (seconds)', '301')
    expect(button('Test connection').disabled).toBe(true)
    expect(button('Save').disabled).toBe(true)
    await type('Timeout (seconds)', '300')
    expect(() => field('Agent language')).toThrow('Field not found')
    expect(container.textContent).not.toContain('ACK Agent replies follow the current page language.')
    document.documentElement.lang = 'en'
    await click('Test connection')
    expect(calls.filter(call => call.method !== 'GET')).toEqual([{
      url: '/api/ack-agent/test?cluster=alpha', method: 'POST', body: expect.any(String),
    }])
    expect(JSON.parse(calls.at(-1)!.body!)).toMatchObject({ clusterId: 'fixture-draft', accessKeySecret: 'fixture-secret-draft', language: 'en', timeoutSeconds: 300 })
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Nothing was saved.')
    expect(container.textContent).toContain('Not configured')
    await click('Save')
    expect(calls.at(-1)).toMatchObject({ url: '/api/ack-agent/config?cluster=alpha', method: 'PUT' })
    expect(JSON.parse(calls.at(-1)!.body!)).not.toHaveProperty('language')
    expect(JSON.parse(calls.at(-1)!.body!).timeoutSeconds).toBe(300)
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
      clusterId: 'fixture-alpha', language: 'zh', mode: 'chat', timeoutSeconds: 45,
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
    await type(clusterIdLabel, 'fixture-draft')
    await click('Test connection')
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not reach ACK Agent.')
    expect(field(clusterIdLabel).value).toBe('fixture-draft')
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
    await click('Remove connection')
    await click('Cancel')
    expect(calls.some(call => call.method === 'DELETE')).toBe(false)
    await click('Remove connection')
    await click('Remove')
    expect(calls.at(-1)).toMatchObject({ url: '/api/ack-agent/config?cluster=alpha', method: 'DELETE' })
    expect(field(clusterIdLabel).value).toBe(inferredID)
    expect(container.textContent).toContain(inferenceHint)
    expect(container.textContent).toContain('Not configured')
  })
})
