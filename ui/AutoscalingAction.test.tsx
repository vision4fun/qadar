// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoscalingAction } from './AutoscalingAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// 上游接线（列表查询 / CRD 与聚合 API 发现 / 共享审查对话框）打桩，捕获向导
// 交出的清单与导航调用。提交全部走 host CreateResourceDialog，无编排钩子。
const state = vi.hoisted(() => ({
  hpas: [] as any[], cronhpas: [] as any[], ahpas: [] as any[],
  deployments: [] as any[], apiResources: [] as any[],
  deletes: [] as any[], deleteFailure: null as string | null, deleteOutcome: {} as any,
}))
const editor: { props: any } = { props: null }
vi.mock('@radar-web/api/client', () => ({
  useResources: (kind: string) => ({
    data: kind === 'horizontalpodautoscalers' ? state.hpas
      : kind === 'cronhorizontalpodautoscalers' ? state.cronhpas
        : kind === 'advancedhorizontalpodautoscalers' ? state.ahpas
          : kind === 'deployments' ? state.deployments : [],
    isError: false,
  }),
  useDeleteResource: () => ({
    isPending: false,
    mutateAsync: async (args: any) => {
      state.deletes.push(args)
      if (state.deleteFailure) throw new Error(state.deleteFailure)
      return state.deleteOutcome
    },
  }),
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

const deployment = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'coffee', namespace: 'prod' },
  spec: { replicas: 5, selector: { matchLabels: { app: 'coffee' } }, template: { metadata: { labels: { app: 'coffee' } }, spec: { containers: [{ name: 'coffee', image: 'coffee:v2' }] } } },
}
const statefulSet = {
  apiVersion: 'apps/v1', kind: 'StatefulSet',
  metadata: { name: 'db', namespace: 'prod' },
  spec: { replicas: 3, selector: { matchLabels: { app: 'db' } }, template: deployment.spec.template },
}
const inlineRollout = {
  apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
  metadata: { name: 'coffee', namespace: 'prod' },
  spec: { replicas: 5, template: deployment.spec.template },
}
const refRollout = {
  apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
  metadata: { name: 'coffee-rollout', namespace: 'prod' },
  spec: { replicas: 5, workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' } },
}
const cronCRD = { group: 'autoscaling.alibabacloud.com', name: 'cronhorizontalpodautoscalers', kind: 'CronHorizontalPodAutoscaler' }
const ahpaCRD = { group: 'autoscaling.alibabacloud.com', name: 'advancedhorizontalpodautoscalers', kind: 'AdvancedHorizontalPodAutoscaler' }
const promAPI = { group: 'custom.metrics.k8s.io', name: 'pods', kind: 'MetricValue' }

/** 指向 coffee 的存量 HPA（可建模形态，用于预填 / 兼容 / 冲突用例）。 */
const hpaOnCoffee = (name = 'coffee-hpa'): any => ({
  apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler',
  metadata: { name, namespace: 'prod', resourceVersion: '42', uid: 'u' },
  spec: {
    scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' },
    minReplicas: 2, maxReplicas: 20,
    metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 80 } } }],
  },
})

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: { kind: string; namespace: string; name: string; group?: string }[]

beforeEach(() => {
  editor.props = null
  state.hpas = []
  state.cronhpas = []
  state.ahpas = []
  state.deployments = []
  state.apiResources = []
  state.deletes = []
  state.deleteFailure = null
  state.deleteOutcome = {}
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
    root.render(<AutoscalingAction data={data} namespace="prod" name={data?.metadata?.name ?? 'coffee'} onOpenResource={(r) => opened.push(r)} />)
  })
}

async function openDialog(data: any = deployment) {
  await render(data)
  await act(async () => (container.querySelector('[aria-label="Autoscaling"]') as HTMLButtonElement).click())
}

