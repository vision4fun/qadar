// @vitest-environment jsdom
import { useState } from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SecretEnvEditor, EnvVarsEditor } from './SecretEnvEditor'
import { defaultContainer, type ContainerForm, type EnvRow } from './deploymentForm'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let gatewayCapable = true
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useCapabilitiesContext: () => ({ multiClusterGateway: gatewayCapable }),
}))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: string[]
let patches: Partial<ContainerForm>[]
let envPatches: EnvRow[][]
let fetchStatus = 200

// keys-only 投影（readonly 视角）：只有名称与键，没有值。
const secretsResponse = {
  cluster: 'alpha',
  namespace: 'shop',
  canManage: false,
  secrets: [
    { name: 'api-keys', keys: ['token'] },
    { name: 'db-creds', keys: ['password', 'username'] },
  ],
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url)
      if (url.startsWith('/api/credentials?')) {
        if (fetchStatus !== 200) return new Response('no grant on namespace alpha/shop', { status: fetchStatus })
        return Response.json(secretsResponse)
      }
      return new Response('unexpected', { status: 500 })
    }),
  )
}

function Harness({ initial }: { initial?: Partial<ContainerForm> }) {
  const [form, setForm] = useState<ContainerForm>({ ...defaultContainer(0), ...initial })
  return (
    <SecretEnvEditor
      idPrefix="gw-create-deployment"
      namespace="shop"
      container={form}
      onChange={(patch) => { patches.push(patch); setForm({ ...form, ...patch }) }}
    />
  )
}

function EnvHarness({ initial }: { initial?: EnvRow[] }) {
  const [rows, setRows] = useState<EnvRow[]>(initial ?? [])
  return (
    <EnvVarsEditor
      idPrefix="gw-create-deployment"
      namespace="shop"
      rows={rows}
      onChange={(next) => { envPatches.push(next); setRows(next) }}
    />
  )
}

