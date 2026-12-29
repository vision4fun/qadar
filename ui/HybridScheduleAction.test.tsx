// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HybridScheduleAction } from './HybridScheduleAction'
import { NODEPOOL_LABEL } from './hybridScheduleForm'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// 上游接线（列表查询 / CRD 发现 / 共享审查对话框）打桩，捕获向导交出的清单。
const state = vi.hoisted(() => ({
  policies: [] as any[], nodes: [] as any[], deployments: [] as any[], apiResources: [] as any[], context: 'demo',
}))
const editor: { props: any } = { props: null }
vi.mock('@radar-web/api/client', () => ({
  useResources: (kind: string) => ({
    data: kind === 'resourcepolicies' ? state.policies : kind === 'nodes' ? state.nodes : kind === 'deployments' ? state.deployments : [],
    isError: false,
  }),
}))
vi.mock('@radar-web/api/apiResources', () => ({
  useAPIResources: () => ({ data: state.apiResources }),
}))
vi.mock('@radar-web/context/ConnectionContext', () => ({
  useConnection: () => ({ connection: { context: state.context } }),
}))
vi.mock('@radar-web/components/shared/CreateResourceDialog', () => ({
  CreateResourceDialog: (props: any) => {
    editor.props = props
    return <pre data-testid="yaml-editor">{props.initialYaml}</pre>
  },
}))

