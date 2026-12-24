// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayCredentialsPanel, credentialRowsIssue, rowsToData } from './GatewayCredentials'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

vi.mock('@radar-web/api/config', () => ({ getBasename: () => '/c/alpha' }))
vi.mock('@radar-web/api/client', () => ({
  useNamespaces: () => ({ data: [{ name: 'shop', status: 'Active' }, { name: 'logs', status: 'Active' }], isLoading: false }),
}))
vi.mock('@skyhook-io/k8s-ui', () => ({
  ActionConfirmDialog: (props: any) => (
    <div data-testid="credential-dialog">
      <h2>{props.title}</h2>
      <span>{props.subject?.kind}/{props.subject?.namespace}/{props.subject?.name}</span>
      {props.effect && <p>{props.effect}</p>}
      {props.children}
      {props.incompleteReason && <p>{props.incompleteReason}</p>}
      <button onClick={props.onClose}>Close dialog</button>
      <button disabled={!props.onConfirm} onClick={() => props.onConfirm?.()}>{props.confirmLabel}</button>
    </div>
  ),
}))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]
let listResponse: unknown

const readonlyResponse = {
  cluster: 'alpha',
  namespace: 'shop',
  canManage: false,
  canSeeValues: false,
  secrets: [{ name: 'db-creds', keys: ['password', 'username'] }],
}
const adminResponse = {
  cluster: 'alpha',
  namespace: 'shop',
  canManage: true,
  canSeeValues: true,
  secrets: [{
    name: 'db-creds',
    keys: ['password', 'username'],
    data: { password: 's3cret', username: 'admin' },
    creationTimestamp: '2026-12-01T00:00:00Z',
  }],
}
// ops：可增删改，但后端投影不下发值。
const opsResponse = {
  cluster: 'alpha',
  namespace: 'shop',
  canManage: true,
  canSeeValues: false,
  secrets: [{ name: 'db-creds', keys: ['password', 'username'], creationTimestamp: '2026-12-01T00:00:00Z' }],
}

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body as string | undefined })
      if (url.startsWith('/api/credentials?') && method === 'GET') return Response.json(listResponse)
      if (url === '/api/credentials' && method === 'POST') return new Response(JSON.stringify({ name: 'db-creds' }), { status: 201 })
      if (url.startsWith('/api/credentials/db-creds?') && method === 'PUT') return Response.json({ name: 'db-creds' })
      if (url.startsWith('/api/credentials/db-creds?') && method === 'DELETE') return Response.json({ deleted: 'db-creds' })
      return new Response('unexpected', { status: 500 })
    }),
  )
}

