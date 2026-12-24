// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EditDeploymentAction } from './EditDeploymentAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// The shared dialog and data hooks are upstream wiring, not this component's
// subject: stub them and capture what the guided flow hands over.
const editor: { props: any } = { props: null }
// workloadRef Rollout 解析需要 deployments 列表；按用例填充。
const state = vi.hoisted(() => ({ deployments: [] as any[] }))
vi.mock('@radar-web/api/client', () => ({
  useNamespaces: () => ({ data: [{ name: 'prod' }], isError: false }),
  useResources: () => ({ data: state.deployments }),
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
vi.mock('@radar-web/components/shared/CreateResourceDialog', () => ({
  CreateResourceDialog: (props: any) => {
    editor.props = props
    return <pre data-testid="yaml-editor">{props.initialYaml}</pre>
  },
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

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  editor.props = null
  state.deployments = []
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
})