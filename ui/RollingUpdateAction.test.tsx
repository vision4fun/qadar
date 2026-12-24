// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RollingUpdateAction } from './RollingUpdateAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// 上游接线（列表查询 / CRD 发现 / 共享审查对话框 / 变更钩子）打桩，捕获向导
// 交出的内容与编排调用序列。convert 模式走基础 k8s-ui CreateResourceDialog
// （自定义 onApply），update 模式走 host 包装版，分别捕获。
const state = vi.hoisted(() => ({
  rollouts: [] as any[], apiResources: [] as any[], deployments: [] as any[], replicaSets: [] as any[],
  calls: [] as any[], updateError: null as any, removeError: null as any,
  applyError: null as any, applyErrorOnce: false,
}))
const editor: { props: any } = { props: null }
const convertEditor: { props: any } = { props: null }
vi.mock('@radar-web/api/client', () => ({
  useResources: (kind: string) => ({ data: kind === 'rollouts' ? state.rollouts : kind === 'deployments' ? state.deployments : [], isError: false }),
  useApplyResource: () => ({
    isPending: false,
    mutateAsync: async (args: any) => {
      state.calls.push(['apply', args])
      const parsed = yaml.parse(args.yaml)
      // 模拟 Argo：探针 Rollout 建立后出现带 rollouts-pod-template-hash 的 0 副本 RS。
      if (parsed?.metadata?.name === 'coffee-hashprobe') {
        state.replicaSets = [...state.replicaSets, {
          apiVersion: 'apps/v1', kind: 'ReplicaSet',
          metadata: { name: 'coffee-hashprobe-h9', namespace: 'prod', labels: { app: 'coffee', 'rollouts-pod-template-hash': 'h9' } },
          spec: { replicas: 0 },
        }]
        return [{ kind: 'Rollout', name: 'coffee-hashprobe', namespace: 'prod', created: true }]
      }
      if (state.applyError) {
        const error = state.applyError
        if (state.applyErrorOnce) { state.applyError = null; state.applyErrorOnce = false }
        throw error
      }
      return [{ kind: 'Rollout', name: 'coffee', namespace: 'prod', created: true }]
    },
  }),
  useUpdateResource: () => ({
    mutateAsync: async (args: any) => {
      state.calls.push(['update', args])
      if (state.updateError && args.kind === 'deployments') throw state.updateError
      return { ...deployment, metadata: { ...deployment.metadata, uid: 'u1', finalizers: ['orphan'] } }
    },
  }),
  useDeleteResource: () => ({
    mutateAsync: async (args: any) => {
      state.calls.push(['remove', args])
      if (state.removeError) throw state.removeError
      // 模拟删除后 Deployment 消失：编排会轮询等它消失再建 Rollout。
      if (args.kind === 'deployments') state.deployments = state.deployments.filter((d: any) => d?.metadata?.name !== args.name)
      if (args.kind === 'rollouts' && args.name === 'coffee-hashprobe') state.replicaSets = state.replicaSets.filter((r: any) => !String(r?.metadata?.name ?? '').startsWith('coffee-hashprobe-'))
      return {}
    },
  }),
  usePreviewResources: () => ({ isPending: false, error: null, mutateAsync: async (args: any) => { state.calls.push(['preview', args]); return { documents: [], nonAtomic: false, context: 'demo' } } }),
  fetchResourceList: async (kind: string) => ({ items: kind === 'replicasets' ? state.replicaSets : state.deployments }),
  fetchYamlSchemas: async () => ({}),
}))
vi.mock('@radar-web/api/apiResources', () => ({
  useAPIResources: () => ({ data: state.apiResources }),
}))
vi.mock('@radar-web/context/ConnectionContext', () => ({
  useConnection: () => ({ connection: { context: 'demo' } }),
}))
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useCapabilitiesContext: () => ({ features: { yamlReview: true, yamlSchemas: false } }),
}))
vi.mock('@radar-web/components/shared/CreateResourceDialog', () => ({
  CreateResourceDialog: (props: any) => {
    editor.props = props
    return <pre data-testid="yaml-editor">{props.initialYaml}</pre>
  },
}))
vi.mock('@skyhook-io/k8s-ui', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    CreateResourceDialog: (props: any) => {
      convertEditor.props = props
      return <pre data-testid="convert-editor">{props.initialYaml}</pre>
    },
  }
})

