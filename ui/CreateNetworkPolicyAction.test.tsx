// @vitest-environment jsdom
// 引导式网络策略：工作负载入口预填/存量认领、全局入口命名空间/工作负载选择、
// 场景模板、GNP CRD 门控与审查交接（CreateResourceDialog apply/create）。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CreateNetworkPolicyAction, SetNetworkPolicyAction } from './CreateNetworkPolicyAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const state = vi.hoisted(() => ({
  namespaces: [] as { name: string; status: string }[] | undefined,
  namespaceReadError: false,
  deployments: [] as any[],
  networkpolicies: [] as any[],
  globalnetworkpolicies: [] as any[],
  apiResources: [] as any[],
}))
const editor: { props: any } = { props: null }
vi.mock('@radar-web/api/client', () => ({
  useNamespaces: () => ({ data: state.namespaces, isError: state.namespaceReadError, isPending: !state.namespaces && !state.namespaceReadError }),
  useResources: (kind: string) => {
    if (kind === 'namespaces') throw new Error('cluster-scoped Namespace objects are not readable for this user')
    return { data: (state as any)[kind] ?? [], isError: false }
  },
}))
vi.mock('@radar-web/api/apiResources', () => ({
  useAPIResources: () => ({ data: state.apiResources }),
}))
vi.mock('@radar-web/context/ConnectionContext', () => ({
  useConnection: () => ({ connection: { context: 'demo' } }),
}))
vi.mock('@radar-web/components/shared/CreateResourceDialog', () => ({
  CreateResourceDialog: (props: any) => {
    editor.props = props
    return <pre data-testid="yaml-editor">{props.initialYaml}</pre>
  },
}))

const workload = {
  kind: 'Deployment',
  apiVersion: 'apps/v1',
  metadata: { name: 'nginx', namespace: 'prod' },
  spec: { template: { metadata: { labels: { app: 'nginx' } }, spec: { containers: [{ name: 'nginx', image: 'nginx:1.25' }] } } },
}
const existingPolicy = {
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: 'access-nginx', namespace: 'prod' },
  spec: {
    podSelector: { matchLabels: { app: 'nginx' } },
    policyTypes: ['Ingress'],
    ingress: [{ from: [{ podSelector: { matchLabels: { access: 'true' } } }] }],
  },
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: any[]

