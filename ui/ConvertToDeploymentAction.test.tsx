// @vitest-environment jsdom
// 反向转换入口组件测试：上游接线（列表查询 / 共享审查对话框 / 变更钩子）打桩，
// 捕获对话框交出的内容与编排调用序列。提交走基础 k8s-ui CreateResourceDialog
// （自定义 onApply），与正向 RollingUpdateAction 的测试哲学一致。
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConvertToDeploymentAction } from './ConvertToDeploymentAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const state = vi.hoisted(() => ({
  rollouts: [] as any[], deployments: [] as any[], replicaSets: [] as any[],
  calls: [] as any[], updateError: null as any, removeError: null as any,
  applyError: null as any, applyErrorOnce: false,
}))
const convertEditor: { props: any } = { props: null }
vi.mock('@radar-web/api/client', () => ({
  useApplyResource: () => ({
    isPending: false,
    mutateAsync: async (args: any) => {
      state.calls.push(['apply', args])
      const parsed = yaml.parse(args.yaml)
      // 模拟 Deployment 控制器：探针 Deployment 建立后出现带 pod-template-hash 的 0 副本 RS。
      if (parsed?.metadata?.name === 'coffee-hashprobe') {
        state.replicaSets = [...state.replicaSets, {
          apiVersion: 'apps/v1', kind: 'ReplicaSet',
          metadata: { name: 'coffee-hashprobe-d9', namespace: 'prod', labels: { app: 'coffee', 'pod-template-hash': 'd9' } },
          spec: { replicas: 0 },
        }]
        return [{ kind: 'Deployment', name: 'coffee-hashprobe', namespace: 'prod', created: true }]
      }
      if (state.applyError) {
        const error = state.applyError
        if (state.applyErrorOnce) { state.applyError = null; state.applyErrorOnce = false }
        throw error
      }
      return [{ kind: 'Deployment', name: 'coffee', namespace: 'prod', created: true }]
    },
  }),
  useUpdateResource: () => ({
    mutateAsync: async (args: any) => {
      state.calls.push(['update', args])
      if (state.updateError && args.kind === 'rollouts') throw state.updateError
      const parsed = yaml.parse(args.yaml)
      return { ...parsed, metadata: { ...parsed.metadata, uid: 'u1' } }
    },
  }),
  useDeleteResource: () => ({
    mutateAsync: async (args: any) => {
      state.calls.push(['remove', args])
      if (state.removeError) throw state.removeError
      // 模拟删除后 Rollout 消失：编排会轮询等它消失再建 Deployment。
      if (args.kind === 'rollouts') state.rollouts = state.rollouts.filter((r: any) => r?.metadata?.name !== args.name)
      if (args.kind === 'deployments' && args.name === 'coffee-hashprobe') state.replicaSets = state.replicaSets.filter((r: any) => !String(r?.metadata?.name ?? '').startsWith('coffee-hashprobe-'))
      return {}
    },
  }),
  usePreviewResources: () => ({ isPending: false, error: null, mutateAsync: async (args: any) => { state.calls.push(['preview', args]); return { documents: [], nonAtomic: false, context: 'demo' } } }),
  fetchResourceList: async (kind: string) => ({ items: kind === 'replicasets' ? state.replicaSets : kind === 'rollouts' ? state.rollouts : state.deployments }),
  fetchYamlSchemas: async () => ({}),
}))
vi.mock('@radar-web/context/ConnectionContext', () => ({
  useConnection: () => ({ connection: { context: 'demo' } }),
}))
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useCapabilitiesContext: () => ({ features: { yamlReview: true, yamlSchemas: false } }),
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

const template = { metadata: { labels: { app: 'coffee' } }, spec: { containers: [{ name: 'coffee', image: 'coffee:v2' }] } }
const inlineRollout: any = {
  apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
  metadata: { name: 'coffee', namespace: 'prod', uid: 'u0', labels: { app: 'coffee' } },
  spec: {
    replicas: 5,
    selector: { matchLabels: { app: 'coffee' } },
    strategy: { canary: { steps: [{ setWeight: 50 }, { pause: {} }] } },
    template,
  },
  status: { phase: 'Healthy' },
}
const referencingRollout: any = {
  ...inlineRollout,
  metadata: { ...inlineRollout.metadata, name: 'coffee-rollout' },
  spec: { replicas: 5, workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' }, strategy: { canary: { steps: [{ setWeight: 50 }, { pause: {} }] } } },
}
const deployment = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'coffee', namespace: 'prod' }, spec: { replicas: 5, selector: { matchLabels: { app: 'coffee' } }, template } }

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: { kind: string; namespace: string; name: string; group?: string }[]

