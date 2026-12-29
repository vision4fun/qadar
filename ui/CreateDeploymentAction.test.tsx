// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CreateDeploymentAction } from './CreateDeploymentAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// The shared dialog and data hooks are upstream wiring, not this component's
// subject: stub them and capture what the guided flow hands over.
const editor: { props: any } = { props: null }
vi.mock('@radar-web/api/client', () => ({
  useNamespaces: () => ({ data: [{ name: 'default' }, { name: 'prod' }], isError: false }),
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

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: { kind: string; namespace: string; name: string; group?: string }[]

beforeEach(() => {
  editor.props = null
  opened = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function render(namespaces: string[] = []) {
  await act(async () => {
    root.render(<CreateDeploymentAction namespaces={namespaces} onOpenResource={(r) => opened.push(r)} />)
  })
}

async function openWizard(namespaces: string[] = []) {
  await render(namespaces)
  await act(async () => (container.querySelector('[aria-label="Create application"]') as HTMLButtonElement).click())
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

function input(id: string): HTMLInputElement {
  const el = document.getElementById(`gw-create-deployment-${id}`)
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

// Label-wrapped controls (TextField/SelectField/CheckField) are addressed by
// their visible label; row editors expose aria-labels instead.
function control(label: string): HTMLInputElement | HTMLSelectElement {
  const wrapper = [...document.body.querySelectorAll('label')].find((l) => l.firstElementChild?.textContent?.trim() === label)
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

function ariaInput(label: string): HTMLInputElement | HTMLSelectElement {
  const el = document.body.querySelector(`[aria-label="${label}"]`)
  if (!el) throw new Error(`aria input not found: ${label}`)
  return el as HTMLInputElement | HTMLSelectElement
}

async function typeAria(label: string, value: string) {
  const el = ariaInput(label)
  await act(async () => {
    const select = el instanceof HTMLSelectElement
    Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
  })
}

async function fillBasics() {
  await type('name', 'checkout-api')
  await type('namespace', 'prod')
  await setField('Image', 'ghcr.io/acme/checkout-api:v1.0.0')
}

describe('CreateDeploymentAction', () => {
  it('opens the single-page form and pre-fills a single filtered namespace', async () => {
    await openWizard(['prod'])
    expect(document.body.textContent).toContain('Basic information')
    expect(document.body.textContent).toContain('Container configuration')
    expect(document.body.textContent).toContain('Advanced configuration')
    expect(input('namespace').value).toBe('prod')
    expect(input('replicas').value).toBe('2')
    // Incomplete form: the hint shows and no confirm button is offered yet.
    expect(document.body.textContent).toContain('Enter a name for the application.')
    expect(button('Review manifest')).toBeUndefined()
  })

  it('shows container switch and health check hints; clicking a tip does not toggle its checkbox', async () => {
    await openWizard()
    expect(document.body.textContent).toContain('Grants the container nearly all host capabilities and device access, bypassing most isolation.')
    expect(document.body.textContent).toContain('Runs this container to completion before the regular containers start, in the order listed.')
    expect(document.body.textContent).toContain('Probes let Kubernetes judge container health.')
    // HelpTip 在 label 内，点击圈问号不得连带勾选复选框。
    const label = [...document.body.querySelectorAll('label')].find((l) => l.textContent?.startsWith('Privileged container'))
    const box = label?.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(box.checked).toBe(false)
    const tip = label?.querySelector('svg[aria-label]') as SVGElement
    await act(async () => tip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })))
    expect(box.checked).toBe(false)
  })

  it('folds rarely used switches into Advanced properties, collapsed until opened', async () => {
    await openWizard()
    const toggle = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('Advanced properties'))
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => toggle!.click())
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    // 展开后勾选初始化容器，容器 tab 同步标识。
    const label = [...document.body.querySelectorAll('label')].find((l) => l.textContent?.startsWith('Run as init container'))
    const box = label?.querySelector('input[type="checkbox"]') as HTMLInputElement
    await act(async () => box.click())
    expect(document.body.textContent).toContain('· init')
  })

  it('hands the Deployment from the single page to the shared review dialog', async () => {
    await openWizard()
    await fillBasics()
    await click('Add port')
    await typeAria('Port number 1', '8080')
    await click('Review manifest')
    expect(editor.props).toBeTruthy()
    expect(editor.props.initialMode).toBe('create')
    expect(editor.props.lockMode).toBe(true)
    const docs = yaml.parseAllDocuments(editor.props.initialYaml).map((d) => d.toJS())
    // HPA 不在创建表单范围（Radar 原生管理），只产出 Deployment 单文档。
    expect(docs).toHaveLength(1)
    const [deployment] = docs
    expect(deployment.kind).toBe('Deployment')
    expect(deployment.metadata).toEqual({ name: 'checkout-api', namespace: 'prod', labels: { app: 'checkout-api' } })
    expect(deployment.spec.replicas).toBe(2)
    expect(deployment.spec.template.spec.containers[0]).toMatchObject({
      name: 'container-1',
      image: 'ghcr.io/acme/checkout-api:v1.0.0',
      imagePullPolicy: 'IfNotPresent',
      ports: [{ containerPort: 8080, protocol: 'TCP' }],
    })
  })

  it('creates a DaemonSet with no replicas, retaining shared form settings and native update strategy', async () => {
    await openWizard(['prod'])
    await fillBasics()
    await setField('Workload type', 'DaemonSet')
    expect(document.getElementById('gw-create-deployment-replicas')).toBeNull()
    await type('app-group', 'shop')
    await click('Linux nodes only')
    await setField('Update strategy', 'RollingUpdate')
    await setField('Max unavailable', '0')
    expect(button('Review manifest')).toBeUndefined()
    await setField('Max unavailable', '2')
    await click('Review manifest')
    const obj = yaml.parse(editor.props.initialYaml)
    expect(obj.kind).toBe('DaemonSet')
    expect(obj.spec).not.toHaveProperty('replicas')
    expect(obj.spec).not.toHaveProperty('strategy')
    expect(obj.spec.updateStrategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 2 } })
    expect(obj.spec.selector.matchLabels).toEqual({ 'radar.skyhook.io/daemonsets': 'checkout-api' })
    expect(obj.spec.template.metadata.labels).toEqual({ ...obj.spec.selector.matchLabels, 'app.kubernetes.io/name': 'shop' })
    expect(obj.spec.template.spec.containers[0].image).toBe('ghcr.io/acme/checkout-api:v1.0.0')
    expect(obj.spec.template.spec.affinity.nodeAffinity).toBeDefined()
    await act(async () => editor.props.onCreated({ ...obj.metadata, kind: obj.kind, apiVersion: obj.apiVersion }))
    expect(opened).toEqual([{ kind: 'daemonsets', namespace: 'prod', name: 'checkout-api', group: 'apps' }])
  })

  it('creates a headless Service followed by a StatefulSet with per-Pod storage and uses the workload receipt', async () => {
    await openWizard()
    await fillBasics()
    await setField('Workload type', 'StatefulSet')
    await type('replicas', '3')
    await setField('Update strategy', 'RollingUpdate')
    await setField('Partition', '1')
    await click('Add volume')
    await typeAria('Volume type 1', 'claimTemplate')
    await typeAria('Volume name 1', 'data')
    await typeAria('Volume mount path 1', '/data')
    expect(button('Review manifest')).toBeUndefined()
    await typeAria('Storage size for volume 1', '10')
    await typeAria('StorageClass for volume 1', 'fast')
    await click('Review manifest')
    const [svc, sts] = yaml.parseAllDocuments(editor.props.initialYaml).map((doc) => doc.toJS())
    expect(editor.props.initialMode).toBe('create')
    expect(editor.props.lockMode).toBe(true)
    expect(svc).toEqual({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'headless-checkout-api', namespace: 'prod' }, spec: { clusterIP: 'None', selector: { 'radar.skyhook.io/statefulsets': 'checkout-api' } } })
    expect(sts.kind).toBe('StatefulSet')
    expect(sts.spec).toMatchObject({ serviceName: svc.metadata.name, replicas: 3, selector: { matchLabels: svc.spec.selector }, updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: 1 } } })
    expect(sts.spec.volumeClaimTemplates).toEqual([{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '10Gi' } }, storageClassName: 'fast' } }])
    expect(sts.spec.template.spec).not.toHaveProperty('volumes')
    expect(sts.spec.template.spec.containers[0].volumeMounts).toEqual([{ name: 'data', mountPath: '/data' }])
    const receipts = [svc, sts].map((obj) => ({ ...obj.metadata, kind: obj.kind, apiVersion: obj.apiVersion, created: true }))
    await act(async () => editor.props.onCreated(receipts[0], editor.props.initialYaml, receipts))
    expect(opened).toEqual([{ kind: 'statefulsets', namespace: 'prod', name: 'checkout-api', group: 'apps' }])
  })

  it('asks before replacing edited YAML after a type switch, and does not modify an existing governing Service', async () => {
    await openWizard()
    await fillBasics()
    await click('Review manifest')
    await act(async () => editor.props.onBack(`${editor.props.initialYaml}# handwritten\n`))
    await setField('Workload type', 'StatefulSet')
    await setField('Governing Service mode', 'existing')
    expect(button('Review manifest')).toBeUndefined()
    await type('service-name', 'existing-headless')
    await click('Review manifest')
    expect(document.body.textContent).toContain('Replace the current manifest?')
    await click('Replace manifest')
    expect(yaml.parse(editor.props.initialYaml)).toMatchObject({ kind: 'StatefulSet', spec: { serviceName: 'existing-headless' } })
    expect(editor.props.initialYaml).not.toContain('# handwritten')
  })

  it('stamps the application group entered at the top of the form as app.kubernetes.io/name', async () => {
    await openWizard()
    expect(input('app-group').value).toBe('')
    await fillBasics()
    await type('app-group', 'shop')
    await click('Review manifest')
    const deployment = yaml.parse(editor.props.initialYaml)
    expect(deployment.metadata.labels).toEqual({ app: 'checkout-api', 'app.kubernetes.io/name': 'shop' })
    expect(deployment.spec.template.metadata.labels).toEqual({ app: 'checkout-api', 'app.kubernetes.io/name': 'shop' })
    expect(deployment.spec.selector.matchLabels).toEqual({ app: 'checkout-api' })
  })

  it('quick-add presets append pre-filled scheduling rules with section hints', async () => {
    await openWizard()
    await fillBasics()
    // HelpTip 内容常驻 DOM（仅 CSS 隐藏），汉化 observer 与断言可见。
    expect(document.body.textContent).toContain('Restricts scheduling to nodes with matching labels.')
    expect(document.body.textContent).toContain('Allows scheduling onto nodes with matching taints; without a toleration, tainted nodes reject this Pod.')
    await click('Linux nodes only')
    await click('Spread across nodes')
    // 反亲和模板的 app 值留空待填，补齐后校验才放行。
    await typeAria('pod anti-affinity values 1', 'checkout-api')
    await click('Dedicated nodes')
    await typeAria('Toleration value 1', 'payments')
    await click('Review manifest')
    const deployment = yaml.parse(editor.props.initialYaml)
    const podSpec = deployment.spec.template.spec
    expect(podSpec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions)
      .toEqual([{ key: 'kubernetes.io/os', operator: 'In', values: ['linux'] }])
    expect(podSpec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0]).toEqual({
      labelSelector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['checkout-api'] }] },
      topologyKey: 'kubernetes.io/hostname',
    })
    expect(podSpec.tolerations).toEqual([{ key: 'dedicated', operator: 'Equal', value: 'payments', effect: 'NoSchedule' }])
  })

  it('adds an AND condition to a rule and emits one selector with both expressions', async () => {
    await openWizard()
    await fillBasics()
    // 第一个“Add rule”属于节点亲和区块；条件行挂在规则内，先有规则才有“Add condition”。
    await click('Add rule')
    await click('Add condition')
    expect(document.body.textContent).toContain('and')
    await typeAria('node affinity key 1', 'kubernetes.io/os')
    await typeAria('node affinity values 1', 'linux')
    await typeAria('node affinity condition 2 key 1', 'disk')
    await typeAria('node affinity condition 2 values 1', 'ssd')
    await click('Review manifest')
    const deployment = yaml.parse(editor.props.initialYaml)
    expect(deployment.spec.template.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms).toEqual([{
      matchExpressions: [
        { key: 'kubernetes.io/os', operator: 'In', values: ['linux'] },
        { key: 'disk', operator: 'In', values: ['ssd'] },
      ],
    }])
  })

  it('gates the review on full-form validation and rejects an invalid application name', async () => {
    await openWizard()
    await type('name', 'Invalid_Name')
    await type('namespace', 'prod')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('lowercase')
    await type('name', 'web')
    // Still incomplete: the container image is missing on the same page.
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('enter the container image')
  })

  it('keeps an edited YAML draft when returning to setup and confirming unchanged fields', async () => {
    await openWizard()
    await fillBasics()
    await click('Review manifest')
    const edited = `${editor.props.initialYaml}# hand-edited\n`
    await act(async () => editor.props.onBack(edited))
    // Back lands on the same single page, all sections still present.
    expect(document.body.textContent).toContain('Advanced configuration')
    await click('Review manifest')
    expect(editor.props.initialYaml).toBe(edited)
  })

  it('asks before replacing an edited draft when setup fields change', async () => {
    await openWizard()
    await fillBasics()
    await click('Review manifest')
    await act(async () => editor.props.onBack(`${editor.props.initialYaml}# hand-edited\n`))
    await type('replicas', '5')
    await click('Review manifest')
    expect(document.body.textContent).toContain('Replace the current manifest?')
    await click('Replace manifest')
    const manifest = yaml.parse(editor.props.initialYaml)
    expect(manifest.spec.replicas).toBe(5)
    expect(editor.props.initialYaml).not.toContain('# hand-edited')
  })

  it('opens the created Deployment through the host callback', async () => {
    await openWizard()
    await fillBasics()
    await click('Review manifest')
    await act(async () => editor.props.onCreated({ kind: 'Deployment', namespace: 'prod', name: 'checkout-api', created: true }))
    expect(opened).toEqual([{ kind: 'deployments', namespace: 'prod', name: 'checkout-api', group: 'apps' }])
    expect(document.body.textContent).not.toContain('Review manifest')
  })
})