// 对话框 portal 到 document.body，查询走 body 而非 container。
function button(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined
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

// 方案卡片 textContent 含描述与状态角标，点击走 aria-label。
async function pickScheme(label: 'HPA' | 'CronHPA' | 'AHPA') {
  await act(async () => (ariaControl(label) as HTMLButtonElement).click())
}

// CheckField 的勾选框无 aria-label，按 label 文本定位。
async function check(labelText: string) {
  const label = [...document.body.querySelectorAll('label')].find((l) => l.textContent?.includes(labelText))
  const box = label?.querySelector('input[type="checkbox"]') as HTMLInputElement | undefined
  if (!box) throw new Error(`checkbox not found: ${labelText}`)
  await act(async () => box.click())
}

const documents = (props: any = editor.props): any[] => yaml.parseAllDocuments(props.initialYaml).map((d) => d.toJS())

describe('AutoscalingAction', () => {
  it('shows the entry for Deployments, StatefulSets and inline Rollouts only', async () => {
    await render()
    expect(container.querySelector('[aria-label="Autoscaling"]')).toBeTruthy()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render(statefulSet)
    expect(container.querySelector('[aria-label="Autoscaling"]')).toBeTruthy()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render(inlineRollout)
    expect(container.querySelector('[aria-label="Autoscaling"]')).toBeTruthy()
    await act(async () => root.unmount())
    root = createRoot(container)
    state.deployments = [deployment]
    await render(refRollout)
    expect(container.querySelector('[aria-label="Autoscaling"]')).toBeTruthy()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'coffee-x', namespace: 'prod' } })
    expect(container.querySelector('[aria-label="Autoscaling"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render({ ...deployment, metadata: { ...deployment.metadata, deletionTimestamp: 'now' } })
    expect(container.querySelector('[aria-label="Autoscaling"]')).toBeNull()
  })

  it('reviews the default resource-metric HPA as a locked create', async () => {
    await openDialog()
    expect(input('gw-auto-name').value).toBe('coffee-hpa')
    expect(document.body.querySelector('[aria-label="Delete HPA"]')).toBeNull()
    expect(input('gw-auto-min').value).toBe('1')
    expect(input('gw-auto-max').value).toBe('10')
    expect((ariaControl('Metric type 1') as HTMLSelectElement).value).toBe('Resource')
    expect((ariaControl('Utilization 1') as HTMLInputElement).value).toBe('50')
    expect(document.body.textContent).toContain('coffee · 5 replicas')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('create')
    expect(editor.props.lockMode).toBe(true)
    expect(editor.props.title).toBe('Create HPA')
    const docs = documents()
    expect(docs).toHaveLength(1)
    expect(docs[0].apiVersion).toBe('autoscaling/v2')
    expect(docs[0].kind).toBe('HorizontalPodAutoscaler')
    expect(docs[0].metadata).toEqual({ name: 'coffee-hpa', namespace: 'prod' })
    expect(docs[0].spec.scaleTargetRef).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' })
    expect(docs[0].spec.minReplicas).toBe(1)
    expect(docs[0].spec.maxReplicas).toBe(10)
    expect(docs[0].spec.metrics).toEqual([{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 50 } } }])
    expect(docs[0].spec.behavior).toBeUndefined()
  })

  it('switching to a missing CRD shows install guidance instead of the form', async () => {
    await openDialog()
    await pickScheme('CronHPA')
    expect(document.body.textContent).toContain('Scheduled scaling needs the CronHPA controller, and this cluster does not serve the CronHorizontalPodAutoscaler CRD.')
    expect(document.body.textContent).toContain('In the ACK console open the cluster, go to Components and install ack-kubernetes-cronhpa-controller.')
    expect(document.body.textContent).toContain('Component missing')
    expect(document.getElementById('gw-auto-name')).toBeNull()
    expect(button('Review manifest')).toBeUndefined()
    await pickScheme('AHPA')
    expect(document.body.textContent).toContain('Predictive scaling needs the AHPA controller, and this cluster does not serve the AdvancedHorizontalPodAutoscaler CRD.')
    expect(document.body.textContent).toContain('AHPA also needs the application-intelligence ConfigMap pointing at your Prometheus instance and at least 7 days of collected history.')
    const pre = document.body.querySelector('pre')
    expect(pre?.textContent).toContain('name: application-intelligence')
    expect(pre?.textContent).toContain('namespace: kube-system')
    expect(pre?.textContent).toContain('prometheusUrl:')
    expect(button('Review manifest')).toBeUndefined()
    await click('Close')
    expect(document.body.textContent).not.toContain('Predictive scaling needs the AHPA controller')
  })

  it('builds CronHPA jobs from the guided schedule modes with 6-field cron', async () => {
    state.apiResources = [cronCRD]
    await openDialog()
    await pickScheme('CronHPA')
    expect(input('gw-auto-name').value).toBe('coffee-cronhpa')
    expect((ariaControl('Job name 1') as HTMLInputElement).value).toBe('scale-up')
    expect((ariaControl('Target replicas 1') as HTMLInputElement).value).toBe('5')
    expect((ariaControl('Schedule mode 1') as HTMLSelectElement).value).toBe('daily')
    expect(document.body.textContent).toContain('0 0 9 * * *')
    await setAria('Time 1', '18:30')
    expect(document.body.textContent).toContain('0 30 18 * * *')
    await setAria('Schedule mode 1', 'weekly')
    await setAria('Weekday 1', '5')
    expect(document.body.textContent).toContain('0 30 18 * * 5')
    await setAria('Schedule mode 1', 'hourly')
    await setAria('Minute 1', '15')
    expect(document.body.textContent).toContain('0 15 * * * *')
    await setAria('Schedule mode 1', 'custom')
    await setAria('Cron expression 1', '0 0 9 * *')
    expect(document.body.textContent).toContain('Cron expressions need 6 fields: seconds minutes hours day month weekday.')
    expect(button('Review manifest')).toBeUndefined()
    await setAria('Cron expression 1', '0 0 9 * * *')
    await act(async () => (ariaControl('Run once 1') as HTMLInputElement).click())
    await click('Review manifest')
    const docs = documents()
    expect(docs[0].apiVersion).toBe('autoscaling.alibabacloud.com/v1beta1')
    expect(docs[0].kind).toBe('CronHorizontalPodAutoscaler')
    expect(docs[0].spec.scaleTargetRef).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' })
    expect(docs[0].spec.jobs).toEqual([{ name: 'scale-up', schedule: '0 0 9 * * *', targetSize: 5, runOnce: true }])
    expect(docs[0].spec.excludeDates).toBeUndefined()
  })

  it('validates and writes excludeDates when enabled', async () => {
    state.apiResources = [cronCRD]
    await openDialog()
    await pickScheme('CronHPA')
    await check('Exclude dates')
    await click('Add exclude date')
    await setAria('Exclude date 1', '* * * 15 11')
    expect(document.body.textContent).toContain('Exclude dates need 6 cron fields such as "* * * 15 11 *".')
    expect(button('Review manifest')).toBeUndefined()
    await setAria('Exclude date 1', '* * * 15 11 *')
    await click('Review manifest')
    expect(documents()[0].spec.excludeDates).toEqual(['* * * 15 11 *'])
  })

  it('targets the existing HPA in compatibility mode when one scales the workload', async () => {
    state.apiResources = [cronCRD]
    state.hpas = [hpaOnCoffee()]
    await openDialog()
    await pickScheme('CronHPA')
    expect((ariaControl('Compatible HPA') as HTMLSelectElement).value).toBe('coffee-hpa')
    expect(document.body.textContent).toContain('The CronHPA targets the HorizontalPodAutoscaler so scheduled scaling and metric scaling cooperate instead of overwriting each other.')
    expect(document.body.textContent).toContain('Scheduled target replicas raise or lower the min and max bounds of the HPA.')
    await click('Review manifest')
    expect(documents()[0].spec.scaleTargetRef).toEqual({ apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', name: 'coffee-hpa' })
  })

  it('prefills an existing HPA and reviews it as an apply update', async () => {
    state.hpas = [hpaOnCoffee()]
    await openDialog()
    expect(input('gw-auto-name').value).toBe('coffee-hpa')
    expect(input('gw-auto-min').value).toBe('2')
    expect(input('gw-auto-max').value).toBe('20')
    expect((ariaControl('Utilization 1') as HTMLInputElement).value).toBe('80')
    expect(document.body.textContent).toContain('Reviewing updates this HorizontalPodAutoscaler.')
    await click('Review manifest')
    expect(editor.props.title).toBe('Update HPA')
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.lockMode).toBe(false)
    const doc = documents()[0]
    expect(doc.metadata.resourceVersion).toBeUndefined()
    expect(doc.metadata.uid).toBeUndefined()
    expect(doc.spec.maxReplicas).toBe(20)
    expect(doc.spec.metrics[0].resource.target.averageUtilization).toBe(80)
  })

  it('reviews a GVK-less list item as a manifest that still carries apiVersion/kind', async () => {
    // radar list 接口返回的存量对象不带 GVK，apply 通道要求 kind/apiVersion。
    const bare = hpaOnCoffee()
    delete bare.apiVersion
    delete bare.kind
    state.hpas = [bare]
    await openDialog()
    await click('Review manifest')
    const doc = documents()[0]
    expect(doc.apiVersion).toBe('autoscaling/v2')
    expect(doc.kind).toBe('HorizontalPodAutoscaler')
    expect(editor.props.initialMode).toBe('apply')
  })

  it('blocks guided edits of an HPA the form cannot express', async () => {
    const objectHpa = hpaOnCoffee()
    objectHpa.spec.metrics = [{ type: 'Object', object: { metric: { name: 'requests' }, target: { type: 'Value', value: '100' } } }]
    state.hpas = [objectHpa]
    await openDialog()
    expect(document.body.textContent).toContain('The existing HorizontalPodAutoscaler uses features this form cannot express. Edit its YAML instead.')
    expect(button('Review manifest')).toBeUndefined()
  })

  it('gates Prometheus preset metrics on the metrics adapter API', async () => {
    await openDialog()
    await setAria('Preset metric', '0')
    expect((ariaControl('Metric type 2') as HTMLSelectElement).value).toBe('Pods')
    expect((ariaControl('Metric name 2') as HTMLInputElement).value).toBe('http_requests_per_second')
    expect((ariaControl('Target value 2') as HTMLInputElement).value).toBe('100')
    expect(document.body.textContent).toContain('The metrics adapter API is not registered in this cluster, so Prometheus metrics cannot be served yet.')
    expect(document.body.textContent).toContain('Prometheus metrics need the ack-alibaba-cloud-metrics-adapter component. Install it or use resource metrics.')
    expect(button('Review manifest')).toBeUndefined()
    await act(async () => (ariaControl('Remove metric 2') as HTMLButtonElement).click())
    expect(button('Review manifest')).toBeTruthy()
    // 装上 adapter（聚合 API 已注册）后同一预设可审查提交。
    await act(async () => root.unmount())
    root = createRoot(container)
    state.apiResources = [promAPI]
    await openDialog()
    await setAria('Preset metric', '0')
    await click('Review manifest')
    expect(documents()[0].spec.metrics[1]).toEqual({ type: 'Pods', pods: { metric: { name: 'http_requests_per_second' }, target: { type: 'AverageValue', averageValue: '100' } } })
  })

  it('builds External metrics with matchLabels and a Value target', async () => {
    state.apiResources = [promAPI]
    await openDialog()
    await setAria('Metric type 1', 'External')
    await setAria('Metric name 1', 'http_requests_per_second')
    await setAria('Target type 1', 'Value')
    await setAria('Target value 1', '500m')
    await click('Add')
    await setAria('Metric 1 label key 1', 'service')
    await setAria('Metric 1 label value 1', 'coffee')
    await click('Review manifest')
    expect(documents()[0].spec.metrics).toEqual([{
      type: 'External',
      external: { metric: { name: 'http_requests_per_second', selector: { matchLabels: { service: 'coffee' } } }, target: { type: 'Value', value: '500m' } },
    }])
  })

  it('writes the fast scale-up behavior preset only when enabled', async () => {
    await openDialog()
    await check('Tune scaling behavior')
    await setAria('Behavior preset', 'fastUp')
    expect((ariaControl('Scale-up stabilization window') as HTMLInputElement).value).toBe('0')
    expect((ariaControl('Scale-up policy type 1') as HTMLSelectElement).value).toBe('Percent')
    expect((ariaControl('Scale-up policy value 1') as HTMLInputElement).value).toBe('900')
    expect((ariaControl('Scale-up policy period 1') as HTMLInputElement).value).toBe('15')
    await click('Review manifest')
    const behavior = documents()[0].spec.behavior
    expect(behavior.scaleUp).toEqual({ stabilizationWindowSeconds: 0, selectPolicy: 'Max', policies: [{ type: 'Percent', value: 900, periodSeconds: 15 }] })
    expect(behavior.scaleDown.stabilizationWindowSeconds).toBe(300)
  })

  it('defaults AHPA to observer, warns about the HPA conflict and stays Deployment-only', async () => {
    state.apiResources = [ahpaCRD]
    state.hpas = [hpaOnCoffee()]
    await openDialog()
    await pickScheme('AHPA')
    expect(input('gw-auto-name').value).toBe('coffee-ahpa')
    expect((ariaControl('Scaling strategy') as HTMLSelectElement).value).toBe('observer')
    expect(input('gw-ahpa-quantile').value).toBe('99')
    expect(input('gw-ahpa-forward').value).toBe('180')
    expect(input('gw-ahpa-stabilization').value).toBe('300')
    expect(document.body.textContent).toContain('An HPA already scales this workload and running AHPA in auto mode at the same time can fight over replicas.')
    await click('Review manifest')
    const doc = documents()[0]
    expect(doc.apiVersion).toBe('autoscaling.alibabacloud.com/v1beta1')
    expect(doc.kind).toBe('AdvancedHorizontalPodAutoscaler')
    expect(doc.spec.scaleStrategy).toBe('observer')
    expect(doc.spec.prediction).toEqual({ quantile: 99, scaleUpForward: 180 })
    expect(doc.spec.stabilizationWindowSeconds).toBe(300)
    expect(doc.spec.metrics).toEqual([{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 40 } } }])
    expect(doc.spec.instanceBounds).toBeUndefined()
    // StatefulSet 上 AHPA 卡片禁用（官方仅支持 Deployment）。
    await act(async () => root.unmount())
    root = createRoot(container)
    await openDialog(statefulSet)
    expect((ariaControl('AHPA') as HTMLButtonElement).disabled).toBe(true)
    expect(document.body.textContent).toContain('Deployment only')
  })

  it('writes AHPA instanceBounds when the time windows are enabled', async () => {
    state.apiResources = [ahpaCRD]
    await openDialog()
    await pickScheme('AHPA')
    await check('Time-based instance bounds')
    await click('Add bounds row')
    expect((ariaControl('Bounds cron 1') as HTMLInputElement).value).toBe('* 0-8 ? * MON-FRI')
    await setAria('Bounds minimum 1', '2')
    await click('Review manifest')
    expect(documents()[0].spec.instanceBounds).toEqual([{ bounds: [{ cron: '* 0-8 ? * MON-FRI', minReplicas: 2, maxReplicas: 10 }] }])
  })

  it('warns when a CronHPA targets the workload directly alongside the HPA', async () => {
    state.apiResources = [cronCRD]
    state.cronhpas = [{
      apiVersion: 'autoscaling.alibabacloud.com/v1beta1', kind: 'CronHorizontalPodAutoscaler',
      metadata: { name: 'coffee-cronhpa', namespace: 'prod' },
      spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' }, jobs: [{ name: 'scale-up', schedule: '0 0 9 * * *', targetSize: 5 }] },
    }]
    await openDialog()
    // 存量只有直接指向的 CronHPA 时默认落在 CronHPA 方案，切回 HPA 看冲突提示。
    await pickScheme('HPA')
    expect(document.body.textContent).toContain('A CronHPA targets this workload directly and may overwrite the replicas set by this HPA.')
    // 切到 CronHPA 方案时识别为存量更新（兼容探测认直接指向）。
    await pickScheme('CronHPA')
    expect(document.body.textContent).toContain('Reviewing updates this CronHorizontalPodAutoscaler.')
    await click('Review manifest')
    expect(editor.props.title).toBe('Update CronHPA')
    expect(editor.props.initialMode).toBe('apply')
  })

  it('blocks a name already used by another autoscaler of the same kind', async () => {
    const other = hpaOnCoffee('other-hpa')
    other.spec.scaleTargetRef.name = 'tea'
    state.hpas = [other]
    await openDialog()
    await type('gw-auto-name', 'other-hpa')
    expect(document.body.textContent).toContain('This name is already used by another HorizontalPodAutoscaler.')
    expect(button('Review manifest')).toBeUndefined()
  })

  it('keeps the edited YAML draft on back and asks before replacing it', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => editor.props.onBack('kind: edited'))
    expect(input('gw-auto-name').value).toBe('coffee-hpa')
    // 表单未变：重审查直接回到手改草稿。
    await click('Review manifest')
    expect(editor.props.initialYaml).toBe('kind: edited')
    await act(async () => editor.props.onBack('kind: edited'))
    await type('gw-auto-name', 'coffee-hpa-2')
    await click('Review manifest')
    expect(document.body.textContent).toContain('Replace the current manifest?')
    await click('Keep editing setup')
    expect(input('gw-auto-name').value).toBe('coffee-hpa-2')
    await click('Review manifest')
    await click('Replace manifest')
    expect(editor.props.initialYaml).toContain('name: coffee-hpa-2')
    expect(editor.props.initialYaml).not.toContain('kind: edited')
  })

  it('navigates to the created autoscaler resource after submit', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => editor.props.onCreated({ name: 'coffee-hpa', namespace: 'prod' }))
    expect(opened).toEqual([{ kind: 'horizontalpodautoscalers', namespace: 'prod', name: 'coffee-hpa', group: 'autoscaling' }])
    expect(document.body.querySelector('[data-testid="yaml-editor"]')).toBeNull()
  })

  it('opens on the existing CronHPA scheme and prefills its configuration', async () => {
    state.apiResources = [cronCRD]
    state.cronhpas = [{
      apiVersion: 'autoscaling.alibabacloud.com/v1beta1', kind: 'CronHorizontalPodAutoscaler',
      metadata: { name: 'coffee-cronhpa', namespace: 'prod' },
      spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' }, jobs: [{ name: 'scale-up', schedule: '0 0 18 * * *', targetSize: 7 }] },
    }]
    await openDialog()
    expect((ariaControl('CronHPA') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
    expect(input('gw-auto-name').value).toBe('coffee-cronhpa')
    expect((ariaControl('Target replicas 1') as HTMLInputElement).value).toBe('7')
    expect(document.body.textContent).toContain('0 0 18 * * *')
    expect(document.body.textContent).toContain('Configured')
    expect(document.body.textContent).toContain('Reviewing updates this CronHorizontalPodAutoscaler.')
  })

  it('opens on the existing AHPA scheme and prefills its configuration', async () => {
    state.apiResources = [ahpaCRD]
    state.ahpas = [{
      apiVersion: 'autoscaling.alibabacloud.com/v1beta1', kind: 'AdvancedHorizontalPodAutoscaler',
      metadata: { name: 'coffee-ahpa', namespace: 'prod' },
      spec: {
        scaleStrategy: 'observer', scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' },
        minReplicas: 2, maxReplicas: 8,
        metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 40 } } }],
        prediction: { quantile: 95, scaleUpForward: 120 },
      },
    }]
    await openDialog()
    expect((ariaControl('AHPA') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
    expect(input('gw-auto-name').value).toBe('coffee-ahpa')
    expect(input('gw-auto-min').value).toBe('2')
    expect(input('gw-auto-max').value).toBe('8')
    expect(input('gw-ahpa-quantile').value).toBe('95')
    expect(input('gw-ahpa-forward').value).toBe('120')
    expect(document.body.textContent).toContain('Reviewing updates this AdvancedHorizontalPodAutoscaler.')
  })

  it('deletes the existing HPA through the native delete channel after confirmation', async () => {
    state.hpas = [hpaOnCoffee()]
    await openDialog()
    expect(document.body.textContent).toContain('Existing configuration')
    await act(async () => (ariaControl('Delete HPA') as HTMLButtonElement).click())
    expect(document.body.textContent).toContain('Delete HPA?')
    expect(document.body.textContent).toContain('HorizontalPodAutoscaler · prod/coffee-hpa')
    expect(state.deletes).toHaveLength(0)
    await click('Delete')
    expect(state.deletes).toEqual([{ kind: 'horizontalpodautoscalers', group: 'autoscaling', namespace: 'prod', name: 'coffee-hpa', uid: 'u', resourceVersion: '42' }])
    expect(document.body.textContent).not.toContain('Delete HPA?')
  })

  it('deletes the existing CronHPA without a separate cleanup opt-in', async () => {
    state.apiResources = [cronCRD]
    state.cronhpas = [{
      apiVersion: 'autoscaling.alibabacloud.com/v1beta1', kind: 'CronHorizontalPodAutoscaler',
      metadata: { name: 'coffee-cronhpa', namespace: 'prod', uid: 'cu', resourceVersion: '7' },
      spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' }, jobs: [{ name: 'scale-up', schedule: '0 0 9 * * *', targetSize: 5 }] },
    }]
    await openDialog()
    await act(async () => (ariaControl('Delete CronHPA') as HTMLButtonElement).click())
    expect(document.body.textContent).toContain('Delete CronHPA?')
    expect(document.body.textContent).toContain('automatically clears any leftover ownership')
    expect(document.body.querySelector('input[type="checkbox"]')).toBeNull()
    await click('Delete')
    expect(state.deletes).toEqual([{ kind: 'cronhorizontalpodautoscalers', group: 'autoscaling.alibabacloud.com', namespace: 'prod', name: 'coffee-cronhpa', uid: 'cu', resourceVersion: '7' }])
  })

  it('warns about the compatible CronHPA when deleting its target HPA', async () => {
    state.apiResources = [cronCRD]
    state.hpas = [hpaOnCoffee()]
    state.cronhpas = [{
      apiVersion: 'autoscaling.alibabacloud.com/v1beta1', kind: 'CronHorizontalPodAutoscaler',
      metadata: { name: 'coffee-cronhpa', namespace: 'prod' },
      spec: { scaleTargetRef: { apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', name: 'coffee-hpa' }, jobs: [{ name: 'scale-up', schedule: '0 0 9 * * *', targetSize: 5 }] },
    }]
    await openDialog()
    await act(async () => (ariaControl('Delete HPA') as HTMLButtonElement).click())
    expect(document.body.textContent).toContain('A CronHPA targets this HPA. Delete or repoint that CronHPA too, otherwise its scheduled jobs stop working.')
  })

  it('still offers deletion for an autoscaler the form cannot express', async () => {
    const objectHpa = hpaOnCoffee()
    objectHpa.spec.metrics = [{ type: 'Object', object: { metric: { name: 'requests' }, target: { type: 'Value', value: '100' } } }]
    state.hpas = [objectHpa]
    await openDialog()
    expect(button('Review manifest')).toBeUndefined()
    await act(async () => (ariaControl('Delete HPA') as HTMLButtonElement).click())
    await click('Delete')
    expect(state.deletes[0].name).toBe('coffee-hpa')
  })

  it('keeps the confirmation open with the error when delete fails', async () => {
    state.hpas = [hpaOnCoffee()]
    state.deleteFailure = 'forbidden by RBAC'
    await openDialog()
    await act(async () => (ariaControl('Delete HPA') as HTMLButtonElement).click())
    await click('Delete')
    expect(document.body.textContent).toContain('Delete HPA?')
    expect(document.body.textContent).toContain('forbidden by RBAC')
  })

  it('keeps the confirmation open when the deletion outcome is unknown', async () => {
    state.hpas = [hpaOnCoffee()]
    state.deleteOutcome = { outcomeUnknown: true, observationError: 'connection reset' }
    await openDialog()
    await act(async () => (ariaControl('Delete HPA') as HTMLButtonElement).click())
    await click('Delete')
    expect(document.body.textContent).toContain('Delete HPA?')
    expect(document.body.textContent).toContain('connection reset')
  })
})