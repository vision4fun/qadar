// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GatewayAccessSettings } from './GatewayAccessSettings'
import { GatewayClustersSettings } from './GatewayClustersSettings'
import { GatewayOpsPendingBanner } from './GatewayClusterSwitcher'
import { setBasename } from '@radar-web/api/config'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: string; method: string; body?: string }[]

// Routes by URL: the authorization API lives at the origin root, not under
// any cluster base path — projects are cluster-scoped, fetched verbatim from
// '/api/clusters/<cluster>/projects'.
function stubFetch(admin = true) {
  let deletedBob = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body as string | undefined })
      if (url === '/api/admins/me' && method === 'GET') return Response.json({ username: 'alice@example.com', admin })
      if (url === '/api/clusters' && method === 'GET') {
        return Response.json([
          { name: 'alpha', url: '/c/alpha/', ready: true },
          { name: 'beta', url: '/c/beta/', ready: true },
        ])
      }
      if (url === '/api/clusters/alpha/projects' && method === 'GET') return Response.json({ projects: [{ cluster: 'alpha', name: 'team-a', description: 'Team A' }] })
      if (url === '/api/clusters/beta/projects' && method === 'GET') return Response.json({ projects: [] })
      if (url === '/api/clusters/alpha/projects' && method === 'POST') return new Response('{"cluster":"alpha","name":"team-b"}', { status: 201 })
      if (url === '/api/clusters/alpha/projects/team-a' && method === 'DELETE') return Response.json({ removed: 'team-a' })
      if (url === '/api/clusters/alpha/projects/team-a/members' && method === 'GET') {
        return Response.json({ members: [{ cluster: 'alpha', project: 'team-a', username: 'bob@example.com', role: 'readonly', source: 'sso' }] })
      }
      if (url === '/api/clusters/alpha/projects/team-a/members' && method === 'POST') {
        return Response.json({ cluster: 'alpha', project: 'team-a', username: 'carol@example.com', role: 'ops', source: 'manual' })
      }
      if (url === '/api/clusters/alpha/projects/team-a/members/bob%40example.com' && method === 'PUT') {
        return Response.json({ cluster: 'alpha', project: 'team-a', username: 'bob@example.com', role: 'ops', source: 'manual' })
      }
      if (url === '/api/clusters/alpha/projects/team-a/members/bob%40example.com' && method === 'DELETE') return Response.json({ removed: 'bob@example.com' })
      if (url === '/api/clusters/alpha/projects/team-a/namespaces' && method === 'GET') {
        return Response.json({ namespaces: ['shop'] })
      }
      if (url === '/api/clusters/alpha/projects/team-a/namespaces' && method === 'POST') {
        return Response.json({ namespace: 'web' })
      }
      if (url === '/api/clusters/alpha/projects/team-a/namespaces/shop' && method === 'DELETE') return Response.json({ removed: 'shop' })
      if (url === '/api/clusters/alpha/namespaces' && method === 'GET') return Response.json({ namespaces: ['logs', 'shop', 'web'] })
      if (url === '/api/clusters/beta/namespaces' && method === 'GET') return Response.json({ namespaces: ['beta-ns'] })
      if (url === '/api/users/bob%40example.com' && method === 'DELETE') {
        deletedBob = true
        return Response.json({ removed: 'bob@example.com' })
      }
      if (url === '/api/users' && method === 'GET') {
        return Response.json({ users: [
          { username: 'alice@example.com', admin: true, grants: [] },
          { username: 'bob@example.com', admin: false, grants: [{ cluster: 'alpha', namespace: 'shop', role: 'readonly' }] },
          { username: 'carol@example.com', admin: false, grants: [
            { cluster: 'alpha', namespace: 'logs', role: 'ops', gated: true },
            { cluster: 'beta', namespace: 'web', role: 'readonly' },
          ] },
        ].filter(user => !deletedBob || user.username !== 'bob@example.com') })
      }
      if (url === '/api/users/carol%40example.com/namespaces' && method === 'GET') {
        return Response.json({ namespaces: [{ cluster: 'alpha', namespace: 'logs', role: 'readonly' }] })
      }
      if (url === '/api/users/carol%40example.com/namespaces' && method === 'POST') {
        return Response.json({ cluster: 'alpha', namespace: 'web', role: 'ops' })
      }
      if (url === '/api/users/carol%40example.com/namespaces/alpha/logs' && method === 'DELETE') return Response.json({ removed: 'alpha/logs' })
      if (url === '/api/admins' && method === 'POST') return new Response('{"username":"carol@example.com"}', { status: 201 })
      if (url === '/api/admins/bob%40example.com' && method === 'DELETE') return Response.json({ removed: 'bob@example.com' })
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

