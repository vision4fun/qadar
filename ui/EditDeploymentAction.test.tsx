// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EditDeploymentAction } from './EditDeploymentAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// 大多数用例直接检查传给编辑器的清单；提交回归则走真实的两层审查对话框。
const editor: { props: any; real: boolean } = { props: null, real: false }
const requests = vi.hoisted(() => ({ preview: vi.fn(), apply: vi.fn() }))
// workloadRef Rollout 解析需要 deployments 列表；按用例填充。
const state = vi.hoisted(() => ({ deployments: [] as any[], scalerLists: {} as Record<string, any[]> }))
vi.mock('@radar-web/api/apiResources', () => ({
  useAPIResources: () => ({ data: Object.keys(state.scalerLists).map((name) => ({ name, group: 'autoscaling.alibabacloud.com' })) }),
}))
vi.mock('@radar-web/api/client', () => ({
  useNamespaces: () => ({ data: [{ name: 'prod' }], isError: false }),
  useResources: (kind: string) => ({ data: kind === 'deployments' ? state.deployments : state.scalerLists[kind] }),
  usePreviewResources: () => ({ mutateAsync: requests.preview, isPending: false }),
  useApplyResource: () => ({ mutateAsync: requests.apply, isPending: false }),
  fetchYamlSchemas: vi.fn(),
}))
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useCapabilitiesContext: () => ({ features: { yamlReview: true } }),
}))
vi.mock('./productionPolicy', () => ({
  useProductionPolicy: () => ({ policy: '', pending: null }),
}))
// ACR 镜像级联 combobox 另有专测（AcrImagePicker.test.tsx），依赖 react-query；
// 此处 stub 但保留输入契约（Image 字段的输入框来自该组件）。
vi.mock('./AcrImagePicker', () => ({
  AcrImagePicker: ({ value, onChange, ariaLabel }: { value: string; onChange: (image: string) => void; ariaLabel?: string }) => (
    <input aria-label={ariaLabel ?? 'Image'} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}))
// Secret 环境变量引用编辑器另有专测（SecretEnvEditor.test.tsx），依赖 react-query，一并 stub。
vi.mock('./SecretEnvEditor', () => ({
  SecretEnvEditor: () => null,
  EnvVarsEditor: () => null,
}))
vi.mock('@radar-web/context/ConnectionContext', () => ({
  useConnection: () => ({ connection: { context: 'demo' } }),
}))
vi.mock('@radar-web/components/shared/CreateResourceDialog', async (importOriginal) => {
  const { CreateResourceDialog } = await importOriginal<typeof import('@radar-web/components/shared/CreateResourceDialog')>()
  return {
    CreateResourceDialog: (props: any) => {
      editor.props = props
      return editor.real ? <CreateResourceDialog {...props} /> : <pre data-testid="yaml-editor">{props.initialYaml}</pre>
    },
  }
})
vi.mock('@skyhook-io/k8s-ui/components/ui/YamlEditor', () => ({
  YamlEditor: () => null,
}))
vi.mock('@skyhook-io/k8s-ui/components/ui/YamlReview', async (importOriginal) => ({
  ...await importOriginal<typeof import('@skyhook-io/k8s-ui/components/ui/YamlReview')>(),
  YamlReview: ({ submittedYaml, onApply }: { submittedYaml: string; onApply: () => void }) => <>
    <pre data-testid="reviewed-yaml">{submittedYaml}</pre>
    <button type="button" onClick={onApply}>Apply reviewed changes</button>
  </>,
}))

const live = (): any => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: {
    name: 'checkout-api',
    namespace: 'prod',
    labels: { app: 'checkout-api' },
    annotations: { 'deployment.kubernetes.io/revision': '2' },
    resourceVersion: '99',
  },
  spec: {
    replicas: 2,
    selector: { matchLabels: { app: 'checkout-api' } },
    strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } },
    template: {
      metadata: { labels: { app: 'checkout-api' } },
      spec: {
        serviceAccountName: 'ci-runner',
        containers: [{
          name: 'api',
          image: 'nginx:1.27',
          imagePullPolicy: 'IfNotPresent',
          resources: { limits: { cpu: '500m', memory: '512Mi' } },
          env: [
            { name: 'MODE', value: 'prod' },
            { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'api', key: 'token' } } },
          ],
        }],
      },
    },
  },
  status: { replicas: 2 },
})