beforeEach(() => {
  editor.props = null
  state.namespaces = [{ name: 'shop', status: 'Active' }, { name: 'prod', status: 'Active' }]
  state.namespaceReadError = false
  state.deployments = [workload]
  state.networkpolicies = []
  state.globalnetworkpolicies = []
  state.apiResources = [{ group: 'networking.k8s.io', name: 'networkpolicies' }]
  opened = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function renderSet(data: any = workload) {
  await act(async () => {
    root.render(<SetNetworkPolicyAction data={data} namespace="prod" name="nginx" onOpenResource={(r) => opened.push(r)} />)
  })
}
async function renderGlobal(namespaces = ['prod']) {
  await act(async () => {
    root.render(<CreateNetworkPolicyAction namespaces={namespaces} onOpenResource={(r) => opened.push(r)} />)
  })
}
const policyNamespace = () => document.querySelector<HTMLSelectElement>('[aria-label="Policy namespace"]')!

function button(label: string): HTMLButtonElement | undefined {
  // 模板卡按钮内含 label+description 两段文本，用前缀匹配。
  return [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(label)) as HTMLButtonElement | undefined
}
async function click(label: string) {
  const el = button(label)
  if (!el) throw new Error(`button not found: ${label}`)
  await act(async () => el.click())
}
async function clickAria(label: string) {
  const el = document.body.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement | null
  if (!el) throw new Error(`aria button not found: ${label}`)
  await act(async () => el.click())
}
async function openSet(data: any = workload) {
  await renderSet(data)
  await clickAria('Set Network Policy')
}
async function selectAria(label: string, value: string) {
  const el = document.body.querySelector(`[aria-label="${label}"]`) as HTMLSelectElement | null
  if (!el) throw new Error(`select not found: ${label}`)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
async function typeName(value: string) {
  const el = document.getElementById('gw-netpol-name') as HTMLInputElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const reviewed = () => yaml.parse(editor.props.initialYaml)

describe('SetNetworkPolicyAction（工作负载入口）', () => {
  it('有 Pod 模板的负载显示入口；Service 等无模板对象隐藏', async () => {
    await renderSet()
    expect(document.body.querySelector('[aria-label="Set Network Policy"]')).toBeTruthy()
    await act(async () => root.unmount())
    root = createRoot(container)
    await renderSet({ kind: 'Service', apiVersion: 'v1', metadata: { name: 'svc', namespace: 'prod' }, spec: {} })
    expect(document.body.querySelector('[aria-label="Set Network Policy"]')).toBeNull()
  })

  it('预填名称与 Pod 标签，审查交接 create + lockMode', async () => {
    await openSet()
    expect((document.getElementById('gw-netpol-name') as HTMLInputElement).value).toBe('nginx-netpol')
    // 默认规则是空 peer（不完整），选模板补齐后才可审查。
    await click('Only labeled apps')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('create')
    expect(editor.props.lockMode).toBe(true)
    const obj = reviewed()
    expect(obj.kind).toBe('NetworkPolicy')
    expect(obj.metadata.namespace).toBe('prod')
    expect(obj.spec.podSelector).toEqual({ matchLabels: { app: 'nginx' } })
  })

  it('认领选中该负载的存量策略：预填其名与规则，走 apply 不锁模式', async () => {
    state.networkpolicies = [existingPolicy]
    await openSet()
    expect((document.getElementById('gw-netpol-name') as HTMLInputElement).value).toBe('access-nginx')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.lockMode).toBe(false)
    expect(reviewed().spec.ingress).toEqual(existingPolicy.spec.ingress)
  })

  it('同名策略不可建模时拦截审查并提示改 YAML', async () => {
    state.networkpolicies = [{
      ...existingPolicy,
      spec: { ...existingPolicy.spec, podSelector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['nginx'] }] } },
    }]
    await openSet()
    // matchExpressions 不认领 → 新名称；选模板补齐规则后手动撞名，撞名 issue 才浮现。
    await click('Only labeled apps')
    await typeName('access-nginx')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('uses fields this wizard cannot edit')
    expect(editor.props).toBeNull()
  })

  it('deny-all 模板产出空规则双方向', async () => {
    await openSet()
    await click('Deny all traffic')
    await click('Review manifest')
    const obj = reviewed()
    expect(obj.spec.policyTypes).toEqual(['Ingress', 'Egress'])
    expect(obj.spec.ingress).toEqual([])
    expect(obj.spec.egress).toEqual([])
  })

  it('onCreated 打开新建策略资源', async () => {
    await openSet()
    await click('Only labeled apps')
    await click('Review manifest')
    await act(async () => editor.props.onCreated({ name: 'nginx-netpol', namespace: 'prod' }))
    expect(opened).toEqual([{ kind: 'networkpolicies', namespace: 'prod', name: 'nginx-netpol', group: 'networking.k8s.io' }])
  })
})

describe('GlobalNetworkPolicy 门控', () => {
  it('CRD 未提供：可选但给安装指引并拦截审查', async () => {
    await openSet()
    await click('GlobalNetworkPolicy (cluster, ACK)')
    expect(document.body.textContent).toContain('Poseidon')
    expect(button('Review manifest')).toBeUndefined()
    expect(editor.props).toBeNull()
  })

  it('CRD 就绪：产出集群级 manifest（无 namespace，namespaceSelector:null）', async () => {
    state.apiResources = [...state.apiResources, { group: 'network.alibabacloud.com', name: 'globalnetworkpolicies' }]
    await openSet()
    await click('GlobalNetworkPolicy (cluster, ACK)')
    await click('Review manifest')
    const obj = reviewed()
    expect(obj.apiVersion).toBe('network.alibabacloud.com/v1beta2')
    expect(obj.kind).toBe('GlobalNetworkPolicy')
    expect(obj.metadata.namespace).toBeUndefined()
    expect(obj.spec.namespaceSelector).toBeNull()
    expect(editor.props.initialMode).toBe('create')
  })

  it('切 GNP 时 same 档 peer 放宽为 all；onCreated 走 CRD group', async () => {
    state.apiResources = [...state.apiResources, { group: 'network.alibabacloud.com', name: 'globalnetworkpolicies' }]
    await openSet()
    await click('GlobalNetworkPolicy (cluster, ACK)')
    await click('Review manifest')
    expect(reviewed().spec.ingress[0].from).toEqual([{ namespaceSelector: {} }])
    await act(async () => editor.props.onCreated({ name: 'nginx-netpol', namespace: '' }))
    expect(opened[0]).toMatchObject({ kind: 'globalnetworkpolicies', group: 'network.alibabacloud.com' })
  })
})