const deployment = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'coffee', namespace: 'prod' },
  spec: {
    replicas: 5,
    selector: { matchLabels: { app: 'coffee' } },
    template: { metadata: { labels: { app: 'coffee' } }, spec: { containers: [{ name: 'coffee', image: 'coffee:v2' }] } },
  },
}
const rolloutsCRD = { group: 'argoproj.io', name: 'rollouts', kind: 'Rollout' }
const existingRollout = {
  apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
  metadata: { name: 'coffee-rollout', namespace: 'prod', resourceVersion: '42', uid: 'u' },
  spec: {
    replicas: 5,
    workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' },
    strategy: {
      canary: {
        steps: [{ setWeight: 25 }, { pause: {} }, { setWeight: 75 }, { pause: {} }],
        trafficRouting: { alb: { ingress: 'coffee-ingress' } },
      },
    },
  },
  status: { phase: 'Progressing' },
}
const inlineRollout = (): any => {
  const out: any = structuredClone(existingRollout)
  delete out.spec.workloadRef
  out.spec.template = structuredClone(deployment.spec.template)
  return out
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: { kind: string; namespace: string; name: string; group?: string }[]

beforeEach(() => {
  editor.props = null
  convertEditor.props = null
  state.rollouts = []
  state.deployments = []
  state.replicaSets = [{
    apiVersion: 'apps/v1', kind: 'ReplicaSet',
    metadata: { name: 'coffee-abc', namespace: 'prod', labels: { app: 'coffee', 'pod-template-hash': 'abc' } },
    spec: { replicas: 5, template: deployment.spec.template },
  }]
  state.apiResources = [rolloutsCRD]
  state.calls = []
  state.updateError = null
  state.removeError = null
  state.applyError = null
  state.applyErrorOnce = false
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
    root.render(<RollingUpdateAction data={data} namespace="prod" name={data?.metadata?.name ?? 'coffee'} onOpenResource={(r) => opened.push(r)} />)
  })
}

