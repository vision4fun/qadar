// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayMcpTokens } from './GatewayMcpTokens'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]
let clipboardWrites: string[]

// The dialog is the single token management surface; it passes the live MCP
// endpoint so the one-time panel can render a ready-to-paste client config.
function stubFetch(admin = false) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body as string | undefined })
      if (url === '/api/admins/me' && method === 'GET') return Response.json({ username: 'alice@example.com', admin })
      if (url === '/api/me/tokens' && method === 'GET') {
        return Response.json({ tokens: [
          { id: 'tok1', name: 'mcp-laptop', username: 'alice@example.com', createdAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-31T00:00:00Z' },
        ] })
      }
      if (url === '/api/me/tokens' && method === 'POST') {
        return Response.json({
          token: { id: 'tok2', name: 'ci', username: 'alice@example.com', createdAt: '2026-12-17T00:00:00Z', expiresAt: '2027-01-16T00:00:00Z' },
          plaintext: 'radar_pat_secret123',
        }, { status: 201 })
      }
      if (url === '/api/me/tokens/tok1' && method === 'DELETE') return Response.json({ removed: 'tok1' })
      if (url === '/api/tokens' && method === 'GET') {
        return Response.json({ tokens: [
          { id: 'tok1', name: 'mcp-laptop', username: 'alice@example.com', createdAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-31T00:00:00Z' },
          { id: 'tok9', name: 'bob-ci', username: 'bob@example.com', createdAt: '2026-12-02T00:00:00Z', expiresAt: '2027-03-02T00:00:00Z' },
        ] })
      }
      if (url === '/api/tokens/tok9' && method === 'DELETE') return Response.json({ removed: 'tok9' })
      return new Response('unexpected', { status: 500 })
    }),
  )
}

beforeEach(() => {
  calls = []
  clipboardWrites = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async (text: string) => { clipboardWrites.push(text) }) },
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  client.clear()
  vi.unstubAllGlobals()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const MCP_URL = 'http://localhost:9290/c/alpha/mcp'

async function render(open = true) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <GatewayMcpTokens open={open} mcpUrl={MCP_URL} />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

function button(label: string): HTMLButtonElement {
  const el = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label))
  if (!el) throw new Error(`button not found: ${label}`)
  return el as HTMLButtonElement
}

async function click(label: string) {
  await act(async () => button(label).click())
}

async function clickAria(label: string) {
  const el = container.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement | null
  if (!el) throw new Error(`aria button not found: ${label}`)
  await act(async () => el.click())
}

function setInput(ariaLabel: string, value: string) {
  const el = container.querySelector(`[aria-label="${ariaLabel}"]`) as HTMLInputElement | null
  if (!el) throw new Error(`input not found: ${ariaLabel}`)
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('GatewayMcpTokens', () => {
  it('lists own tokens when the dialog is open', async () => {
    stubFetch()
    await render()
    expect(container.textContent).toContain('mcp-laptop')
    expect(container.textContent).toContain('Expires')
    expect(container.textContent).toContain('Never used')
    expect(calls.some(c => c.url === '/api/me/tokens' && c.method === 'GET')).toBe(true)
  })

  it('hides the admin overview for non-admins', async () => {
    stubFetch(false)
    await render()
    expect(container.textContent).not.toContain("All users' tokens")
    expect(calls.some(c => c.url === '/api/tokens')).toBe(false)
  })

  it('does not fetch while the dialog is closed', async () => {
    stubFetch()
    await render(false)
    expect(calls.some(c => c.url === '/api/me/tokens')).toBe(false)
    expect(calls.some(c => c.url === '/api/admins/me')).toBe(false)
  })

  it('mints a token and offers a ready-to-paste client config with the header', async () => {
    stubFetch()
    await render()
    setInput('New token name', 'ci')
    await click('Create token')
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })

    const post = calls.find(c => c.url === '/api/me/tokens' && c.method === 'POST')
    expect(post?.body).toBe(JSON.stringify({ name: 'ci', expiresInDays: 30 }))
    expect(container.textContent).toContain('radar_pat_secret123')
    expect(container.textContent).toContain('shown only once')
    // The config embeds the live endpoint and the Authorization header.
    expect(container.textContent).toContain(MCP_URL)
    expect(container.textContent).toContain('Bearer radar_pat_secret123')

    await clickAria('Copy token')
    await clickAria('Copy authorization header')
    await clickAria('Copy client config')
    expect(clipboardWrites[0]).toBe('radar_pat_secret123')
    expect(clipboardWrites[1]).toBe('Authorization: Bearer radar_pat_secret123')
    const config = JSON.parse(clipboardWrites[2])
    expect(config.mcpServers.radar.url).toBe(MCP_URL)
    expect(config.mcpServers.radar.headers.Authorization).toBe('Bearer radar_pat_secret123')

    await click('Done — I saved the token')
    expect(container.textContent).not.toContain('radar_pat_secret123')
  })

  it('requires a name before creating', async () => {
    stubFetch()
    await render()
    await click('Create token')
    expect(container.textContent).toContain('Enter a token name')
    expect(calls.some(c => c.method === 'POST')).toBe(false)
  })

  it('revokes a token behind a confirm step', async () => {
    stubFetch()
    await render()
    await clickAria('Revoke token mcp-laptop')
    expect(container.textContent).toContain('Revoke this token?')
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
    await click('Revoke')
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    expect(calls.some(c => c.url === '/api/me/tokens/tok1' && c.method === 'DELETE')).toBe(true)
  })

  it('shows the all-users overview to super admins and revokes any token', async () => {
    stubFetch(true)
    await render()
    expect(container.textContent).toContain("All users' tokens")
    expect(container.textContent).toContain('bob-ci')
    expect(container.textContent).toContain('bob@example.com')
    expect(calls.some(c => c.url === '/api/tokens' && c.method === 'GET')).toBe(true)

    await clickAria('Revoke token bob-ci')
    expect(container.textContent).toContain('Revoke this token?')
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
    await click('Revoke')
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    expect(calls.some(c => c.url === '/api/tokens/tok9' && c.method === 'DELETE')).toBe(true)
  })
})