describe('CreateNetworkPolicyAction（拓扑工具栏入口）', () => {
  it('选命名空间 + 参考工作负载后预填标签并可审查', async () => {
    await renderGlobal()
    await clickAria('Network Policy')
    // namespaces=['prod'] 单选预填。
    expect(document.body.querySelector('[aria-label="Reference workload"]')).toBeTruthy()
    await selectAria('Reference workload', 'Deployment/nginx')
    await typeName('global-guard')
    await click('Only labeled apps')
    await click('Review manifest')
    const obj = reviewed()
    expect(obj.metadata.namespace).toBe('prod')
    expect(obj.spec.podSelector).toEqual({ matchLabels: { app: 'nginx' } })
  })

  it('未选拓扑筛选项时，使用账号可见的命名空间作为候选', async () => {
    await renderGlobal([])
    await clickAria('Network Policy')
    expect(Array.from(policyNamespace().options, (option) => option.value)).toEqual(['', 'prod', 'shop'])
    expect(button('Review manifest')).toBeUndefined()
    // 名称 issue 优先；填名后 namespace issue 浮现（onConfirm 置空时确认按钮不渲染）。
    await typeName('shop-guard')
    expect(document.body.textContent).toContain('Pick a namespace')
    await selectAria('Policy namespace', 'shop')
    await click('Only labeled apps')
    await click('Review manifest')
    expect(reviewed().metadata.namespace).toBe('shop')
  })

  it('命名空间加载、报错和授权结果为空时分别提示，并且不使用陈旧的预选项', async () => {
    state.namespaces = undefined
    await renderGlobal()
    await clickAria('Network Policy')
    expect(policyNamespace().disabled).toBe(true)
    expect(document.body.textContent).toContain('Loading namespaces…')
    await typeName('access-guard')
    await click('Only labeled apps')
    state.namespaceReadError = true
    state.namespaces = [{ name: 'prod', status: 'Active' }]
    await renderGlobal()
    expect(policyNamespace().value).toBe('')
    expect(document.body.textContent).toContain('Could not load namespaces for NetworkPolicy.')
    expect(button('Review manifest')).toBeUndefined()
    state.namespaceReadError = false
    state.namespaces = []
    await renderGlobal()
    expect(document.body.textContent).toContain('No accessible namespaces for NetworkPolicy.')
    expect(button('Review manifest')).toBeUndefined()
    state.namespaces = [{ name: 'shop', status: 'Active' }]
    await renderGlobal()
    expect(policyNamespace().disabled).toBe(false)
    expect(policyNamespace().value).toBe('')
    expect(button('Review manifest')).toBeUndefined()
    await selectAria('Policy namespace', 'shop')
    await click('Review manifest')
    expect(reviewed().metadata).toEqual({ name: 'access-guard', namespace: 'shop' })
  })

  it('公网来源白名单模板：空 CIDR 拦截，填齐后含 SLB 健康检查网段', async () => {
    await renderGlobal()
    await clickAria('Network Policy')
    await typeName('public-allow')
    await click('Public source allowlist')
    expect(button('Review manifest')).toBeUndefined()
    const cidr = document.body.querySelector('[aria-label="ingress rule 1 source 1 CIDR"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(cidr, '203.0.113.0/24')
      cidr.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('Review manifest')
    expect(reviewed().spec.ingress[0].from).toEqual([
      { ipBlock: { cidr: '203.0.113.0/24' } },
      { ipBlock: { cidr: '100.64.0.0/10' } },
    ])
  })
})