beforeEach(() => {
  listResponse = adminResponse
  calls = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  stubFetch()
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  client.clear()
  vi.unstubAllGlobals()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

async function render(active = true, initialNamespace = '') {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <GatewayCredentialsPanel active={active} initialNamespace={initialNamespace} />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

const click = (el: Element) => act(async () => { (el as HTMLButtonElement).click() })
const buttonByText = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const inputByLabel = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!

describe('credentialRowsIssue / rowsToData', () => {
  it('trims keys but never values, and validates create-only name', () => {
    expect(rowsToData([{ key: ' password ', value: ' s3cret ' }, { key: '', value: 'ignored' }])).toEqual({ password: ' s3cret ' })
    expect(credentialRowsIssue('', [{ key: 'k', value: 'v' }], true)).toContain('name')
    expect(credentialRowsIssue('', [{ key: 'k', value: 'v' }], false)).toBeUndefined()
    expect(credentialRowsIssue('c', [{ key: '', value: 'v' }], true)).toContain('at least one')
    expect(credentialRowsIssue('c', [{ key: 'bad key', value: 'v' }], true)).toContain('Invalid key')
    expect(credentialRowsIssue('c', [{ key: 'k', value: '1' }, { key: 'k', value: '2' }], true)).toContain('unique')
    expect(credentialRowsIssue('c', [{ key: 'api-key.v2', value: 'x' }], true)).toBeUndefined()
  })
})

describe('GatewayCredentialsPanel', () => {
  it('never fetches while inactive', async () => {
    await render(false)
    expect(calls).toEqual([])
  })

  it('preselects the view namespace but still lets the dropdown override it', async () => {
    await render(true, 'logs')
    expect(calls[0].url).toBe('/api/credentials?cluster=alpha&namespace=logs')
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Credential namespace"]')!
    expect(select.value).toBe('logs')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
      setter.call(select, 'shop')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    expect(calls.at(-1)!.url).toBe('/api/credentials?cluster=alpha&namespace=shop')
  })

  it('falls back to the first visible namespace when the filtered one is not visible', async () => {
    await render(true, 'ghost')
    expect(calls[0].url).toBe('/api/credentials?cluster=alpha&namespace=shop')
  })

  it('shows keys but no values or management buttons for readonly viewers', async () => {
    listResponse = readonlyResponse
    await render()
    expect(calls[0].url).toBe('/api/credentials?cluster=alpha&namespace=shop')
    expect(container.textContent).toContain('db-creds')
    expect(container.textContent).toContain('password')
    expect(container.textContent).toContain('Values are visible to super admins only')
    expect(container.textContent).not.toContain('s3cret')
    expect(buttonByText('Create credential')).toBeUndefined()
    expect(buttonByText('Edit')).toBeUndefined()
    expect(buttonByText('Delete')).toBeUndefined()
    expect(buttonByText('Show values')).toBeUndefined()
  })

  it('lets super admins reveal values and create credentials with byte-exact values', async () => {
    await render()
    expect(container.textContent).not.toContain('s3cret')
    await click(buttonByText('Show values')!)
    expect(container.textContent).toContain('password=s3cret')
    await click(buttonByText('Create credential')!)
    await type(inputByLabel('Credential name'), 'api-keys')
    await type(inputByLabel('Key 1'), 'token')
    await type(inputByLabel('Value 1'), ' ak-123 ')
    const create = [...container.querySelectorAll('[data-testid="credential-dialog"] button')].find((b) => b.textContent === 'Create')!
    await click(create)
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.url).toBe('/api/credentials')
    expect(JSON.parse(post.body!)).toEqual({ cluster: 'alpha', namespace: 'shop', name: 'api-keys', data: { token: ' ak-123 ' } })
  })

  it('ops manages but never sees values; editing keeps hidden values via blanks', async () => {
    listResponse = opsResponse
    await render()
    expect(container.textContent).toContain('db-creds')
    expect(container.textContent).not.toContain('s3cret')
    expect(buttonByText('Show values')).toBeUndefined()
    expect(buttonByText('Create credential')).toBeDefined()
    expect(buttonByText('Edit')).toBeDefined()
    expect(buttonByText('Delete')).toBeDefined()
    // 编辑：既有键预填空白 + 留空保留提示，提交携带空白由后端合并保留原值。
    await click(buttonByText('Edit')!)
    expect(container.textContent).toContain('Values are hidden from your role')
    expect(inputByLabel('Key 1').value).toBe('password')
    expect(inputByLabel('Value 1').value).toBe('')
    expect(inputByLabel('Value 1').placeholder).toBe('Blank keeps current value')
    const save = [...container.querySelectorAll('[data-testid="credential-dialog"] button')].find((b) => b.textContent === 'Save')!
    await click(save)
    const put = calls.find((c) => c.method === 'PUT')!
    expect(JSON.parse(put.body!)).toEqual({ data: { password: '', username: '' } })
  })

  it('edits with prefilled rows and replaces the whole map on save', async () => {
    await render()
    await click(buttonByText('Edit')!)
    expect(inputByLabel('Key 1').value).toBe('password')
    expect(inputByLabel('Value 1').value).toBe('s3cret')
    // 删掉第一行（password），保存即全量替换。
    await click(container.querySelector('button[aria-label="Remove entry 1"]')!)
    const save = [...container.querySelectorAll('[data-testid="credential-dialog"] button')].find((b) => b.textContent === 'Save')!
    await click(save)
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.url).toBe('/api/credentials/db-creds?cluster=alpha&namespace=shop')
    expect(JSON.parse(put.body!)).toEqual({ data: { username: 'admin' } })
  })

  it('deletes only after the two-step confirm', async () => {
    await render()
    await click(buttonByText('Delete')!)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    await click(buttonByText('Confirm delete')!)
    const del = calls.find((c) => c.method === 'DELETE')!
    expect(del.url).toBe('/api/credentials/db-creds?cluster=alpha&namespace=shop')
  })
})