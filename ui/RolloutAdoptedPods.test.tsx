// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RolloutRenderer } from '@radar-web/components/resources/renderers/RolloutRenderer'
import { getApiBase, setApiBase } from '@radar-web/api/config'
import type { WorkloadRevision } from '@skyhook-io/k8s-ui'

const apiBase = '/c/ack/api'
const nativeKey = ['workload-pods', 'rollouts', 'default', 'nginx', 0]
const revisionsKey = ['workload-revisions', 'rollouts', 'default', 'nginx']
const rollout = { metadata: { name: 'nginx', namespace: 'default', uid: 'rollout-uid' }, spec: { replicas: 2, strategy: { canary: {} } } }
const rolloutRef = { apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout', name: 'nginx', uid: 'rollout-uid', controller: true }
const rsRef = { apiVersion: 'apps/v1', kind: 'ReplicaSet', name: 'nginx-legacy', uid: 'rs-uid', controller: true }
const adoptedRevision: WorkloadRevision = {
  number: 1,
  podHash: 'argo-hash',
  template: 'metadata:\n  labels:\n    pod-template-hash: legacy-hash\n',
  createdAt: '2026-01-01T00:00:00Z',
  replicas: 2,
  image: 'nginx:1.25',
  isCurrent: false,
}
const nativeRevision: WorkloadRevision = {
  ...adoptedRevision, number: 2, podHash: 'native-hash', isCurrent: true,
  template: 'metadata:\n  labels:\n    rollouts-pod-template-hash: native-hash\n',
}
const nativePod = { name: 'native-pod', ready: true, containers: [], phase: 'Running', revisionIdentity: 'native-hash' }
const scope = { type: 'namespaces', namespaces: { count: 1, names: ['default'] } }
const list = (items: unknown[]) => ({ items, coverage: { status: 'complete', scope, read: scope, gaps: [] } })

function rs(name = rsRef.name, uid = rsRef.uid, owner = rolloutRef) {
  return { metadata: { name, uid, namespace: 'default', labels: { 'rollouts-pod-template-hash': 'argo-hash' }, annotations: { 'rollout.argoproj.io/revision': '1' }, ownerReferences: [owner] } }
}

function pod(name: string, owner = rsRef, extraLabels: Record<string, string> = {}) {
  return {
    metadata: { name, uid: `uid-${name}`, namespace: 'default', labels: { app: 'nginx', 'pod-template-hash': 'legacy-hash', ...extraLabels }, ownerReferences: [owner] },
    spec: { containers: [{ name: 'nginx' }] },
    status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ ready: true, restartCount: 2 }] },
  }
}

let gatewayEnabled: boolean
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useCapabilitiesContext: () => ({ multiClusterGateway: gatewayEnabled, username: 'reader' }),
}))

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let client: QueryClient
let calls: { url: URL; method: string }[]
let previousApiBase: string
const navigate = vi.fn()

function mockApi({ revisions = [nativeRevision, adoptedRevision], nativeDenied = false, revisionDenied = false,
  replicaSets = list([rs()]), pods = list([pod('old-pod')]), listsDenied = false }: {
    revisions?: WorkloadRevision[]; nativeDenied?: boolean; revisionDenied?: boolean;
    replicaSets?: unknown; pods?: unknown; listsDenied?: boolean;
  } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost')
    calls.push({ url, method: init?.method ?? 'GET' })
    if (!url.pathname.startsWith(apiBase)) return Response.json({}, { status: 404 })
    const path = url.pathname.slice(apiBase.length)
    const denied = () => Response.json({ error: 'Forbidden' }, { status: 403 })
    switch (path) {
      case '/workloads/rollouts/default/nginx/revisions': return revisionDenied ? denied() : Response.json(revisions)
      case '/workloads/rollouts/default/nginx/pods': return nativeDenied ? denied() : Response.json({ pods: [nativePod], total: 1, truncated: false })
      case '/resources/replicasets': return Response.json(replicaSets)
      case '/resources/pods': return listsDenied ? denied() : Response.json(pods)
      default: return Response.json({})
    }
  }))
}

async function render() {
  await act(async () => root.render(<QueryClientProvider client={client}>
    <RolloutRenderer data={rollout} onNavigate={navigate} />
  </QueryClientProvider>))
  await act(async () => {
    await vi.waitFor(() => {
      expect(client.getQueryState(nativeKey)?.fetchStatus).toBe('idle')
      expect(client.getQueryState(revisionsKey)?.fetchStatus).toBe('idle')
    })
  })
}

const extraReads = () => calls.filter(({ url }) => url.pathname.startsWith(`${apiBase}/resources/`))
const button = (prefix: string) => [...container.querySelectorAll('button')].find(node => node.textContent?.startsWith(prefix))
async function click(prefix: string) {
  await act(async () => button(prefix)?.click())
}
async function expectRevisionButton(prefix: string, disabled: boolean) {
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(button(prefix)?.disabled).toBe(disabled)
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  previousApiBase = getApiBase()
  setApiBase(apiBase)
  gatewayEnabled = true
  calls = []
  navigate.mockClear()
  client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  client.clear()
  setApiBase(previousApiBase)
  vi.unstubAllGlobals()
})