const deployment = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'coffee', namespace: 'prod' },
  spec: {
    replicas: 3,
    selector: { matchLabels: { app: 'coffee' } },
    template: { metadata: { labels: { app: 'coffee' } }, spec: { containers: [{ name: 'coffee', image: 'coffee:v1' }] } },
  },
}
const statefulSet = {
  apiVersion: 'apps/v1', kind: 'StatefulSet',
  metadata: { name: 'db', namespace: 'prod' },
  spec: { selector: { matchLabels: { app: 'db' } }, template: { metadata: { labels: { app: 'db' } }, spec: { containers: [{ name: 'db', image: 'db:v1' }] } } },
}
const policyCRD = { group: 'scheduling.alibabacloud.com', name: 'resourcepolicies', kind: 'ResourcePolicy' }
const poolNode = (name: string, id: string, poolName?: string) => ({
  metadata: { name, labels: { [NODEPOOL_LABEL]: id, ...(poolName ? { 'alibabacloud.com/nodepool-name': poolName } : {}) } },
})
const existingPolicy = {
  apiVersion: 'scheduling.alibabacloud.com/v1alpha1', kind: 'ResourcePolicy',
  metadata: { name: 'coffee-hybrid', namespace: 'prod', resourceVersion: '42', uid: 'u' },
  spec: {
    selector: { app: 'coffee' },
    strategy: 'prefer',
    units: [
      { resource: 'ecs', nodeSelector: { [NODEPOOL_LABEL]: 'np-a' }, max: 4 },
      { resource: 'eci' },
    ],
    preemptPolicy: 'BeforeNextUnit',
    whenTryNextUnits: { policy: 'TimeoutOrExceedMax', timeout: '2m' },
  },
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: { kind: string; namespace: string; name: string; group?: string }[]

beforeEach(() => {
  editor.props = null
  state.policies = []
  state.nodes = [poolNode('n1', 'np-a', 'alpha'), poolNode('n2', 'np-b', 'beta'), poolNode('n3', 'np-b', 'beta')]
  state.deployments = []
  state.apiResources = [policyCRD]
  state.context = 'demo'
  opened = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function render(data: any = deployment) {
  await act(async () => {
    root.render(<HybridScheduleAction data={data} namespace="prod" name={data?.metadata?.name ?? 'coffee'} onOpenResource={(r) => opened.push(r)} />)
  })
}

async function openDialog(data: any = deployment) {
  await render(data)
  await act(async () => (container.querySelector('[aria-label="Hybrid scheduling"]') as HTMLButtonElement).click())
}

// 对话框 portal 到 document.body，查询走 body 而非 container。
function button(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label) as HTMLButtonElement | undefined
}

async function click(label: string) {
  const el = button(label)
  if (!el) throw new Error(`button not found: ${label}`)
  await act(async () => el.click())
}

function input(id: string): HTMLInputElement {
  const el = document.getElementById(id)
  if (!el) throw new Error(`input not found: ${id}`)
  return el as HTMLInputElement
}

async function type(id: string, value: string) {
  const el = input(id)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function ariaControl(label: string): HTMLElement {
  const el = document.body.querySelector(`[aria-label="${label}"]`)
  if (!el) throw new Error(`aria control not found: ${label}`)
  return el as HTMLElement
}

async function setAria(label: string, value: string) {
  const el = ariaControl(label)
  await act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

const documents = (): any[] => yaml.parseAllDocuments(editor.props.initialYaml).map((d) => d.toJS())

describe('HybridScheduleAction', () => {
  it('shows the entry for workloads with a pod template, with or without the CRD', async () => {
    await render({ metadata: { name: 'coffee', namespace: 'prod' } })
    expect(container.querySelector('[aria-label="Hybrid scheduling"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render({ ...deployment, metadata: { ...deployment.metadata, deletionTimestamp: 'now' } })
    expect(container.querySelector('[aria-label="Hybrid scheduling"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    state.apiResources = []
    await render()
    expect(container.querySelector('[aria-label="Hybrid scheduling"]')).toBeTruthy()
    await act(async () => root.unmount())
    root = createRoot(container)
    state.apiResources = [policyCRD]
    await render(statefulSet)
    expect(container.querySelector('[aria-label="Hybrid scheduling"]')).toBeTruthy()
  })

  it('does not offer replica-based scheduling for a DaemonSet', async () => {
    await render({ ...deployment, kind: 'DaemonSet' })
    expect(container.querySelector('[aria-label="Hybrid scheduling"]')).toBeNull()
  })

  it('previews StatefulSet scale-down by ordinal instead of by resource unit', async () => {
    await openDialog(statefulSet)
    expect([...document.body.querySelectorAll('p')].some((p) => p.textContent === 'StatefulSet scales down by Pod ordinal, not by resource unit.')).toBe(true)
    expect(document.body.textContent).toContain('Verify storage can attach on the selected nodes.')
    expect(document.body.textContent).not.toContain('Scale-down removes Pods in reverse order.')
    await click('Review manifest')
    expect(documents()[0].spec.selector).toEqual({ app: 'db' })
  })

  it('without the CRD the button opens an enablement notice instead of the wizard', async () => {
    state.apiResources = []
    await openDialog()
    expect(document.body.textContent).toContain('Hybrid scheduling needs the ACK ResourcePolicy CRD, and this cluster does not serve it.')
    expect(document.body.textContent).toContain('Ask your cluster administrator to enable the ACK scheduler on an ACK Pro cluster, then reopen this dialog.')
    expect(document.body.textContent).toContain('scheduling.alibabacloud.com/v1alpha1')
    expect(document.getElementById('gw-hybrid-name')).toBeNull()
    expect(button('Review manifest')).toBeUndefined()
    await click('Close')
    expect(document.body.textContent).not.toContain('Hybrid scheduling needs the ACK ResourcePolicy CRD')
  })

  it('creates a node-pool priority policy from discovered pools by default', async () => {
    await openDialog()
    expect(input('gw-hybrid-name').value).toBe('coffee-hybrid')
    expect((ariaControl('Hybrid scenario') as HTMLSelectElement).value).toBe('pools')
    expect((ariaControl('Unit node pool 1') as HTMLInputElement).value).toBe('np-a')
    expect((ariaControl('Unit node pool 2') as HTMLInputElement).value).toBe('np-b')
    expect(document.body.textContent).toContain('app=coffee')
    expect(document.body.textContent).toContain('Scale-down removes Pods in reverse order.')
    // 节点池 datalist 带名称与节点数。
    const options = [...document.querySelectorAll('#gw-hybrid-pools option')].map((o) => o.textContent)
    expect(options).toEqual(['alpha · 1 nodes', 'beta · 2 nodes'])
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('create')
    expect(editor.props.lockMode).toBe(true)
    expect(editor.props.title).toBe('Hybrid scheduling')
    const docs = documents()
    expect(docs).toHaveLength(1)
    expect(docs[0].apiVersion).toBe('scheduling.alibabacloud.com/v1alpha1')
    expect(docs[0].kind).toBe('ResourcePolicy')
    expect(docs[0].spec.selector).toEqual({ app: 'coffee' })
    expect(docs[0].spec.units).toEqual([
      { resource: 'ecs', nodeSelector: { [NODEPOOL_LABEL]: 'np-a' } },
      { resource: 'ecs', nodeSelector: { [NODEPOOL_LABEL]: 'np-b' } },
    ])
    expect(docs[0].spec.whenTryNextUnits).toBeUndefined()
    // 创建成功后跳到 ResourcePolicy 详情。
    editor.props.onCreated({ namespace: 'prod', name: 'coffee-hybrid' })
    expect(opened).toEqual([{ kind: 'resourcepolicies', namespace: 'prod', name: 'coffee-hybrid', group: 'scheduling.alibabacloud.com' }])
  })

  it('switches to the ECI burst scenario and writes a timeout overflow', async () => {
    await openDialog()
    await setAria('Hybrid scenario', 'eci')
    expect((ariaControl('Unit resource 1') as HTMLSelectElement).value).toBe('ecs')
    expect((ariaControl('Unit resource 2') as HTMLSelectElement).value).toBe('eci')
    // ECI 单元无节点圈定控件。
    expect(document.body.querySelector('[aria-label="Unit node selection 2"]')).toBeNull()
    await setAria('Overflow policy', 'TimeoutOrExceedMax')
    await type('gw-hybrid-timeout', '90s')
    await click('Review manifest')
    const docs = documents()
    expect(docs[0].spec.units).toEqual([
      { resource: 'ecs', nodeSelector: { [NODEPOOL_LABEL]: 'np-a' } },
      { resource: 'eci' },
    ])
    expect(docs[0].spec.whenTryNextUnits).toEqual({ policy: 'TimeoutOrExceedMax', timeout: '90s' })
  })

  it('adds, reorders and removes units, and validates missing pools and max', async () => {
    await openDialog()
    await click('Add unit')
    expect(ariaControl('Unit resource 3')).toBeTruthy()
    await setAria('Unit resource 3', 'acs')
    await setAria('Unit max 3', '10')
    // 末单元设上限 → Pending 提示。
    expect(document.body.textContent).toContain('The last unit has a max, so Pods beyond it stay Pending.')
    await click('Move unit 3 up')
    expect((ariaControl('Unit resource 2') as HTMLSelectElement).value).toBe('acs')
    await click('Remove unit 1')
    expect((ariaControl('Unit resource 1') as HTMLSelectElement).value).toBe('acs')
    expect((ariaControl('Unit resource 2') as HTMLSelectElement).value).toBe('ecs')
    // 清空节点池 → 校验拦截：确认按钮不渲染（onConfirm=undefined 时 footer 只有 Close）。
    await setAria('Unit node pool 2', '')
    expect(document.body.textContent).toContain('Pick a node pool for unit 2.')
    expect(button('Review manifest')).toBeUndefined()
    expect(editor.props).toBeNull()
    await setAria('Unit node pool 2', 'np-b')
    await setAria('Unit max 1', '0')
    expect(document.body.textContent).toContain('Unit 1 max must be a whole number of at least 1.')
    await setAria('Unit max 1', '10')
    await click('Review manifest')
    expect(documents()[0].spec.units).toEqual([
      { resource: 'acs', max: 10 },
      { resource: 'ecs', nodeSelector: { [NODEPOOL_LABEL]: 'np-b' } },
    ])
  })

  it('supports custom node labels as a unit selector', async () => {
    await openDialog()
    await setAria('Unit node selection 1', 'label')
    await setAria('Unit label key 1', 'paidtype')
    await setAria('Unit label value 1', 'subscription')
    await setAria('Unit node selection 2', 'any')
    await click('Review manifest')
    expect(documents()[0].spec.units).toEqual([
      { resource: 'ecs', nodeSelector: { paidtype: 'subscription' } },
      { resource: 'ecs' },
    ])
  })

  it('prefills an existing policy and reviews it as an apply update', async () => {
    state.policies = [existingPolicy]
    await openDialog()
    expect(input('gw-hybrid-name').value).toBe('coffee-hybrid')
    expect(document.body.querySelector('[aria-label="Hybrid scenario"]')).toBeNull()
    expect((ariaControl('Unit node pool 1') as HTMLInputElement).value).toBe('np-a')
    expect((ariaControl('Unit max 1') as HTMLInputElement).value).toBe('4')
    expect((ariaControl('Unit resource 2') as HTMLSelectElement).value).toBe('eci')
    expect((ariaControl('Overflow policy') as HTMLSelectElement).value).toBe('TimeoutOrExceedMax')
    expect(input('gw-hybrid-timeout').value).toBe('2m')
    expect(document.body.textContent).toContain('Update hybrid scheduling')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.lockMode).toBe(false)
    const doc = documents()[0]
    // 未建模字段保留，服务端元数据剥掉。
    expect(doc.spec.preemptPolicy).toBe('BeforeNextUnit')
    expect(doc.metadata.resourceVersion).toBeUndefined()
    expect(doc.metadata.uid).toBeUndefined()
  })

  it('blocks guided editing of policies the form cannot express', async () => {
    state.policies = [{
      ...existingPolicy,
      spec: { ...existingPolicy.spec, units: [{ resource: 'ecs', podLabels: { a: 'b' } }] },
    }]
    await openDialog()
    expect(document.body.textContent).toContain('The existing ResourcePolicy uses features this form cannot express — edit its YAML instead.')
    expect(button('Review manifest')).toBeUndefined()
    expect(editor.props).toBeNull()
  })

  it('rejects a name already used by another policy', async () => {
    state.policies = [{ metadata: { name: 'tea-hybrid', namespace: 'prod' }, spec: { selector: { app: 'tea' }, units: [{ resource: 'eci' }] } }]
    await openDialog()
    await type('gw-hybrid-name', 'tea-hybrid')
    expect(document.body.textContent).toContain('This name is already used by another ResourcePolicy.')
    expect(button('Review manifest')).toBeUndefined()
    expect(editor.props).toBeNull()
  })

  it('falls back to manual pool entry when nodes cannot be listed', async () => {
    state.nodes = []
    await openDialog()
    expect(document.body.textContent).toContain('Node pools could not be listed, so enter the pool ID manually.')
    expect((ariaControl('Hybrid scenario') as HTMLSelectElement).value).toBe('eci')
    expect((ariaControl('Unit node selection 1') as HTMLSelectElement).value).toBe('any')
    expect((ariaControl('Unit resource 2') as HTMLSelectElement).value).toBe('eci')
    await click('Review manifest')
    expect(documents()[0].spec.units).toEqual([{ resource: 'ecs' }, { resource: 'eci' }])
  })

  it('resolves workloadRef Rollouts to the referenced Deployment', async () => {
    state.deployments = [deployment]
    const rollout = {
      apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
      metadata: { name: 'coffee-rollout', namespace: 'prod' },
      spec: { workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' } },
    }
    await openDialog(rollout)
    expect(input('gw-hybrid-name').value).toBe('coffee-hybrid')
    expect(document.body.textContent).toContain('The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.')
  })

  it('stops the wizard when the Kubernetes context changes', async () => {
    await openDialog()
    state.context = 'other'
    await render()
    expect(document.body.textContent).toContain('The Kubernetes context changed.')
    expect(document.getElementById('gw-hybrid-name')).toBeNull()
  })
})