beforeEach(() => {
  gatewayCapable = true
  fetchStatus = 200
  calls = []
  patches = []
  envPatches = []
  window.history.replaceState(null, '', '/c/alpha/')
  stubFetch()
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

async function render(initial?: Partial<ContainerForm>) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <Harness initial={initial} />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

async function renderEnv(initial?: EnvRow[]) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <EnvHarness initial={initial} />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

const click = (el: Element) => act(async () => { (el as HTMLButtonElement).click() })
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('SecretEnvEditor', () => {
  it('renders nothing and never fetches outside the gateway', async () => {
    gatewayCapable = false
    await render()
    expect(container.textContent).toBe('')
    expect(calls).toEqual([])
  })

  it('suggests credentials by name and shows their keys, never values', async () => {
    await render({ secretEnvFrom: [{ secret: 'db-creds', prefix: '' }] })
    expect(calls).toEqual(['/api/credentials?cluster=alpha&namespace=shop'])
    // 可引用候选仅在新增/聚焦行时显示：静态行不展示 datalist 与 Keys 提示。
    expect(container.querySelector('datalist#gw-create-deployment-credential-names')).toBeNull()
    expect(container.textContent).not.toContain('Keys: password, username')
    const secretInput = container.querySelector<HTMLInputElement>('input[placeholder="db-creds"]')!
    await act(async () => { secretInput.focus() })
    const names = [...container.querySelectorAll('datalist#gw-create-deployment-credential-names option')].map((o) => o.getAttribute('value'))
    expect(names).toEqual(['api-keys', 'db-creds'])
    // 选中 Secret 后键名以提示呈现（HelpTip 经 portal 挂 body）—— view 用户可见 key，响应本身不含值。
    expect(document.body.textContent).toContain('Keys: password, username')
    expect(document.body.textContent).not.toContain('s3cret')
    // 失焦后候选重新收起。
    await act(async () => { secretInput.blur() })
    expect(container.querySelector('datalist#gw-create-deployment-credential-names')).toBeNull()
  })

  it('adds and edits envFrom rows through onChange patches', async () => {
    await render()
    const add = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Add Secret import'))!
    await click(add)
    expect(patches.at(-1)).toEqual({ secretEnvFrom: [{ secret: '', prefix: '' }] })
    const secretInput = container.querySelector<HTMLInputElement>('input[placeholder="db-creds"]')!
    await type(secretInput, 'api-keys')
    expect(patches.at(-1)).toEqual({ secretEnvFrom: [{ secret: 'api-keys', prefix: '' }] })
    expect(document.body.textContent).toContain('Keys: token')
    const prefixInput = container.querySelector<HTMLInputElement>('input[placeholder="DB_"]')!
    await type(prefixInput, 'API_')
    expect(patches.at(-1)).toEqual({ secretEnvFrom: [{ secret: 'api-keys', prefix: 'API_' }] })
  })

  it('stays usable with manual input when the credential list is denied', async () => {
    fetchStatus = 403
    await render()
    // 列表状态文案仅在新增/聚焦行时呈现。
    expect(container.textContent).not.toContain('credential list is unavailable')
    const add = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Add Secret import'))!
    await click(add)
    expect(container.textContent).toContain('credential list is unavailable')
    expect(patches.at(-1)).toEqual({ secretEnvFrom: [{ secret: '', prefix: '' }] })
  })

  it('points to the Applications page Credentials entry when the namespace has none', async () => {
    secretsResponse.secrets = []
    try {
      await render()
      expect(container.textContent).not.toContain('No credentials are visible in this namespace yet')
      const add = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Add Secret import'))!
      await click(add)
      expect(container.textContent).toContain('No credentials are visible in this namespace yet')
      expect(container.textContent).toContain('Managers can create them from Credentials on the Applications page')
    } finally {
      secretsResponse.secrets = [
        { name: 'api-keys', keys: ['token'] },
        { name: 'db-creds', keys: ['password', 'username'] },
      ]
    }
  })
})

describe('EnvVarsEditor', () => {
  it('renders plain rows without source switch or fetch outside the gateway', async () => {
    gatewayCapable = false
    await renderEnv([{ name: 'MODE', value: 'prod' }])
    expect(calls).toEqual([])
    expect(container.querySelector('select')).toBeNull()
    expect((container.querySelector('input[aria-label="environment variable value 1"]') as HTMLInputElement).value).toBe('prod')
  })

  it('adds rows; a known Secret/key pick becomes a reference, free text stays plain', async () => {
    await renderEnv()
    const add = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Add'))!
    await click(add)
    expect(envPatches.at(-1)).toEqual([{ name: '', value: '' }])
    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="environment variable name 1"]')!
    await type(nameInput, 'DB_PASSWORD')
    // 值只有一个输入框：聚焦后候选列出全部 Secret名/键 组合。
    const valueInput = container.querySelector<HTMLInputElement>('input[aria-label="environment variable value 1"]')!
    await act(async () => { valueInput.focus() })
    const options = [...container.querySelectorAll('datalist#gw-create-deployment-env-secret-values option')].map((o) => o.getAttribute('value'))
    expect(options).toEqual(['api-keys/token', 'db-creds/password', 'db-creds/username'])
    // 选中（输入）已知组合 → 整行转引用，带显式徽标；值永不出现在响应里。
    await type(valueInput, 'db-creds/password')
    expect(envPatches.at(-1)).toEqual([{ name: 'DB_PASSWORD', secret: 'db-creds', key: 'password' }])
    expect(container.textContent).toContain('Secret reference')
    expect(document.body.textContent).not.toContain('s3cret')
    // 自由文本（含斜杠的 URL）不命中已知组合，一律普通值，徽标消失。
    await type(valueInput, 'https://example.com/a')
    expect(envPatches.at(-1)).toEqual([{ name: 'DB_PASSWORD', value: 'https://example.com/a' }])
    expect(container.textContent).not.toContain('Secret reference')
  })

  it('removes reference rows through onChange', async () => {
    await renderEnv([{ name: 'DB_PASSWORD', secret: 'db-creds', key: 'password' }])
    const remove = container.querySelector('button[aria-label="Remove environment variable 1"]')!
    await click(remove)
    expect(envPatches.at(-1)).toEqual([])
  })
})