const replicaPreview = (baseline: number, predicted: number) => ({
  index: 0, apiVersion: 'apps/v1', kind: 'Deployment', name: 'checkout-api', namespace: 'prod',
  status: 'accepted', action: 'update', reviewedResourceVersion: '100',
  baselineYaml: `spec: { replicas: ${baseline} }`, predictedYaml: `spec: { replicas: ${predicted} }`,
})

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  editor.props = null
  editor.real = false
  requests.preview.mockReset()
  requests.apply.mockReset()
  state.deployments = []
  state.scalerLists = {}
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function render(data: any) {
  await act(async () => {
    root.render(<EditDeploymentAction data={data} namespace="prod" name="checkout-api" />)
  })
}

async function openWizard(data: any = live(), label = 'Edit Deployment') {
  await render(data)
  await act(async () => (container.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement).click())
}

// Dialogs portal to document.body, so queries go there, not to the container.
function button(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined
}

async function click(label: string) {
  const el = button(label)
  if (!el) throw new Error(`button not found: ${label}`)
  await act(async () => el.click())
}

function control(label: string): HTMLInputElement | HTMLSelectElement {
  const wrapper = [...document.body.querySelectorAll('label')].find((l) => l.textContent?.trim() === label)
  const el = wrapper?.querySelector('input, select')
  if (!el) throw new Error(`field not found: ${label}`)
  return el as HTMLInputElement
}

async function setField(label: string, value: string) {
  const el = control(label)
  await act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

// StatefulSet 夹具：带 STS 专属字段（表单不建模，合并时应原样保留）。
const sts = (): any => {
  const base = live()
  delete base.spec.strategy
  return {
    ...base,
    kind: 'StatefulSet',
    spec: {
      ...base.spec,
      serviceName: 'checkout-api-headless',
      updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: 1 } },
      volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } } }],
    },
  }
}

// workloadRef Rollout 夹具：指向 checkout-api Deployment。
const rollout = (): any => ({
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'Rollout',
  metadata: { name: 'checkout-api-rollout', namespace: 'prod' },
  spec: { workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'checkout-api' }, strategy: { canary: { steps: [{ setWeight: 25 }, { pause: {} }] } } },
})