async function openDialog(data: any = deployment) {
  await render(data)
  await act(async () => (container.querySelector('[aria-label="Rolling update"]') as HTMLButtonElement).click())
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

const documents = (props: any = editor.props): any[] => yaml.parseAllDocuments(props.initialYaml).map((d) => d.toJS())

describe('RollingUpdateAction', () => {
  it('shows the entry for every live apps/v1 Deployment, with or without the Rollout CRD', async () => {
    await render({ metadata: { name: 'coffee', namespace: 'prod' } })
    expect(container.querySelector('[aria-label="Rolling update"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render({ ...deployment, metadata: { ...deployment.metadata, deletionTimestamp: 'now' } })
    expect(container.querySelector('[aria-label="Rolling update"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    state.apiResources = []
    await render()
    expect(container.querySelector('[aria-label="Rolling update"]')).toBeTruthy()
    await act(async () => root.unmount())
    root = createRoot(container)
    state.apiResources = [rolloutsCRD]
    await render()
    expect(container.querySelector('[aria-label="Rolling update"]')).toBeTruthy()
  })

  it('without the CRD the button opens an install notice instead of the wizard', async () => {
    state.apiResources = []
    await openDialog()
    expect(document.body.textContent).toContain('Batched rolling updates need Argo Rollouts, and this cluster does not serve the Rollout CRD.')
    expect(document.body.textContent).toContain('Ask your cluster administrator to install the Argo Rollouts controller, then reopen this dialog.')
    expect(document.body.textContent).toContain('kubectl apply -n argo-rollouts -f https://github.com/argoproj/argo-rollouts/releases/latest/download/install.yaml')
    expect(document.getElementById('gw-rolling-name')).toBeNull()
    expect(button('Review manifest')).toBeUndefined()
    await click('Close')
    expect(document.body.textContent).not.toContain('Batched rolling updates need Argo Rollouts')
  })

  it('converts the Deployment in place with default manual batches', async () => {
    await openDialog()
    // 转换模式名字锁定为 Deployment 名，无名称输入框、无模式切换。
    expect(document.getElementById('gw-rolling-name')).toBeNull()
    expect(document.body.querySelector('[aria-label="Rolling update mode"]')).toBeNull()
    expect(document.body.textContent).toContain('Same name as the Deployment; the workload kind changes to Rollout.')
    expect((ariaControl('Batch weight 1') as HTMLInputElement).value).toBe('20')
    expect((ariaControl('Batch weight 2') as HTMLInputElement).value).toBe('50')
    expect((ariaControl('Batch weight 3') as HTMLInputElement).value).toBe('80')
    expect((ariaControl('Pause policy') as HTMLSelectElement).value).toBe('manual')
    expect(document.body.textContent).toContain('coffee · 5 replicas')
    expect(document.body.textContent).toContain('≈ 1 of 5 Pods')
    expect(document.body.textContent).toContain('Batch 1: 20% · pause until promoted')
    expect(document.body.textContent).toContain('The Deployment becomes a Rollout with the same name, selector and Pod template; running Pods are adopted, not restarted.')
    expect(document.body.textContent).toContain('Batches apply to your next change; the conversion itself does not roll the Pods.')
    await click('Review manifest')
    expect(convertEditor.props.initialMode).toBe('create')
    expect(convertEditor.props.lockMode).toBe(true)
    expect(convertEditor.props.title).toBe('Convert to in-place Rollout')
    expect(convertEditor.props.initialYaml).not.toContain('*id')
    const docs = documents(convertEditor.props)
    expect(docs).toHaveLength(1)
    expect(docs[0].apiVersion).toBe('argoproj.io/v1alpha1')
    expect(docs[0].kind).toBe('Rollout')
    expect(docs[0].metadata.name).toBe('coffee')
    expect(docs[0].metadata.namespace).toBe('prod')
    expect(docs[0].spec.replicas).toBe(5)
    expect(docs[0].spec.selector).toEqual({ matchLabels: { app: 'coffee' } })
    // 模板原样克隆（pod-template-hash 一致 → 认领现有 RS，零重启）。
    expect(docs[0].spec.template).toEqual(deployment.spec.template)
    expect(docs[0].spec.workloadRef).toBeUndefined()
    expect(docs[0].status).toBeUndefined()
    expect(docs[0].spec.strategy.canary.steps).toEqual([
      { setWeight: 20 }, { pause: {} }, { setWeight: 50 }, { pause: {} }, { setWeight: 80 }, { pause: {} },
    ])
  })

  it('adds and removes batches and gates review on strictly increasing weights', async () => {
    await openDialog()
    await click('Add batch')
    expect((ariaControl('Batch weight 4') as HTMLInputElement).value).toBe('90')
    await act(async () => (ariaControl('Remove batch 4') as HTMLButtonElement).click())
    expect(document.body.querySelector('[aria-label="Batch weight 4"]')).toBeNull()
    await setAria('Batch weight 2', '10')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('Batch weights must increase from batch to batch.')
    await setAria('Batch weight 2', '150')
    expect(document.body.textContent).toContain('Batch weights must be whole numbers between 1 and 100.')
    await setAria('Batch weight 2', '50')
    expect(button('Review manifest')).toBeTruthy()
    await act(async () => (ariaControl('Remove batch 1') as HTMLButtonElement).click())
    await act(async () => (ariaControl('Remove batch 1') as HTMLButtonElement).click())
    await act(async () => (ariaControl('Remove batch 1') as HTMLButtonElement).click())
    expect(document.body.textContent).toContain('Add at least one batch.')
    expect(button('Review manifest')).toBeUndefined()
  })

  it('timed pauses write a duration on every batch and validate the seconds', async () => {
    await openDialog()
    await setAria('Pause policy', 'timed')
    expect(input('gw-rolling-pause-seconds').value).toBe('60')
    expect(document.body.textContent).toContain('Batch 1: 20% · pause 60s')
    expect(document.body.textContent).toContain('Timed pauses advance on their own; only manual pauses wait for a person.')
    await type('gw-rolling-pause-seconds', '0')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('Enter a pause of at least 1 second.')
    await type('gw-rolling-pause-seconds', '45')
    await click('Review manifest')
    expect(documents(convertEditor.props)[0].spec.strategy.canary.steps).toEqual([
      { setWeight: 20 }, { pause: { duration: '45s' } },
      { setWeight: 50 }, { pause: { duration: '45s' } },
      { setWeight: 80 }, { pause: { duration: '45s' } },
    ])
  })

  it('pre-fills from the referencing Rollout and switches between convert and update', async () => {
    state.rollouts = [existingRollout]
    await openDialog()
    expect((ariaControl('Rolling update mode') as HTMLSelectElement).value).toBe('convert')
    expect((ariaControl('Batch weight 1') as HTMLInputElement).value).toBe('25')
    expect((ariaControl('Batch weight 2') as HTMLInputElement).value).toBe('75')
    expect(document.body.querySelector('[aria-label="Batch weight 3"]')).toBeNull()
    expect(document.body.textContent).toContain('The referencing Rollout "coffee-rollout" is removed after the conversion.')
    await click('Review manifest')
    const converted = documents(convertEditor.props)
    expect(converted[0].metadata.name).toBe('coffee')
    expect(converted[0].spec.replicas).toBe(5)
    expect(converted[0].spec.template).toEqual(deployment.spec.template)
    expect(converted[0].spec.workloadRef).toBeUndefined()
    expect(converted[0].spec.strategy.canary.trafficRouting).toEqual({ alb: { ingress: 'coffee-ingress' } })
    await act(async () => convertEditor.props.onBack(convertEditor.props.initialYaml))
    await setAria('Rolling update mode', 'update')
    expect(input('gw-rolling-name').value).toBe('coffee-rollout')
    expect(document.body.textContent).toContain('Reviewing replaces the canary steps of this Rollout; other canary settings are kept.')
    await setAria('Batch weight 2', '90')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.lockMode).toBe(false)
    const docs = documents()
    expect(docs).toHaveLength(1)
    expect(docs[0].metadata.name).toBe('coffee-rollout')
    expect(docs[0].metadata.resourceVersion).toBeUndefined()
    expect(docs[0].status).toBeUndefined()
    expect(docs[0].spec.strategy.canary.steps).toEqual([
      { setWeight: 25 }, { pause: {} }, { setWeight: 90 }, { pause: {} },
    ])
    expect(docs[0].spec.strategy.canary.trafficRouting).toEqual({ alb: { ingress: 'coffee-ingress' } })
  })

  it('defers to YAML in update mode when steps are unsupported; conversion stays available', async () => {
    state.rollouts = [{
      ...existingRollout,
      spec: {
        ...existingRollout.spec,
        strategy: { canary: { steps: [{ setWeight: 25 }, { analysis: { templates: [{ templateName: 'success-rate' }] } }] } },
      },
    }]
    await openDialog()
    // 转换用表单批次重建，不受引用型 steps 表达力限制。
    expect(button('Review manifest')).toBeTruthy()
    expect((ariaControl('Batch weight 1') as HTMLInputElement).value).toBe('20')
    await setAria('Rolling update mode', 'update')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('The existing canary steps use features this form cannot express. Edit the YAML of the Rollout instead.')
  })

  it('rejects a converted name already used by another Rollout', async () => {
    state.rollouts = [{ metadata: { name: 'coffee', namespace: 'prod' }, spec: {} }]
    await openDialog()
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('This name is already used by another Rollout.')
  })

  it('rejects an update name already used by another Rollout', async () => {
    state.rollouts = [existingRollout, { metadata: { name: 'tea-rollout', namespace: 'prod' }, spec: {} }]
    await openDialog()
    await setAria('Rolling update mode', 'update')
    await type('gw-rolling-name', 'tea-rollout')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('This name is already used by another Rollout.')
    await type('gw-rolling-name', 'coffee-rollout')
    expect(button('Review manifest')).toBeTruthy()
  })

  it('keeps an edited YAML draft when returning to setup unchanged', async () => {
    await openDialog()
    await click('Review manifest')
    const edited = `${convertEditor.props.initialYaml}# hand-edited\n`
    await act(async () => convertEditor.props.onBack(edited))
    expect(document.body.textContent).toContain('Release preview')
    await click('Review manifest')
    expect(convertEditor.props.initialYaml).toBe(edited)
  })

  it('asks before rebuilding when the setup changed after a YAML edit', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => convertEditor.props.onBack(`${convertEditor.props.initialYaml}# hand-edited\n`))
    await setAria('Batch weight 1', '30')
    await click('Review manifest')
    expect(document.body.textContent).toContain('Replace the current manifest?')
    await click('Keep editing setup')
    expect(document.body.textContent).toContain('Release preview')
    await click('Review manifest')
    await click('Replace manifest')
    expect(documents(convertEditor.props)[0].spec.strategy.canary.steps[0]).toEqual({ setWeight: 30 })
  })

  it('opens the written Rollout through the host callback', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => convertEditor.props.onCreated({ kind: 'Rollout', namespace: 'prod', name: 'coffee', created: true }))
    expect(opened).toEqual([{ kind: 'rollouts', namespace: 'prod', name: 'coffee', group: 'argoproj.io' }])
    expect(document.body.textContent).not.toContain('Release preview')
  })

  it('hides the entry for StatefulSets and unresolved workloadRefs, shows it for inline Rollouts', async () => {
    await render({ ...deployment, kind: 'StatefulSet' })
    expect(container.querySelector('[aria-label="Rolling update"]')).toBeNull()
    await render(inlineRollout())
    expect(container.querySelector('[aria-label="Rolling update"]')).toBeTruthy()
    await render(existingRollout)
    expect(container.querySelector('[aria-label="Rolling update"]')).toBeNull()
    state.deployments = [deployment]
    await render(existingRollout)
    expect(container.querySelector('[aria-label="Rolling update"]')).toBeTruthy()
  })

  it('edits the referencing Rollout itself from its own detail page, keeping workloadRef and traffic routing', async () => {
    state.deployments = [deployment]
    await openDialog(existingRollout)
    expect((ariaControl('Rolling update mode') as HTMLSelectElement).value).toBe('update')
    expect(input('gw-rolling-name').value).toBe('coffee-rollout')
    expect((ariaControl('Batch weight 1') as HTMLInputElement).value).toBe('25')
    expect((ariaControl('Batch weight 2') as HTMLInputElement).value).toBe('75')
    expect(document.body.textContent).toContain('coffee · 5 replicas')
    expect(document.body.textContent).toContain('Reviewing replaces the canary steps of this Rollout; other canary settings are kept.')
    await setAria('Batch weight 2', '90')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    const docs = documents()
    expect(docs).toHaveLength(1)
    expect(docs[0].metadata.name).toBe('coffee-rollout')
    expect(docs[0].spec.workloadRef).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee', scaleDown: 'progressively' })
    expect(docs[0].spec.strategy.canary.steps).toEqual([
      { setWeight: 25 }, { pause: {} }, { setWeight: 90 }, { pause: {} },
    ])
    expect(docs[0].spec.strategy.canary.trafficRouting).toEqual({ alb: { ingress: 'coffee-ingress' } })
    expect(docs[0].status).toBeUndefined()
  })

  it('edits an inline Rollout’s steps without offering conversion', async () => {
    await openDialog(inlineRollout())
    expect(document.body.querySelector('[aria-label="Rolling update mode"]')).toBeNull()
    expect(input('gw-rolling-name').value).toBe('coffee-rollout')
    expect(document.body.textContent).toContain('Only the canary steps change; everything else in this Rollout is kept.')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    const docs = documents()
    expect(docs[0].metadata.name).toBe('coffee-rollout')
    expect(docs[0].spec.template).toEqual(deployment.spec.template)
    expect(docs[0].spec.workloadRef).toBeUndefined()
    expect(docs[0].spec.strategy.canary.trafficRouting).toEqual({ alb: { ingress: 'coffee-ingress' } })
  })

  it('runs the conversion orchestration on apply and removes the referencing Rollout', async () => {
    state.deployments = [{ ...deployment, status: { readyReplicas: 5 } }]
    await openDialog(existingRollout)
    await setAria('Rolling update mode', 'convert')
    await click('Review manifest')
    await act(async () => {
      await convertEditor.props.onApply({ yaml: convertEditor.props.initialYaml, mode: 'create', dryRun: false, force: false })
    })
    expect(state.calls.map((c) => c[0])).toEqual(['apply', 'remove', 'update', 'update', 'remove', 'apply', 'remove'])
    // 0/1 探针 create/delete；2 补 RS 标签（先于破坏性删除）；3 finalizer PUT；4 删 Deployment；5 建 Rollout；6 删引用型。
    expect(yaml.parse(state.calls[0][1].yaml).metadata.name).toBe('coffee-hashprobe')
    expect(state.calls[2][1].kind).toBe('replicasets')
    expect(yaml.parse(state.calls[2][1].yaml).metadata.labels['rollouts-pod-template-hash']).toBe('h9')
    const put = yaml.parse(state.calls[3][1].yaml)
    expect(put.metadata.finalizers).toEqual(['orphan'])
    expect(put.kind).toBe('Deployment')
    expect(state.calls[4][1]).toMatchObject({ kind: 'deployments', group: 'apps', namespace: 'prod', name: 'coffee', uid: 'u1' })
    expect(state.calls[5][1].mode).toBe('create')
    expect(state.calls[6][1]).toMatchObject({ kind: 'rollouts', group: 'argoproj.io', namespace: 'prod', name: 'coffee-rollout', uid: 'u' })
  })

  it('dry-run only previews the Rollout manifest without touching the Deployment', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => {
      await convertEditor.props.onApply({ yaml: convertEditor.props.initialYaml, mode: 'create', dryRun: true, force: false })
    })
    expect(state.calls.map((c) => c[0])).toEqual(['apply'])
    expect(state.calls[0][1].dryRun).toBe(true)
  })

  it('falls back to apply when the converted Rollout already exists (retry)', async () => {
    state.updateError = new Error('deployments.apps "coffee" not found')
    state.applyError = new Error('rollouts.argoproj.io "coffee" already exists')
    state.applyErrorOnce = true
    await openDialog()
    await click('Review manifest')
    await act(async () => {
      await convertEditor.props.onApply({ yaml: convertEditor.props.initialYaml, mode: 'create', dryRun: false, force: false })
    })
    // Deployment 已不在（404 跳过）→ create 撞名 → 退化 apply；探针不受 applyError 影响。
    expect(state.calls.filter((c) => c[0] !== 'list').map((c) => [c[0], c[1].mode ?? c[1].kind])).toEqual([
      ['apply', 'create'], ['remove', 'rollouts'], ['update', 'replicasets'], ['update', 'deployments'], ['apply', 'create'], ['apply', 'apply'],
    ])
  })
})