beforeEach(() => {
  convertEditor.props = null
  state.rollouts = [inlineRollout]
  state.deployments = []
  state.replicaSets = [{
    // 故意不带 apiVersion/kind：radar 列表 item 常缺 GVK，编排 PUT 前须补齐。
    // Argo 会把 rollouts-pod-template-hash 注入 RS 的 Pod 模板标签，须剥掉。
    metadata: { name: 'coffee-abc', namespace: 'prod', labels: { app: 'coffee', 'rollouts-pod-template-hash': 'h9' } },
    spec: { replicas: 5, template: { metadata: { labels: { app: 'coffee', 'rollouts-pod-template-hash': 'h9' } }, spec: template.spec } },
  }]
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

async function render(data: any = inlineRollout) {
  await act(async () => {
    root.render(<ConvertToDeploymentAction data={data} namespace="prod" name={data?.metadata?.name ?? 'coffee'} onOpenResource={(r) => opened.push(r)} />)
  })
}

async function openDialog(data: any = inlineRollout) {
  await render(data)
  await act(async () => (container.querySelector('[aria-label="Convert to Deployment"]') as HTMLButtonElement).click())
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

const documents = (props: any = convertEditor.props): any[] => yaml.parseAllDocuments(props.initialYaml).map((d) => d.toJS())

describe('ConvertToDeploymentAction', () => {
  it('shows the entry only for live inline-template Rollouts', async () => {
    await render()
    expect(container.querySelector('[aria-label="Convert to Deployment"]')).toBeTruthy()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render(deployment)
    expect(container.querySelector('[aria-label="Convert to Deployment"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render(referencingRollout)
    expect(container.querySelector('[aria-label="Convert to Deployment"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render({ ...inlineRollout, metadata: { ...inlineRollout.metadata, deletionTimestamp: 'now' } })
    expect(container.querySelector('[aria-label="Convert to Deployment"]')).toBeNull()
  })

  it('confirms with zero-restart notes, then reviews a same-name Deployment manifest', async () => {
    await openDialog()
    expect(document.body.textContent).toContain('Convert this Rollout back to a Deployment with the same name, then review the exact manifest before anything is written.')
    expect(document.body.textContent).toContain('The Rollout becomes a Deployment with the same name, selector and Pod template; running Pods are adopted, not restarted.')
    expect(document.body.textContent).toContain('Canary batches, pauses and traffic routing are dropped; the Deployment uses native rolling updates.')
    expect(document.body.textContent).toContain('coffee · 5 replicas')
    await click('Review manifest')
    expect(convertEditor.props.initialMode).toBe('create')
    expect(convertEditor.props.lockMode).toBe(true)
    const docs = documents()
    expect(docs).toHaveLength(1)
    expect(docs[0].apiVersion).toBe('apps/v1')
    expect(docs[0].kind).toBe('Deployment')
    expect(docs[0].metadata.name).toBe('coffee')
    expect(docs[0].spec.replicas).toBe(5)
    expect(docs[0].spec.selector).toEqual(inlineRollout.spec.selector)
    expect(docs[0].spec.template).toEqual(template)
    expect(docs[0].spec.strategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } })
    expect(docs[0].status).toBeUndefined()
    expect(docs[0].metadata.uid).toBeUndefined()
  })

  it('blocks conversion while the Rollout is mid-release', async () => {
    await openDialog({ ...inlineRollout, status: { phase: 'Progressing' } })
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('This Rollout is mid-release; finish or abort the rollout before converting it back to a Deployment.')
  })

  it('runs the reverse orchestration on apply: probe, relabel, orphan delete, create', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => {
      await convertEditor.props.onApply({ yaml: convertEditor.props.initialYaml, mode: 'create', dryRun: false, force: false })
    })
    expect(state.calls.map((c) => c[0])).toEqual(['apply', 'remove', 'update', 'update', 'remove', 'apply'])
    // 0/1 探针 create/delete；2 补 RS 标签（先于破坏性删除）；3 finalizer PUT；4 删 Rollout；5 建 Deployment。
    const probe = yaml.parse(state.calls[0][1].yaml)
    expect(probe.metadata.name).toBe('coffee-hashprobe')
    expect(probe.kind).toBe('Deployment')
    expect(probe.spec.replicas).toBe(0)
    expect(state.calls[1][1]).toMatchObject({ kind: 'deployments', group: 'apps', name: 'coffee-hashprobe' })
    expect(state.calls[2][1].kind).toBe('replicasets')
    const relabel = yaml.parse(state.calls[2][1].yaml)
    expect(relabel.metadata.labels['pod-template-hash']).toBe('d9')
    expect(relabel.spec.template.metadata.labels).toEqual({ app: 'coffee', 'rollouts-pod-template-hash': 'h9' })
    expect(relabel.apiVersion).toBe('apps/v1')
    expect(relabel.kind).toBe('ReplicaSet')
    const put = yaml.parse(state.calls[3][1].yaml)
    expect(put.metadata.finalizers).toEqual(['orphan'])
    expect(put.kind).toBe('Rollout')
    expect(state.calls[4][1]).toMatchObject({ kind: 'rollouts', group: 'argoproj.io', namespace: 'prod', name: 'coffee', uid: 'u1' })
    expect(state.calls[5][1].mode).toBe('create')
    // 实际创建的清单模板反向带上活跃 RS 的 rollouts-pod-template-hash（对齐认领）。
    const applied = yaml.parse(state.calls[5][1].yaml)
    expect(applied.spec.template.metadata.labels).toEqual({ app: 'coffee', 'rollouts-pod-template-hash': 'h9' })
    expect(applied.spec.template.spec).toEqual(template.spec)
  })

  it('dry-run only previews the Deployment manifest without touching the Rollout', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => {
      await convertEditor.props.onApply({ yaml: convertEditor.props.initialYaml, mode: 'create', dryRun: true, force: false })
    })
    expect(state.calls.map((c) => c[0])).toEqual(['apply'])
    expect(state.calls[0][1].dryRun).toBe(true)
  })

  it('falls back to apply when the converted Deployment already exists (retry)', async () => {
    // 重试场景：Rollout 已不在（finalizer PUT 撞 404），列表也须为空，
    // 否则等消失轮询会一直命中。
    state.rollouts = []
    state.updateError = new Error('rollouts.argoproj.io "coffee" not found')
    state.applyError = new Error('deployments.apps "coffee" already exists')
    state.applyErrorOnce = true
    await openDialog()
    await click('Review manifest')
    await act(async () => {
      await convertEditor.props.onApply({ yaml: convertEditor.props.initialYaml, mode: 'create', dryRun: false, force: false })
    })
    // Rollout 已不在（404 跳过删除）→ create 撞名 → 退化 apply；探针不受 applyError 影响。
    expect(state.calls.map((c) => [c[0], c[1].mode ?? c[1].kind])).toEqual([
      ['apply', 'create'], ['remove', 'deployments'], ['update', 'replicasets'], ['update', 'rollouts'], ['apply', 'create'], ['apply', 'apply'],
    ])
  })

  it('keeps an edited YAML draft when returning to the confirmation', async () => {
    await openDialog()
    await click('Review manifest')
    const edited = `${convertEditor.props.initialYaml}# hand-edited\n`
    await act(async () => convertEditor.props.onBack(edited))
    expect(document.body.textContent).toContain('coffee · 5 replicas')
    await click('Review manifest')
    expect(convertEditor.props.initialYaml).toBe(edited)
  })

  it('opens the written Deployment through the host callback', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => convertEditor.props.onCreated({ kind: 'Deployment', namespace: 'prod', name: 'coffee', created: true }))
    expect(opened).toEqual([{ kind: 'deployments', namespace: 'prod', name: 'coffee', group: 'apps' }])
    expect(document.body.textContent).not.toContain('coffee · 5 replicas')
  })
})