// Let pending query fetches settle. Poll for the loading indicator to clear
// instead of a fixed sleep: under parallel worker load a 10ms delay can be
// outrun by fetch resolution and flake the assertion that follows.
async function settle() {
  for (let i = 0; i < 50; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    if (!container.textContent?.includes('Loading…')) return
  }
}

async function render(active = true) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <GatewayAccessSettings active={active} />
      </QueryClientProvider>,
    )
  })
  // Let the /me + projects queries' fetch promises settle before asserting.
  await settle()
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

function inputByAria(label: string): HTMLInputElement {
  const el = container.querySelector(`input[aria-label="${label}"]`)
  if (!el) throw new Error(`input not found: ${label}`)
  return el as HTMLInputElement
}

async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function selectByAria(label: string, value: string) {
  const el = container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null
  if (!el) throw new Error(`select not found: ${label}`)
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    setter?.call(el, value)
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function openProject() {
  await clickAria('Open project team-a')
  // Members + namespaces queries resolve after the panel mounts.
  await settle()
}

describe('GatewayOpsPendingBanner', () => {
  const username = 'carol@example.com'
  const queryKey = ['gateway-ops-pending', 'alpha', username]

  afterEach(() => setBasename(''))

  async function renderBanner() {
    setBasename('/c/alpha')
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <GatewayOpsPendingBanner username={username} />
        </QueryClientProvider>,
      )
    })
    await vi.waitFor(() => expect(client.getQueryState(queryKey)?.fetchStatus).toBe('idle'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }

  it('shows only the current cluster’s gated ops grants, and clears when they are no longer gated', async () => {
    const fetchGrants = vi.fn(async () => Response.json({ username, admin: false, grants: [
      { cluster: 'alpha', namespace: 'pending-shop', role: 'ops', gated: true },
      { cluster: 'alpha', namespace: 'active-ops', role: 'ops' },
      { cluster: 'alpha', namespace: 'view-only', role: 'readonly' },
      { cluster: 'beta', namespace: 'other-cluster', role: 'ops', gated: true },
    ] }))
    vi.stubGlobal('fetch', fetchGrants)
    await renderBanner()
    expect(fetchGrants).toHaveBeenCalledWith('/api/me/grants?cluster=alpha', expect.objectContaining({ credentials: 'same-origin' }))
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Ops pending')
    expect(container.textContent).toContain('Ask a cluster administrator')
    expect([...container.querySelectorAll('code[data-no-translate]')].map(el => el.textContent)).toEqual(['pending-shop'])

    fetchGrants.mockResolvedValueOnce(Response.json({ username, admin: false, grants: [
      { cluster: 'alpha', namespace: 'pending-shop', role: 'ops' },
    ] }))
    await act(async () => { await client.refetchQueries({ queryKey }) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(container.querySelector('[role="status"]')).toBeNull()
  })

  it.each([
    [username, true],
    ['different@example.com', false],
  ])('hides grant status for response username %s and admin=%s', async (respondingUser, admin) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ username: respondingUser, admin, grants: [
      { cluster: 'alpha', namespace: 'pending-shop', role: 'ops', gated: true },
    ] })))
    await renderBanner()
    expect(container.querySelector('[role="status"]')).toBeNull()
  })
})

