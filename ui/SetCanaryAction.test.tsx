// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SetCanaryAction } from './SetCanaryAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// The shared review dialog and the list queries are upstream wiring: stub them
// and capture what the guided flow hands over.
const state = vi.hoisted(() => ({ services: [] as any[], ingresses: [] as any[], deployments: [] as any[] }))
const editor: { props: any } = { props: null }
vi.mock('@radar-web/api/client', () => ({
  useResources: (kind: string) => ({
    data: kind === 'services' ? state.services
      : kind === 'ingresses' ? state.ingresses
        : kind === 'deployments' ? state.deployments
          : [{ metadata: { name: 'alb' } }, { metadata: { name: 'nginx' } }],
    isError: false,
  }),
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
  metadata: { name: 'coffee', namespace: 'prod' },
  spec: {
    template: {
      metadata: { labels: { app: 'coffee' } },
      spec: { containers: [{ name: 'coffee', image: 'new-nginx:latest', ports: [{ containerPort: 80, protocol: 'TCP' }] }] },
    },
  },
}
const workloadService = {
  metadata: { name: 'coffee-svc', namespace: 'prod' },
  spec: { selector: { app: 'coffee' }, ports: [{ port: 80, targetPort: 80, protocol: 'TCP' }] },
}
// 文档场景：tea-ingress 为正式路由，coffee 是新版本工作负载。
const baselineIngress = {
  metadata: { name: 'tea-ingress', namespace: 'prod' },
  spec: {
    ingressClassName: 'alb',
    rules: [{ host: 'demo.domain.ingress.top', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'tea-svc', port: { number: 80 } } } }] } }],
  },
}
const canaryPath = { path: '/', pathType: 'Prefix', backend: { service: { name: 'coffee-svc', port: { number: 80 } } } }
const headerCanary = {
  metadata: {
    name: 'coffee-canary-match', namespace: 'prod',
    annotations: {
      'alb.ingress.kubernetes.io/canary': 'true',
      'alb.ingress.kubernetes.io/canary-by-header': 'location',
      'alb.ingress.kubernetes.io/canary-by-header-value': 'hz',
    },
  },
  spec: { ingressClassName: 'alb', rules: [{ host: 'demo.domain.ingress.top', http: { paths: [canaryPath] } }] },
}
const weightCanary = {
  metadata: {
    name: 'coffee-canary-weight', namespace: 'prod',
    annotations: { 'alb.ingress.kubernetes.io/canary': 'true', 'alb.ingress.kubernetes.io/canary-weight': '50' },
  },
  spec: { ingressClassName: 'alb', rules: [{ host: 'demo.domain.ingress.top', http: { paths: [canaryPath] } }] },
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: { kind: string; namespace: string; name: string; group?: string }[]

beforeEach(() => {
  editor.props = null
  state.services = [workloadService]
  state.ingresses = [baselineIngress]
  state.deployments = []
  opened = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function render(data: any = workload) {
  await act(async () => {
    root.render(<SetCanaryAction data={data} namespace="prod" name="coffee" onOpenResource={(r) => opened.push(r)} />)
  })
}

async function openDialog(data: any = workload) {
  await render(data)
  await act(async () => (container.querySelector('[aria-label="Canary release"]') as HTMLButtonElement).click())
}

// Dialogs portal to document.body, so queries go there, not to the container.
// 策略卡片除标题外还含示意图与描述文案，故同时按 aria-label 匹配。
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

function ariaControl(label: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const el = document.body.querySelector(`[aria-label="${label}"]`)
  if (!el) throw new Error(`aria control not found: ${label}`)
  return el as HTMLInputElement
}

async function setAria(label: string, value: string) {
  const el = ariaControl(label)
  await act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

async function setSelect(id: string, value: string) {
  const el = document.getElementById(id) as HTMLSelectElement
  if (!el) throw new Error(`select not found: ${id}`)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

const documents = (): any[] => yaml.parseAllDocuments(editor.props.initialYaml).map((d) => d.toJS())

describe('SetCanaryAction', () => {
  it('shows the entry only for workloads with a pod template', async () => {
    await render({ metadata: { name: 'coffee', namespace: 'prod' } })
    expect(container.querySelector('[aria-label="Canary release"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render()
    expect(container.querySelector('[aria-label="Canary release"]')).toBeTruthy()
  })

  it('resolves workloadRef Rollouts to the referenced Deployment', async () => {
    const rollout = {
      apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
      metadata: { name: 'coffee-rollout', namespace: 'prod' },
      spec: { workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' } },
    }
    await render(rollout)
    expect(container.querySelector('[aria-label="Canary release"]')).toBeNull()
    state.deployments = [{ ...workload, apiVersion: 'apps/v1', kind: 'Deployment' }]
    await openDialog(rollout)
    expect(document.body.textContent).toContain('The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.')
    expect(input('gw-canary-name').value).toBe('coffee-canary')
    expect((ariaControl('Canary service') as HTMLSelectElement).value).toBe('coffee-svc')
  })

  it('pre-fills from the production Ingress and creates a weight canary in strict mode', async () => {
    await openDialog()
    expect(input('gw-canary-name').value).toBe('coffee-canary')
    expect(input('gw-canary-baseline').value).toBe('tea-ingress')
    // 选中正式 Ingress 后域名/Class 锁定为只读展示。
    expect(document.getElementById('gw-canary-host')).toBeNull()
    expect(document.getElementById('gw-canary-class')).toBeNull()
    expect(document.body.textContent).toContain('demo.domain.ingress.top')
    expect((ariaControl('Canary service') as HTMLSelectElement).value).toBe('coffee-svc')
    expect((ariaControl('Canary port') as HTMLInputElement).value).toBe('80')
    expect(document.body.textContent).toContain('tea-svc:80')
    expect((ariaControl('Canary weight percent') as HTMLInputElement).value).toBe('10')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('create')
    expect(editor.props.lockMode).toBe(true)
    const docs = documents()
    expect(docs).toHaveLength(1)
    expect(docs[0].metadata).toEqual({
      name: 'coffee-canary', namespace: 'prod',
      annotations: { 'alb.ingress.kubernetes.io/canary': 'true', 'alb.ingress.kubernetes.io/canary-weight': '10' },
    })
    expect(docs[0].spec).toEqual({
      ingressClassName: 'alb',
      rules: [{ host: 'demo.domain.ingress.top', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'coffee-svc', port: { number: 80 } } } }] } }],
    })
  })

  it('renders diagram strategy cards with toggle state and live weight split', async () => {
    await openDialog()
    const cards = (['Header', 'Cookie', 'Weight'] as const).map((label) => button(label))
    expect(cards.every(Boolean)).toBe(true)
    expect(cards.map((c) => c!.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true'])
    // 每张卡片内嵌示意图；Weight 卡片分流条实时反映权重。
    for (const c of cards) expect(c!.querySelector('svg[viewBox="0 0 220 76"]')).toBeTruthy()
    expect(cards[2]!.textContent).toContain('90%')
    expect(cards[2]!.textContent).toContain('10%')
    expect(document.body.textContent).toContain('Route requests with a matching header to the canary.')
    expect(document.body.textContent).toContain('Split a percentage of all requests to the canary.')
    await setAria('Canary weight percent', '30')
    expect(button('Weight')!.textContent).toContain('70%')
    expect(button('Weight')!.textContent).toContain('30%')
    await click('Header')
    expect(button('Header')!.getAttribute('aria-pressed')).toBe('true')
    // 命中条件标签跟随表单输入。
    await type('gw-canary-header-key', 'location')
    await type('gw-canary-header-value', 'hz')
    expect(button('Header')!.textContent).toContain('location: hz')
    await click('Header')
    expect(button('Header')!.getAttribute('aria-pressed')).toBe('false')
  })

  it('header strategy writes canary-by-header annotations on a single Ingress', async () => {
    await openDialog()
    await click('Weight')
    await click('Header')
    await type('gw-canary-header-key', 'location')
    await type('gw-canary-header-value', 'hz')
    await click('Review manifest')
    const docs = documents()
    expect(docs).toHaveLength(1)
    expect(docs[0].metadata.name).toBe('coffee-canary')
    expect(docs[0].metadata.annotations).toEqual({
      'alb.ingress.kubernetes.io/canary': 'true',
      'alb.ingress.kubernetes.io/canary-by-header': 'location',
      'alb.ingress.kubernetes.io/canary-by-header-value': 'hz',
    })
  })

  it('cookie strategy writes canary-by-cookie without a value', async () => {
    await openDialog()
    await click('Weight')
    await click('Cookie')
    await type('gw-canary-cookie-key', 'gray')
    await click('Review manifest')
    expect(documents()[0].metadata.annotations).toEqual({
      'alb.ingress.kubernetes.io/canary': 'true',
      'alb.ingress.kubernetes.io/canary-by-cookie': 'gray',
    })
  })

  it('mixing header and weight splits into two Ingresses with -match and -weight suffixes', async () => {
    await openDialog()
    await click('Header')
    await type('gw-canary-header-key', 'location')
    await type('gw-canary-header-value', 'hz')
    await setAria('Canary weight percent', '50')
    expect(document.body.textContent).toContain('Two Ingresses are written with the suffixes -match and -weight.')
    await click('Review manifest')
    const docs = documents()
    expect(docs.map((d) => d.metadata.name)).toEqual(['coffee-canary-match', 'coffee-canary-weight'])
    expect(docs[0].metadata.annotations['alb.ingress.kubernetes.io/canary-by-header']).toBe('location')
    expect(docs[0].metadata.annotations['alb.ingress.kubernetes.io/canary-weight']).toBeUndefined()
    expect(docs[1].metadata.annotations['alb.ingress.kubernetes.io/canary-weight']).toBe('50')
    expect(docs[1].metadata.annotations['alb.ingress.kubernetes.io/canary-by-header']).toBeUndefined()
  })

  it('weight slider and percent input stay in sync and drive the traffic preview', async () => {
    await openDialog()
    expect(document.body.textContent).toContain('Stable 90% / Canary 10%')
    await setAria('Canary weight slider', '30')
    expect((ariaControl('Canary weight percent') as HTMLInputElement).value).toBe('30')
    expect(document.body.textContent).toContain('Stable 70% / Canary 30%')
    await setAria('Canary weight percent', '0')
    expect(document.body.textContent).toContain('Weight 0 removes the canary from the forwarding rule.')
    await click('Review manifest')
    expect(documents()[0].metadata.annotations['alb.ingress.kubernetes.io/canary-weight']).toBe('0')
  })

  it('gates review on strategy completeness and value ranges', async () => {
    await openDialog()
    await click('Weight')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('Enable at least one canary strategy.')
    await click('Header')
    expect(document.body.textContent).toContain('Enter the request header name.')
    await type('gw-canary-header-key', 'bad header!')
    expect(document.body.textContent).toContain('Enter a valid HTTP header name.')
    await type('gw-canary-header-key', 'location')
    expect(button('Review manifest')).toBeTruthy()
    await click('Weight')
    await setAria('Canary weight percent', '150')
    expect(document.body.textContent).toContain('Weight must be a whole number between 0 and 100.')
    await setAria('Canary weight percent', '20')
    await type('gw-canary-order', '2000')
    expect(document.body.textContent).toContain('Order must be a whole number between 1 and 1000.')
    await type('gw-canary-order', '5')
    expect(button('Review manifest')).toBeTruthy()
    await click('Review manifest')
    for (const doc of documents()) {
      expect(doc.metadata.annotations['alb.ingress.kubernetes.io/order']).toBe('5')
    }
  })

  it('rejects a name already used by another Ingress and invalid paths', async () => {
    await openDialog()
    await type('gw-canary-name', 'tea-ingress')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('This name is already used by another Ingress.')
    await type('gw-canary-name', 'coffee-canary')
    // 路径校验只在自定义模式（无正式 Ingress 锁定）下适用。
    await setSelect('gw-canary-baseline', '')
    await setAria('Canary path', 'bad')
    expect(document.body.textContent).toContain('Path must start with "/".')
    await setAria('Canary path', '/')
    expect(button('Review manifest')).toBeTruthy()
  })

  it('pre-fills existing canary Ingresses per strategy group and updates via apply', async () => {
    state.ingresses = [baselineIngress, headerCanary, weightCanary]
    await openDialog()
    expect(input('gw-canary-name').value).toBe('coffee-canary')
    expect(input('gw-canary-header-key').value).toBe('location')
    expect(input('gw-canary-header-value').value).toBe('hz')
    expect((ariaControl('Canary weight percent') as HTMLInputElement).value).toBe('50')
    expect(document.body.textContent).toContain('demo.domain.ingress.top')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.lockMode).toBe(false)
    const docs = documents()
    expect(docs.map((d) => d.metadata.name)).toEqual(['coffee-canary-match', 'coffee-canary-weight'])
    expect(docs[1].metadata.annotations['alb.ingress.kubernetes.io/canary-weight']).toBe('50')
  })

  it('a single existing canary Ingress keeps its name on update', async () => {
    state.ingresses = [baselineIngress, weightCanary]
    await openDialog()
    expect(input('gw-canary-name').value).toBe('coffee-canary-weight')
    expect((ariaControl('Canary weight percent') as HTMLInputElement).value).toBe('50')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    const docs = documents()
    expect(docs).toHaveLength(1)
    expect(docs[0].metadata.name).toBe('coffee-canary-weight')
  })

  it('picking another baseline re-prefills host, path and class', async () => {
    state.ingresses = [baselineIngress, {
      metadata: { name: 'api-ingress', namespace: 'prod' },
      spec: {
        ingressClassName: 'alb',
        rules: [{ host: 'api.example.com', http: { paths: [{ path: '/v2', pathType: 'Exact', backend: { service: { name: 'tea-svc', port: { number: 80 } } } }] } }],
      },
    }]
    await openDialog()
    await setSelect('gw-canary-baseline', 'api-ingress')
    expect(document.body.textContent).toContain('api.example.com')
    expect(document.body.textContent).toContain('/v2')
    expect(document.body.textContent).toContain('Exact')
  })

  it('locks the routing rule to the baseline and keeps custom rules editable', async () => {
    await openDialog()
    expect(document.getElementById('gw-canary-host')).toBeNull()
    expect(document.body.textContent).toContain('Locked to the baseline Ingress: the canary must mirror its host, path and class.')
    // 切到自定义模式才出现自由输入，且可写入清单。
    await setSelect('gw-canary-baseline', '')
    expect(input('gw-canary-host').value).toBe('demo.domain.ingress.top')
    await type('gw-canary-host', 'custom.example.com')
    await click('Review manifest')
    expect(documents()[0].spec.rules[0].host).toBe('custom.example.com')
  })

  it('mirrors a picked rule of a multi-rule baseline and warns on mismatch', async () => {
    state.ingresses = [{
      metadata: { name: 'multi-ingress', namespace: 'prod' },
      spec: {
        ingressClassName: 'alb',
        rules: [
          { host: 'a.example.com', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'tea-svc', port: { number: 80 } } } }] } },
          { host: 'b.example.com', http: { paths: [{ path: '/v2', pathType: 'Exact', backend: { service: { name: 'tea-svc', port: { number: 80 } } } }] } },
        ],
      },
    }]
    await openDialog()
    await setSelect('gw-canary-baseline', 'multi-ingress')
    const picker = ariaControl('Canary baseline rule') as HTMLSelectElement
    expect(picker.value).toBe('0')
    await setAria('Canary baseline rule', '1')
    expect(document.body.textContent).toContain('b.example.com')
    expect(document.body.textContent).toContain('/v2')
    await click('Review manifest')
    expect(documents()[0].spec.rules[0]).toMatchObject({ host: 'b.example.com', http: { paths: [expect.objectContaining({ path: '/v2', pathType: 'Exact' })] } })
    // 存量灰度路径与正式规则失配：给出警告而非静默改写。
    state.ingresses = [baselineIngress, { ...weightCanary, spec: { ingressClassName: 'alb', rules: [{ host: 'demo.domain.ingress.top', http: { paths: [{ ...canaryPath, path: '/other' }] } }] } }]
    await act(async () => root.unmount())
    root = createRoot(container)
    await openDialog()
    expect(document.body.textContent).toContain('The current rule matches no rule of the baseline Ingress, so the canary will not take effect.')
  })

  it('keeps an edited YAML draft when returning to setup unchanged', async () => {
    await openDialog()
    await click('Review manifest')
    const edited = `${editor.props.initialYaml}# hand-edited\n`
    await act(async () => editor.props.onBack(edited))
    expect(document.body.textContent).toContain('Traffic preview')
    await click('Review manifest')
    expect(editor.props.initialYaml).toBe(edited)
  })

  it('opens the written Ingress through the host callback', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => editor.props.onCreated({ kind: 'Ingress', namespace: 'prod', name: 'coffee-canary', created: true }))
    expect(opened).toEqual([{ kind: 'ingresses', namespace: 'prod', name: 'coffee-canary', group: 'networking.k8s.io' }])
    expect(document.body.textContent).not.toContain('Traffic preview')
  })
})