describe('EditDeploymentAction', () => {
  it('renders for live apps/v1 Deployments and StatefulSets, hides terminating ones', async () => {
    await render({ ...live(), metadata: { ...live().metadata, deletionTimestamp: '2026-01-01T00:00:00Z' } })
    expect(container.querySelector('[aria-label="Edit Deployment"]')).toBeNull()
    await render(live())
    expect(container.querySelector('[aria-label="Edit Deployment"]')).not.toBeNull()
    await render(sts())
    expect(container.querySelector('[aria-label="Edit StatefulSet"]')).not.toBeNull()
    await render({ ...sts(), metadata: { ...sts().metadata, deletionTimestamp: '2026-01-01T00:00:00Z' } })
    expect(container.querySelector('[aria-label="Edit StatefulSet"]')).toBeNull()
  })

  it('edits a DaemonSet Pod template without adding replicas or changing its native strategy', async () => {
    const data = live()
    data.kind = 'DaemonSet'
    delete data.spec.replicas
    delete data.spec.strategy
    data.spec.updateStrategy = { type: 'OnDelete' }
    data.spec.minReadySeconds = 10
    await openWizard(data, 'Edit DaemonSet')
    expect(document.getElementById('gw-edit-deployment-replicas')).toBeNull()
    expect(document.body.textContent).toContain('The DaemonSet update strategy stays unchanged.')
    await setField('Image', 'nginx:1.28')
    await click('Review manifest')
    const result = yaml.parse(editor.props.initialYaml)
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.validatePreview).toBeUndefined()
    expect(result.kind).toBe('DaemonSet')
    expect(result.spec).not.toHaveProperty('replicas')
    expect(result.spec).not.toHaveProperty('strategy')
    expect(result.spec.updateStrategy).toEqual(data.spec.updateStrategy)
    expect(result.spec.minReadySeconds).toBe(10)
    expect(result.spec.selector).toEqual(data.spec.selector)
    expect(result.spec.template.spec.containers[0].image).toBe('nginx:1.28')
  })

  it('resolves workloadRef Rollouts to the referenced Deployment; inline Rollouts edit themselves', async () => {
    await render(rollout())
    expect(container.querySelector('[aria-label="Edit Deployment"]')).toBeNull()
    state.deployments = [live()]
    await render(rollout())
    expect(container.querySelector('[aria-label="Edit Deployment"]')).not.toBeNull()
    const inline = rollout()
    delete inline.spec.workloadRef
    inline.spec.template = live().spec.template
    await render(inline)
    expect(container.querySelector('[aria-label="Edit Deployment"]')).toBeNull()
    expect(container.querySelector('[aria-label="Edit Rollout"]')).not.toBeNull()
  })

  it('pre-fills the shared form, locks identity and leaves HPA out of scope', async () => {
    await openWizard()
    expect(document.body.textContent).toContain('Basic information')
    expect(document.body.textContent).toContain('Container configuration')
    expect(document.body.textContent).toContain('Advanced configuration')
    expect((document.getElementById('gw-edit-deployment-replicas') as HTMLInputElement).value).toBe('2')
    expect((control('Image') as HTMLInputElement).value).toBe('nginx:1.27')
    // CPU 0.5 落在 request/limit 共用滑块的槽位 1（槽位 0 为“未设置”），读数展示实际值。
    expect((document.body.querySelector('[aria-label="CPU limit"]') as HTMLInputElement).value).toBe('1')
    expect(document.body.textContent).toContain('Limit 0.5 Core')
    // Name/namespace are read-only displays, not inputs.
    expect(document.getElementById('gw-edit-deployment-name')).toBeNull()
    expect(document.getElementById('gw-edit-deployment-namespace')).toBeNull()
    expect(document.body.textContent).toContain('checkout-api')
    // HPA is a separate resource in the edit flow.
    expect(document.body.textContent).not.toContain('Metric scaling (HorizontalPodAutoscaler)')
    expect(button('Review manifest')).toBeTruthy()
  })

  it.each([
    ['horizontalpodautoscalers', 'HorizontalPodAutoscaler'],
    ['cronhorizontalpodautoscalers', 'CronHorizontalPodAutoscaler'],
    ['advancedhorizontalpodautoscalers', 'AdvancedHorizontalPodAutoscaler'],
  ])('locks replicas for %s but still lets the user review other edits', async (plural, kind) => {
    state.scalerLists[plural] = [{
      metadata: { namespace: 'prod', name: 'checkout-scaler' },
      spec: { scaleTargetRef: { kind: 'Deployment', apiVersion: 'apps/v1', name: 'checkout-api' } },
    }]
    await openWizard()
    const replicas = control('Replicas')
    expect(replicas.disabled).toBe(true)
    expect(replicas.value).toBe('2')
    expect(document.getElementById(replicas.getAttribute('aria-describedby')!)?.textContent).toBe(
      `Manual scaling is disabled because replicas are controlled by ${kind} prod/checkout-scaler. Manage scaling there instead.`,
    )
    await setField('Image', 'nginx:1.28')
    await click('Review manifest')
    const manifest = yaml.parse(editor.props.initialYaml)
    expect(manifest.spec).not.toHaveProperty('replicas')
    expect(manifest.spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(() => editor.props.validateManifest(editor.props.initialYaml)).not.toThrow()
    manifest.spec.replicas = 2
    expect(() => editor.props.validateManifest(yaml.stringify(manifest))).toThrow('Remove spec.replicas')

    const draft = editor.props.initialYaml
    const preview = replicaPreview(2, 2)
    expect(editor.props.validatePreview({ documents: [preview] }, draft)).toBeUndefined()
    expect(() => editor.props.validatePreview({ documents: [replicaPreview(2, 1)] }, draft)).toThrow('would change autoscaled replicas')
  })

  it('omits unchanged replicas even after the CronHPA was deleted and the live replica count moved', async () => {
    await openWizard()
    const updated = live()
    updated.spec.replicas = 0
    await render(updated)
    await setField('Image', 'nginx:1.28')
    await click('Review manifest')
    const draft = editor.props.initialYaml
    expect(yaml.parse(draft).spec).not.toHaveProperty('replicas')
    expect(yaml.parse(draft).spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(editor.props.validatePreview({ documents: [replicaPreview(0, 0)] }, draft)).toBeUndefined()
    expect(() => editor.props.validatePreview({ documents: [] }, draft)).toThrow('Cannot verify')
    expect(() => editor.props.validatePreview({ documents: [{ ...replicaPreview(0, 0), reviewedResourceVersion: undefined }] }, draft)).toThrow('Cannot verify')
  })

  it('restores the dry-run baseline replica count only if omitting it would reset it', async () => {
    await openWizard()
    await setField('Image', 'nginx:1.28')
    await click('Review manifest')
    const draft = editor.props.initialYaml
    const predictedReset = { documents: [replicaPreview(0, 1)] }
    const retry = editor.props.validatePreview(predictedReset, draft)
    expect(yaml.parse(retry).spec.replicas).toBe(0)
    expect(yaml.parse(retry).spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(editor.props.validatePreview({ documents: [replicaPreview(0, 0)] }, retry, true)).toBeUndefined()
    expect(() => editor.props.validatePreview({ documents: [replicaPreview(3, 0)] }, retry, true)).toThrow('would change replicas')
    expect(() => editor.props.validatePreview(predictedReset, `# 手工修改的清单\n${draft}`)).toThrow('would change replicas')
  })

  it('submits the exact manifest and resource version from the second preview', async () => {
    editor.real = true
    requests.preview
      .mockResolvedValueOnce({ documents: [replicaPreview(0, 1)], context: 'demo', nonAtomic: false })
      .mockResolvedValueOnce({ documents: [{ ...replicaPreview(0, 0), reviewedResourceVersion: '101' }], context: 'demo', nonAtomic: false })
    requests.apply.mockResolvedValueOnce([{ kind: 'Deployment', namespace: 'prod', name: 'checkout-api' }])
    await openWizard()
    await setField('Image', 'nginx:1.28')
    await click('Review manifest')
    await click('Review')
    expect(requests.preview).toHaveBeenCalledTimes(2)
    expect(yaml.parse(requests.preview.mock.calls[0][0].yaml).spec).not.toHaveProperty('replicas')
    const reviewed = requests.preview.mock.calls[1][0].yaml
    expect(yaml.parse(reviewed).spec.replicas).toBe(0)
    expect(document.querySelector('[data-testid="reviewed-yaml"]')?.textContent).toBe(reviewed)
    expect(requests.apply).not.toHaveBeenCalled()
    await click('Apply reviewed changes')
    expect(requests.apply).toHaveBeenCalledExactlyOnceWith({
      yaml: reviewed, mode: 'apply', dryRun: false, force: false, reviewedContext: 'demo', reviewedResourceVersions: { 0: '101' },
    })
  })

  it('directs explicit changes blocked by stale /scale ownership to Scale without hiding other conflicts', async () => {
    await openWizard()
    expect(control('Replicas').disabled).toBe(false)
    await setField('Replicas', '3')
    await click('Review manifest')
    const draft = editor.props.initialYaml
    expect(yaml.parse(draft).spec.replicas).toBe(3)
    expect(editor.props.validatePreview({ documents: [replicaPreview(2, 3)] }, draft)).toBeUndefined()
    const rejected = { ...replicaPreview(2, 3), status: 'rejected' }
    const error = 'failed to apply resource: Apply failed with 1 conflict: conflict with "kubernetes-cronhpa-controller" with subresource "scale" using apps/v1: .spec.replicas'
    expect(() => editor.props.validatePreview({ documents: [{ ...rejected, error }] }, draft)).toThrow('Use the workload’s Scale action')
    expect(editor.props.validatePreview({ documents: [{ ...rejected, error: error.replace('.spec.replicas', '.spec.template') }] }, draft)).toBeUndefined()
  })

  it('hands an apply-mode manifest that keeps everything the form does not cover', async () => {
    await openWizard()
    await setField('Replicas', '3')
    await setField('Image', 'nginx:1.28')
    await click('Review manifest')
    expect(editor.props).toBeTruthy()
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.lockMode).toBe(true)
    expect(editor.props.title).toBe('Update Deployment')
    const out = yaml.parse(editor.props.initialYaml)
    expect(out.spec.replicas).toBe(3)
    expect(out.spec.template.spec.containers[0].image).toBe('nginx:1.28')
    // Unmodeled settings survive the merge; server bookkeeping does not.
    expect(out.spec.template.spec.serviceAccountName).toBe('ci-runner')
    expect(out.spec.template.spec.containers[0].env).toEqual([
      { name: 'MODE', value: 'prod' },
      { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'api', key: 'token' } } },
    ])
    expect(out.spec.selector).toEqual({ matchLabels: { app: 'checkout-api' } })
    expect(out.status).toBeUndefined()
    expect(out.metadata.resourceVersion).toBeUndefined()
    expect(out.metadata.annotations).toBeUndefined()
  })

  it('blocks Pod label edits that would break the immutable selector', async () => {
    await openWizard()
    const remove = document.body.querySelector('[aria-label="Remove Pod label 1"]') as HTMLButtonElement
    await act(async () => remove.click())
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('immutable')
  })

  it('discloses kept probes and keeps them in the merged manifest', async () => {
    const data = live()
    data.spec.template.spec.containers[0].livenessProbe = { grpc: { port: 9000 }, periodSeconds: 10 }
    await openWizard(data)
    expect(document.body.textContent).toContain('The existing probe uses settings this form cannot show')
    await click('Review manifest')
    const out = yaml.parse(editor.props.initialYaml)
    expect(out.spec.template.spec.containers[0].livenessProbe).toEqual({ grpc: { port: 9000 }, periodSeconds: 10 })
  })

  it('closes the flow after a successful apply', async () => {
    await openWizard()
    await click('Review manifest')
    await act(async () => editor.props.onCreated({ kind: 'Deployment', namespace: 'prod', name: 'checkout-api' }))
    expect(document.body.textContent).not.toContain('Review manifest')
    expect(container.querySelector('[aria-label="Edit Deployment"]')).not.toBeNull()
  })

  it('edits StatefulSets: hides the strategy form, keeps STS-only settings in the merge', async () => {
    await openWizard(sts(), 'Edit StatefulSet')
    expect(document.body.textContent).toContain('Stateful (StatefulSet)')
    expect(document.body.textContent).toContain('The StatefulSet update strategy, governing Service and volume claim templates are not covered')
    expect(document.body.textContent).not.toContain('Custom upgrade strategy')
    await setField('Replicas', '3')
    await click('Review manifest')
    expect(editor.props.title).toBe('Update StatefulSet')
    const out = yaml.parse(editor.props.initialYaml)
    expect(out.kind).toBe('StatefulSet')
    expect(out.spec.replicas).toBe(3)
    expect(out.spec.strategy).toBeUndefined()
    expect(out.spec.serviceName).toBe('checkout-api-headless')
    expect(out.spec.updateStrategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { partition: 1 } })
    expect(out.spec.volumeClaimTemplates).toEqual([{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } } }])
  })

  it('auto-expands Advanced properties when the container already uses them', async () => {
    const data = live()
    data.spec.template.spec.containers[0].securityContext = { privileged: true }
    await openWizard(data)
    const toggle = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Advanced properties'))
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    const label = [...document.body.querySelectorAll('label')].find((l) => l.textContent?.startsWith('Privileged container'))
    expect((label?.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true)
  })

  it('discloses volumeClaimTemplates as kept volumes', async () => {
    const data = sts()
    data.spec.template.spec.containers[0].volumeMounts = [{ name: 'data', mountPath: '/var/lib/data' }]
    await openWizard(data, 'Edit StatefulSet')
    expect(document.body.textContent).toContain('Volumes kept unchanged:')
    expect(button('Review manifest')).toBeTruthy()
  })

  it('edits the referenced Deployment from a workloadRef Rollout and discloses it', async () => {
    state.deployments = [live()]
    await openWizard(rollout())
    expect(document.body.textContent).toContain('The Rollout references this Deployment (workloadRef) — the edit applies to the Deployment, not the Rollout.')
    await setField('Image', 'nginx:1.28')
    await click('Review manifest')
    expect(editor.props.title).toBe('Update Deployment')
    const out = yaml.parse(editor.props.initialYaml)
    expect(out.kind).toBe('Deployment')
    expect(out.metadata.name).toBe('checkout-api')
    expect(out.spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(out.spec.workloadRef).toBeUndefined()
  })

  it('edits inline Rollouts: hides the strategy form, keeps the canary strategy in the merge', async () => {
    const inline = rollout()
    delete inline.spec.workloadRef
    inline.spec.replicas = 2
    inline.spec.selector = live().spec.selector
    inline.spec.template = live().spec.template
    await openWizard(inline, 'Edit Rollout')
    expect(document.body.textContent).toContain('Rollout (Argo)')
    expect(document.body.textContent).toContain('Canary steps and other Rollout settings stay unchanged; this edit updates the Pod template and workload fields.')
    expect(document.body.textContent).toContain('The Rollout canary strategy (batches, pauses, traffic routing) is not covered by this form and stays unchanged.')
    expect(document.body.textContent).not.toContain('Custom upgrade strategy')
    await setField('Image', 'nginx:1.28')
    await click('Review manifest')
    expect(editor.props.title).toBe('Update Rollout')
    const out = yaml.parse(editor.props.initialYaml)
    expect(out.kind).toBe('Rollout')
    expect(out.apiVersion).toBe('argoproj.io/v1alpha1')
    expect(out.metadata.name).toBe('checkout-api-rollout')
    expect(out.spec.strategy.canary.steps).toEqual([{ setWeight: 25 }, { pause: {} }])
    expect(out.spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(out.spec.workloadRef).toBeUndefined()
  })

  it('keeps CPU and memory in the original units in the Rollout manifest when only replicas change', async () => {
    const inline = rollout()
    delete inline.spec.workloadRef
    inline.spec.replicas = 2
    inline.spec.selector = live().spec.selector
    inline.spec.template = live().spec.template
    const resources = { limits: { cpu: '1', memory: '1Gi' }, requests: { cpu: '1', memory: '1Gi' } }
    inline.spec.template.spec.containers[0].resources = resources
    await openWizard(inline, 'Edit Rollout')
    await setField('Replicas', '3')
    await click('Review manifest')
    const out = yaml.parse(editor.props.initialYaml)
    expect(out.spec.replicas).toBe(3)
    expect(out.spec.template.spec.containers[0].resources).toEqual(resources)
  })
})