describe('GatewayAccessSettings', () => {
  it('confirms local user deletion, keeps SSO separate, and removes the user row', async () => {
    stubFetch()
    await render()
    expect(container.querySelector('[aria-label="Delete user alice@example.com"]')).toBeNull()
    await clickAria('Delete user bob@example.com')
    expect(container.textContent).toContain('Radar will register them again')
    expect(calls.some(call => call.method === 'DELETE')).toBe(false)
    await click('Cancel')
    expect(calls.some(call => call.method === 'DELETE')).toBe(false)
    await clickAria('Delete user bob@example.com')
    await click('Delete user')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(calls.filter(call => call.method === 'DELETE')).toEqual([
      { method: 'DELETE', url: '/api/users/bob%40example.com', body: undefined },
    ])
    expect(container.querySelector('[aria-label="Select user bob@example.com"]')).toBeNull()
    expect(container.querySelector('[aria-label="Select user carol@example.com"]')).not.toBeNull()
  })

  it('lists projects from the selected cluster API', async () => {
    stubFetch()
    await render()
    expect(calls.some((c) => c.url === '/api/clusters/alpha/projects' && c.method === 'GET')).toBe(true)
    expect(container.textContent).toContain('team-a')
    expect(container.textContent).toContain('Team A')
  })

  it('switching the cluster reloads that cluster\'s projects', async () => {
    stubFetch()
    await render()
    await selectByAria('Access cluster', 'beta')
    await settle()
    expect(calls.some((c) => c.url === '/api/clusters/beta/projects' && c.method === 'GET')).toBe(true)
    expect(container.textContent).toContain('No projects yet')
    expect(container.textContent).not.toContain('team-a')
  })

  it('hides management from non-admins without touching the projects API', async () => {
    stubFetch(false)
    await render()
    expect(container.textContent).toContain('restricted to gateway super admins')
    expect(calls.some((c) => c.url.includes('/projects'))).toBe(false)
  })

  it('creates a project with name and description', async () => {
    stubFetch()
    await render()
    await type(inputByAria('New project name'), 'team-b')
    await type(inputByAria('New project description'), 'Team B')
    await click('Create project')
    const post = calls.find((c) => c.url === '/api/clusters/alpha/projects' && c.method === 'POST')
    // Auto-link is ON by default — a scope-less project grants nothing.
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ name: 'team-b', description: 'Team B', autoNamespace: true })
  })

  it('opting out of auto-link sends no autoNamespace', async () => {
    stubFetch()
    await render()
    await clickAria('Auto-link same-name namespace')
    await type(inputByAria('New project name'), 'team-b')
    await click('Create project')
    const post = calls.find((c) => c.url === '/api/clusters/alpha/projects' && c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ name: 'team-b', description: '' })
  })

  it('sends the auto-namespace switch without any role', async () => {
    stubFetch()
    await render()
    // Associations are pure scope — roles live on users only, so the create
    // form never offers a role select for the auto-linked namespace.
    expect(container.querySelector('select[aria-label="Auto-namespace role"]')).toBeNull()
    await type(inputByAria('New project name'), 'team-b')
    await click('Create project')
    const post = calls.find((c) => c.url === '/api/clusters/alpha/projects' && c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ name: 'team-b', description: '', autoNamespace: true })
  })

  it('rejects a trailing-dash name when auto-namespace is on', async () => {
    stubFetch()
    await render()
    await type(inputByAria('New project name'), 'team-')
    await click('Create project')
    expect(container.textContent).toContain('valid namespace name')
    expect(calls.some((c) => c.url === '/api/clusters/alpha/projects' && c.method === 'POST')).toBe(false)
  })

  it('surfaces an auto-namespace failure after creation', async () => {
    stubFetch()
    const base = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/clusters/alpha/projects' && (init?.method ?? 'GET') === 'POST') {
        calls.push({ url, method: 'POST', body: init?.body as string | undefined })
        return Response.json({
          cluster: 'alpha',
          name: 'team-b',
          namespaceResult: 'error: cluster unreachable',
        }, { status: 201 })
      }
      return base(url, init)
    }))
    await render()
    await type(inputByAria('New project name'), 'team-b')
    await click('Create project')
    expect(container.textContent).toContain('Project created, but auto-namespace failed:')
    expect(container.textContent).toContain('error: cluster unreachable')
  })

  it('rejects an invalid project name before calling the API', async () => {
    stubFetch()
    await render()
    await type(inputByAria('New project name'), 'Bad_Name')
    await click('Create project')
    expect(container.textContent).toContain('Name must be lowercase')
    expect(calls.some((c) => c.url === '/api/clusters/alpha/projects' && c.method === 'POST')).toBe(false)
  })

  it('requires two-step confirmation before deleting a project', async () => {
    stubFetch()
    await render()
    await clickAria('Remove project team-a')
    expect(container.textContent).toContain('Delete project & all its grants?')
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    await click('Remove')
    const del = calls.find((c) => c.method === 'DELETE')
    expect(del?.url).toBe('/api/clusters/alpha/projects/team-a')
  })

  it('opens a project detail with members and namespaces', async () => {
    stubFetch()
    await render()
    await openProject()
    expect(calls.some((c) => c.url === '/api/clusters/alpha/projects/team-a/members' && c.method === 'GET')).toBe(true)
    expect(calls.some((c) => c.url === '/api/clusters/alpha/projects/team-a/namespaces' && c.method === 'GET')).toBe(true)
    expect(container.textContent).toContain('bob@example.com')
    expect(container.textContent).toContain('SSO')
    expect(container.textContent).toContain('shop')
  })

  it('navigates into a project detail and back to the list', async () => {
    stubFetch()
    await render()
    const hasCreate = () => [...container.querySelectorAll('button')].some((b) => b.textContent?.includes('Create project'))
    expect(hasCreate()).toBe(true)
    await openProject()
    // The detail view replaces the list: no create form while inside a project.
    expect(hasCreate()).toBe(false)
    expect(container.textContent).toContain('Members')
    await clickAria('Back to projects')
    expect(hasCreate()).toBe(true)
    expect(container.textContent).toContain('team-a')
  })

  // Regression: SettingsDialog keeps every tabpanel mounted, so
  // GatewayClustersSettings caches GatewayCluster[] objects under
  // ['gateway-clusters'] while this page needs plain names. Sharing one key
  // rendered those objects as <option> children → React crash → white screen.
  // The Access page keeps its own ['gateway-cluster-names'] cache.
  it('opens a project without crashing when the Multi-Cluster tab is also mounted', async () => {
    stubFetch()
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <GatewayClustersSettings active={false} />
          <GatewayAccessSettings active={true} />
        </QueryClientProvider>,
      )
    })
    await settle()
    await openProject()
    const select = container.querySelector('select[aria-label="Access cluster"]') as HTMLSelectElement
    expect(select).not.toBeNull()
    expect([...select.options].map((o) => o.value)).toEqual(['alpha', 'beta'])
    expect(container.textContent).toContain('Members')
  })

  it('adds a member with the chosen role', async () => {
    stubFetch()
    await render()
    await openProject()
    await type(inputByAria('New member username'), 'carol@example.com')
    await selectByAria('New member role', 'ops')
    await click('Add member')
    const post = calls.find((c) => c.url === '/api/clusters/alpha/projects/team-a/members' && c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ username: 'carol@example.com', role: 'ops' })
  })

  it('rejects an empty member username before calling the API', async () => {
    stubFetch()
    await render()
    await openProject()
    await click('Add member')
    expect(container.textContent).toContain('Enter the OIDC username')
    expect(calls.some((c) => c.url === '/api/clusters/alpha/projects/team-a/members' && c.method === 'POST')).toBe(false)
  })

  // The Users section shows effective grants derived from memberships and
  // namespace associations — both mutation kinds must invalidate its cache,
  // not just the detail panel's own keys (stale-list regression).
  const usersGETs = () => calls.filter((c) => c.url === '/api/users' && c.method === 'GET').length

  it('refreshes the users list after adding a project member', async () => {
    stubFetch()
    await render()
    await openProject()
    const before = usersGETs()
    await type(inputByAria('New member username'), 'carol@example.com')
    await click('Add member')
    await settle()
    expect(usersGETs()).toBeGreaterThan(before)
  })

  it('refreshes the users list after associating a namespace', async () => {
    stubFetch()
    await render()
    await openProject()
    const before = usersGETs()
    await click('Grant namespace')
    await settle()
    expect(usersGETs()).toBeGreaterThan(before)
  })

  // An ops grant the PSA gate refuses (gated) keeps read access and is flagged
  // with an "Ops pending" badge so the admin knows to enable protection.
  it('flags a gated ops grant with an Ops pending badge', async () => {
    stubFetch()
    await render()
    await settle()
    expect(container.textContent).toContain('Ops pending')
    const badge = [...container.querySelectorAll('span')].find((s) => s.textContent === 'Ops pending')
    expect(badge?.getAttribute('title')).toContain('PodSecurity baseline')
    // The identifier chip is protected from translation; the badge is not.
    const protectedChips = [...container.querySelectorAll('[data-no-translate]')].map((s) => s.textContent)
    expect(protectedChips).toContain('alpha/logs')
  })

  it('re-roles a member via PUT on the encoded username', async () => {
    stubFetch()
    await render()
    await openProject()
    await selectByAria('Role for bob@example.com', 'ops')
    const put = calls.find((c) => c.method === 'PUT')
    expect(put?.url).toBe('/api/clusters/alpha/projects/team-a/members/bob%40example.com')
    expect(JSON.parse(put?.body ?? '{}')).toEqual({ role: 'ops' })
  })

  it('removes a member via DELETE on the encoded username', async () => {
    stubFetch()
    await render()
    await openProject()
    await clickAria('Remove member bob@example.com')
    const del = calls.find((c) => c.url.startsWith('/api/clusters/alpha/projects/team-a/members/') && c.method === 'DELETE')
    expect(del?.url).toBe('/api/clusters/alpha/projects/team-a/members/bob%40example.com')
  })

  it('associates a namespace with the project as pure scope (no role)', async () => {
    stubFetch()
    await render()
    await openProject()
    // No cluster or role select for project associations — the project's own
    // cluster is implicit and roles live on users only.
    expect(container.querySelector('select[aria-label="Project namespace cluster"]')).toBeNull()
    expect(container.querySelector('select[aria-label="Project namespace role"]')).toBeNull()
    await selectByAria('Project namespace', 'web')
    await click('Grant namespace')
    const post = calls.find((c) => c.url === '/api/clusters/alpha/projects/team-a/namespaces' && c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ namespace: 'web' })
  })

  it('offers only existing, unassociated namespaces in the picker', async () => {
    stubFetch()
    await render()
    await openProject()
    // The dropdown is fed by the live cluster list; 'shop' is already
    // associated, so only the remaining real namespaces are pickable.
    const select = container.querySelector('select[aria-label="Project namespace"]') as HTMLSelectElement
    expect([...select.options].map((o) => o.value)).toEqual(['logs', 'web'])
    expect(container.querySelector('input[aria-label="Project namespace"]')).toBeNull()
  })

  it('surfaces a namespace list failure and blocks granting', async () => {
    stubFetch()
    const base = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/clusters/alpha/namespaces' && (init?.method ?? 'GET') === 'GET') {
        calls.push({ url, method: 'GET' })
        return new Response('cluster unreachable: dial tcp …', { status: 502 })
      }
      return base(url, init)
    }))
    await render()
    await openProject()
    expect(container.textContent).toContain("Can't list the cluster's namespaces")
    expect(button('Grant namespace').disabled).toBe(true)
    expect(calls.some((c) => c.url === '/api/clusters/alpha/projects/team-a/namespaces' && c.method === 'POST')).toBe(false)
  })

  it('revokes a project namespace association', async () => {
    stubFetch()
    await render()
    await openProject()
    await clickAria('Revoke project namespace shop')
    const del = calls.find((c) => c.url === '/api/clusters/alpha/projects/team-a/namespaces/shop' && c.method === 'DELETE')
    expect(del).toBeTruthy()
  })

  it('loads and manages direct user grants', async () => {
    stubFetch()
    await render()
    await type(inputByAria('Grant username'), 'carol@example.com')
    await click('Load grants')
    await settle()
    expect(calls.some((c) => c.url === '/api/users/carol%40example.com/namespaces' && c.method === 'GET')).toBe(true)
    expect(container.textContent).toContain('alpha / logs')

    await selectByAria('User namespace cluster', 'alpha')
    await selectByAria('User namespace namespace', 'web')
    await selectByAria('User namespace role', 'ops')
    const usersBefore = calls.filter((c) => c.url === '/api/users' && c.method === 'GET').length
    await click('Grant to user')
    await settle()
    const post = calls.find((c) => c.url === '/api/users/carol%40example.com/namespaces' && c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ cluster: 'alpha', namespace: 'web', role: 'ops' })
    // Direct grants also feed the Users section's effective-access badges.
    expect(calls.filter((c) => c.url === '/api/users' && c.method === 'GET').length).toBeGreaterThan(usersBefore)

    await clickAria('Revoke user namespace alpha/logs')
    const del = calls.find((c) => c.url === '/api/users/carol%40example.com/namespaces/alpha/logs' && c.method === 'DELETE')
    expect(del).toBeTruthy()
  })

  it('rejects an empty grant username before loading', async () => {
    stubFetch()
    await render()
    await click('Load grants')
    expect(container.textContent).toContain('Enter the OIDC username')
    expect(calls.some((c) => c.url.startsWith('/api/users/'))).toBe(false)
  })

  it('lists users with the admin flag and per-cluster grants', async () => {
    stubFetch()
    await render()
    expect(calls.some((c) => c.url === '/api/users' && c.method === 'GET')).toBe(true)
    expect(container.textContent).toContain('alice@example.com')
    expect(container.textContent).toContain('Admin')
    expect(container.textContent).toContain('cluster-admin in every adopted cluster')
    expect(container.textContent).toContain('(you)')
    expect(container.textContent).toContain('alpha/shop')
    expect(container.textContent).toContain('alpha/logs')
    expect(container.textContent).toContain('beta/web')
  })

  // Super-admin management lives in the user list (moved from Multi-Cluster):
  // per-row promote/revoke plus an add-by-username input for unknown users.
  it('promotes a user to super admin from their row', async () => {
    stubFetch()
    await render()
    await clickAria('Make admin bob@example.com')
    const post = calls.find((c) => c.url === '/api/admins' && c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ username: 'bob@example.com' })
  })

  it('requires confirmation before revoking an admin', async () => {
    stubFetch()
    const base = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/users' && (init?.method ?? 'GET') === 'GET') {
        calls.push({ url, method: 'GET' })
        return Response.json({ users: [
          { username: 'alice@example.com', admin: true, grants: [] },
          { username: 'bob@example.com', admin: true, grants: [] },
        ] })
      }
      return base(url, init)
    }))
    await render()
    await clickAria('Remove admin bob@example.com')
    expect(container.textContent).toContain('Revoke super admin?')
    expect(calls.some((c) => c.url.startsWith('/api/admins/') && c.method === 'DELETE')).toBe(false)
    await click('Remove')
    const del = calls.find((c) => c.url.startsWith('/api/admins/') && c.method === 'DELETE')
    expect(del?.url).toBe('/api/admins/bob%40example.com')
  })

  it('disables removal of the last super admin', async () => {
    stubFetch()
    await render()
    // alice is the only admin in the stubbed user list.
    const btn = container.querySelector('[aria-label="Remove admin alice@example.com"]') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
  })

  it('adds a super admin by username before their first login', async () => {
    stubFetch()
    await render()
    await type(inputByAria('New super admin username'), 'dave@example.com')
    await click('Add admin')
    const post = calls.find((c) => c.url === '/api/admins' && c.method === 'POST')
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ username: 'dave@example.com' })
  })

  it('rejects an empty admin username before calling the API', async () => {
    stubFetch()
    await render()
    await click('Add admin')
    expect(container.textContent).toContain('Enter the OIDC username')
    expect(calls.some((c) => c.url === '/api/admins' && c.method === 'POST')).toBe(false)
  })

  it('bulk-adds checked users to a project at the chosen role', async () => {
    stubFetch()
    await render()
    await clickAria('Select user bob@example.com')
    await clickAria('Select user carol@example.com')
    expect(container.textContent).toContain('2 selected')
    await selectByAria('Target project', 'team-a')
    await selectByAria('Bulk member role', 'ops')
    await click('Add to project')
    await settle()
    const posts = calls.filter((c) => c.url === '/api/clusters/alpha/projects/team-a/members' && c.method === 'POST')
    expect(posts.map((p) => JSON.parse(p.body ?? '{}'))).toEqual([
      { username: 'bob@example.com', role: 'ops' },
      { username: 'carol@example.com', role: 'ops' },
    ])
    // Success clears the selection.
    expect(container.textContent).not.toContain('2 selected')
  })

  it('keeps failed users checked and surfaces the bulk-add error', async () => {
    stubFetch()
    const base = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/clusters/alpha/projects/team-a/members' && (init?.method ?? 'GET') === 'POST'
        && String(init?.body ?? '').includes('carol')) {
        calls.push({ url, method: 'POST', body: init?.body as string | undefined })
        return new Response('boom', { status: 500 })
      }
      return base(url, init)
    }))
    await render()
    await clickAria('Select user bob@example.com')
    await clickAria('Select user carol@example.com')
    await click('Add to project')
    await settle()
    expect(container.textContent).toContain('Failed to add: carol@example.com')
    expect(container.textContent).toContain('1 selected')
  })
})