describe('网关 Rollout 版本树的旧 Pod 补漏', () => {
  it('让旧修订可展开和导航，保留原生 Pod，排除同标签但不同归属的对象', async () => {
    const deployedRef = { ...rsRef, name: 'nginx-deployment', uid: 'deployment-rs-uid' }
    const deployment = { ...rolloutRef, apiVersion: 'apps/v1', kind: 'Deployment', uid: 'deployment-uid' }
    mockApi({
      replicaSets: list([rs(), rs(deployedRef.name, deployedRef.uid, deployment), rs('nginx-stale', 'stale-rollout-rs', { ...rolloutRef, uid: 'previous-rollout' })]),
      pods: list([
        pod('old-pod'), pod('native-pod'), pod('deployment-pod', deployedRef),
        pod('stale-rollout-pod', { ...rsRef, name: 'nginx-stale', uid: 'stale-rollout-rs' }),
        pod('replaced-rs-pod', { ...rsRef, uid: 'previous-rs' }), pod('wrong-name', { ...rsRef, name: 'other-rs' }),
        pod('wrong-group', { ...rsRef, apiVersion: 'example.com/v1' }), pod('not-controller', { ...rsRef, controller: false }),
        pod('already-labeled', rsRef, { 'rollouts-pod-template-hash': 'argo-hash' }),
      ]),
    })
    await render()
    await click('ReplicaSets')
    await expectRevisionButton('#1', false)
    await click('#1')
    expect(button('old-pod')).toBeDefined()
    expect(container.textContent).toContain('2 restarts')
    await click('old-pod')
    expect(navigate).toHaveBeenCalledWith({ kind: 'Pod', namespace: 'default', name: 'old-pod' })
    await click('#2')
    expect([...container.querySelectorAll('button')].filter(node => node.textContent === 'native-pod')).toHaveLength(1)
    for (const name of ['deployment-pod', 'stale-rollout-pod', 'replaced-rs-pod', 'wrong-name', 'wrong-group', 'not-controller', 'already-labeled']) {
      expect(button(name)).toBeUndefined()
    }
    expect(extraReads().map(({ url, method }) => [url.pathname, url.searchParams.get('namespaces'), url.searchParams.get('include'), method])).toEqual([
      [`${apiBase}/resources/replicasets`, 'default', 'summary', 'GET'],
      [`${apiBase}/resources/pods`, 'default', 'summary', 'GET'],
    ])
  })

  it.each(['ordinary', 'not gateway', 'pods forbidden', 'revisions forbidden', 'ambiguous revision'] as const)('不启动补查：%s', async (scenario) => {
    gatewayEnabled = scenario !== 'not gateway'
    mockApi({
      revisions: scenario === 'ordinary' ? [nativeRevision] : scenario === 'ambiguous revision'
        ? [adoptedRevision, { ...adoptedRevision, number: 3 }] : undefined,
      nativeDenied: scenario === 'pods forbidden',
      revisionDenied: scenario === 'revisions forbidden',
    })
    await render()
    if (scenario !== 'revisions forbidden' && scenario !== 'ambiguous revision') {
      await click('ReplicaSets')
      await expectRevisionButton('#2', scenario === 'pods forbidden')
    }
    expect(extraReads()).toHaveLength(0)
  })

  it.each(['pods list forbidden', 'incomplete list', 'ambiguous ReplicaSet', 'scaled down'] as const)('只保留原生结果：%s', async (scenario) => {
    const replicaSets = scenario === 'ambiguous ReplicaSet' ? list([rs(), rs('another-rs', 'another-uid')])
      : scenario === 'scaled down' ? list([{ ...rs(), spec: { replicas: 0 }, status: { replicas: 0 } }]) : undefined
    mockApi({
      replicaSets,
      pods: scenario === 'incomplete list' ? { items: [pod('old-pod')], coverage: { status: 'partial' } } : undefined,
      listsDenied: scenario === 'pods list forbidden',
    })
    await render()
    await click('ReplicaSets')
    await act(async () => {
      await vi.waitFor(() => {
        const queries = client.getQueryCache().findAll({ queryKey: ['gateway-adopted-rollout-pods'] })
        const status = scenario === 'pods list forbidden' ? 'error' : 'success'
        expect(queries.some(query => query.state.status === status)).toBe(true)
      })
    })
    await expectRevisionButton('#1', true)
    await expectRevisionButton('#2', false)
    expect(extraReads()).toHaveLength(scenario === 'ambiguous ReplicaSet' || scenario === 'scaled down' ? 1 : 2)
  })
})
