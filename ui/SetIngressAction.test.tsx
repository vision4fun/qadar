// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SetIngressAction } from './SetIngressAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// The shared review dialog and the list queries are upstream wiring: stub them
// and capture what the guided flow hands over.
const state = vi.hoisted(() => ({
  services: [] as any[] | undefined, ingresses: [] as any[] | undefined, deployments: [] as any[],
  classes: [] as { metadata: { name: string }; spec: { controller: string } }[] | undefined,
  classReadError: false,
  classFetching: false,
  classCoverage: 'complete' as 'complete' | 'partial',
  discovery: [] as Array<{ group: string; name: string; version: string }> | undefined,
  discoveryError: false,
  discoveryFetching: false,
  certs: [] as any[],
  issuers: [] as any[],
  clusterIssuers: [] as any[],
  clusterIssuerError: false,
  secrets: [] as any[],
}))
const editor: { props: any } = { props: null }
vi.mock('@radar-web/api/apiResources', () => ({
  useAPIResources: () => ({
    data: state.discovery, isError: state.discoveryError, isFetching: state.discoveryFetching, refetch: vi.fn(),
  }),
}))
vi.mock('@radar-web/api/client', () => ({
  useResources: (kind: string) => kind === 'ingressclasses' ? {
    data: state.classes,
    isError: state.classReadError,
    isFetching: state.classFetching,
    coverage: { status: state.classCoverage },
  } : {
    data: kind === 'services' ? state.services
      : kind === 'ingresses' ? state.ingresses
        : kind === 'deployments' ? state.deployments
          : kind === 'certificates' ? state.certs
            : kind === 'issuers' ? state.issuers
              : kind === 'clusterissuers' ? state.clusterIssuers
                : kind === 'secrets' ? state.secrets : [],
    isLoading: (kind === 'services' && state.services === undefined) || (kind === 'ingresses' && state.ingresses === undefined),
    isError: kind === 'clusterissuers' && state.clusterIssuerError,
    coverage: { status: 'complete' },
    refetch: vi.fn(),
  },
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
  metadata: { name: 'nginx', namespace: 'prod' },
  spec: {
    template: {
      metadata: { labels: { app: 'nginx' } },
      spec: { containers: [{ name: 'nginx', image: 'nginx:1.25', ports: [{ name: 'http', containerPort: 80, protocol: 'TCP' }] }] },
    },
  },
}
const albClass = (name: string) => ({ metadata: { name }, spec: { controller: 'ingress.k8s.alibabacloud/alb' } })
const nginxClass = (name: string) => ({ metadata: { name }, spec: { controller: 'k8s.io/ingress-nginx' } })
const workloadService = {
  metadata: { name: 'nginx-svc', namespace: 'prod' },
  spec: { selector: { app: 'nginx' }, ports: [{ name: 'http', port: 80, targetPort: 80, protocol: 'TCP' }] },
}

const alternateService = {
  metadata: { name: 'alternate-svc', namespace: 'prod' },
  spec: { selector: { app: 'alternate' }, ports: [{ name: 'http-alt', port: 8080 }, { name: 'https-alt', port: 8443 }] },
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: { kind: string; namespace: string; name: string; group?: string }[]

beforeEach(() => {
  editor.props = null
  state.services = [workloadService]
  state.ingresses = []
  state.deployments = []
  state.classes = [nginxClass('nginx'), albClass('alb')]
  state.classReadError = false
  state.classFetching = false
  state.classCoverage = 'complete'
  state.discovery = ['certificates', 'issuers', 'clusterissuers'].map(name => ({ group: 'cert-manager.io', name, version: 'v1' }))
  state.discoveryError = false
  state.discoveryFetching = false
  state.certs = []
  state.issuers = []
  state.clusterIssuers = []
  state.clusterIssuerError = false
  state.secrets = [{ metadata: { name: 'app-tls' }, type: 'kubernetes.io/tls' }]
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
    root.render(<SetIngressAction data={data} namespace="prod" name="nginx" onOpenResource={(r) => opened.push(r)} />)
  })
}

async function openDialog(data: any = workload) {
  await render(data)
  await act(async () => (container.querySelector('[aria-label="Set Ingress"]') as HTMLButtonElement).click())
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
  const el = document.getElementById(id)
  if (!el) throw new Error(`input not found: ${id}`)
  return el as HTMLInputElement
}

function classSelect(): HTMLSelectElement {
  const el = document.getElementById('gw-set-ingress-class')
  if (!(el instanceof HTMLSelectElement)) throw new Error('Ingress Class select not found')
  return el
}

async function pickClass(name: string) {
  const el = classSelect()
  await act(async () => {
    el.value = name
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function type(id: string, value: string) {
  const el = input(id)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function control(label: string): HTMLInputElement | HTMLSelectElement {
  const wrapper = [...document.body.querySelectorAll('label')].find((l) => l.textContent?.trim() === label)
  const el = wrapper?.querySelector('input, select')
  if (!el) throw new Error(`field not found: ${label}`)
  return el as HTMLInputElement
}

async function check(label: string) {
  await act(async () => (control(label) as HTMLInputElement).click())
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

// 可检索选择器：聚焦展开面板，输入短键名过滤后点选目标项。
async function addAnnotation(key: string) {
  await act(async () => input('gw-alb-annotation-search').focus())
  await type('gw-alb-annotation-search', key.replace('alb.ingress.kubernetes.io/', ''))
  const item = document.body.querySelector(`[data-annotation="${key}"]`) as HTMLButtonElement | null
  if (!item) throw new Error(`annotation option not found: ${key}`)
  await act(async () => item.click())
}

describe('SetIngressAction', () => {
  it('shows the entry only for workloads with a pod template', async () => {
    await render({ metadata: { name: 'nginx', namespace: 'prod' } })
    expect(container.querySelector('[aria-label="Set Ingress"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render()
    expect(container.querySelector('[aria-label="Set Ingress"]')).toBeTruthy()
  })

  it('resolves workloadRef Rollouts to the referenced Deployment', async () => {
    const rollout = {
      apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
      metadata: { name: 'nginx-rollout', namespace: 'prod' },
      spec: { workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'nginx' } },
    }
    await render(rollout)
    expect(container.querySelector('[aria-label="Set Ingress"]')).toBeNull()
    state.deployments = [{ ...workload, apiVersion: 'apps/v1', kind: 'Deployment' }]
    await openDialog(rollout)
    expect(document.body.textContent).toContain('The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.')
    expect(input('gw-set-ingress-name').value).toBe('nginx-ingress')
    expect((ariaControl('Backend service 1-1') as HTMLSelectElement).value).toBe('nginx-svc')
  })

  it('pre-fills the backend and the only ALB class by its real name and creates in strict mode', async () => {
    state.classes = [nginxClass('alb'), albClass('public-gateway')]
    await openDialog()
    expect(input('gw-set-ingress-name').value).toBe('nginx-ingress')
    expect(classSelect().value).toBe('public-gateway')
    expect([...classSelect().options].map((option) => option.value)).toEqual(['', 'public-gateway'])
    expect(document.getElementById('gw-alb-annotation-search')).toBeTruthy()
    expect((ariaControl('Backend service 1-1') as HTMLSelectElement).value).toBe('nginx-svc')
    expect((ariaControl('Backend port 1-1') as HTMLInputElement).value).toBe('80')
    expect((ariaControl('Rule path 1-1') as HTMLInputElement).value).toBe('/')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('create')
    expect(editor.props.lockMode).toBe(true)
    const manifest = yaml.parse(editor.props.initialYaml)
    expect(manifest.apiVersion).toBe('networking.k8s.io/v1')
    expect(manifest.kind).toBe('Ingress')
    expect(manifest.metadata).toEqual({ name: 'nginx-ingress', namespace: 'prod' })
    expect(manifest.spec.ingressClassName).toBe('public-gateway')
    expect(manifest.spec.rules).toEqual([{
      http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'nginx-svc', port: { number: 80 } } } }] },
    }])
    expect(manifest.spec.tls).toBeUndefined()
  })

  it('shows editable backend labels and uses the chosen Service and port in the manifest', async () => {
    state.services = [alternateService, workloadService]
    await openDialog()
    const service = ariaControl('Backend service 1-1') as HTMLSelectElement
    const port = ariaControl('Backend port 1-1') as HTMLInputElement
    expect(service.labels?.[0].firstElementChild?.textContent).toBe('Backend Service')
    expect(port.labels?.[0].firstElementChild?.textContent).toBe('Backend port')
    expect(service.value).toBe('nginx-svc')
    expect(port.value).toBe('80')
    expect(document.body.textContent).toContain('The default backend comes from this workload and can be changed.')
    await setAria('Backend service 1-1', 'alternate-svc')
    expect(port.value).toBe('8080')
    expect([...port.list!.options].map((option) => option.value)).toEqual(['8080', 'http-alt', '8443', 'https-alt'])
    await setAria('Backend port 1-1', 'https-alt')
    await addAnnotation('alb.ingress.kubernetes.io/rule-direction.{svcName}')
    expect(ariaControl('Annotation service 1').value).toBe('alternate-svc')
    await click('Review manifest')
    expect(yaml.parse(editor.props.initialYaml).spec.rules[0].http.paths[0].backend.service).toEqual({
      name: 'alternate-svc', port: { name: 'https-alt' },
    })
  })

  it('allows manual selection when no Service matches the workload', async () => {
    state.services = [alternateService]
    await openDialog()
    expect(ariaControl('Backend service 1-1').value).toBe('')
    expect(ariaControl('Backend port 1-1').value).toBe('')
    expect(button('Review manifest')).toBeUndefined()
    await setAria('Backend service 1-1', 'alternate-svc')
    expect(ariaControl('Backend port 1-1').value).toBe('8080')
    expect(button('Review manifest')).toBeTruthy()
  })

  it('waits for the initial backend inventory before prefilling and keeps the draft on refresh', async () => {
    state.services = undefined
    state.ingresses = undefined
    await openDialog()
    expect(document.body.textContent).toContain('Loading Services and Ingresses…')
    state.services = [workloadService, alternateService]
    state.ingresses = []
    await render()
    expect(ariaControl('Backend service 1-1').value).toBe('nginx-svc')
    await setAria('Backend service 1-1', 'alternate-svc')
    await setAria('Backend port 1-1', '8443')
    state.ingresses = [{ spec: { rules: [{ http: { paths: [{ backend: { service: { name: 'nginx-svc' } } }] } }] } }]
    await render()
    expect(ariaControl('Backend service 1-1').value).toBe('alternate-svc')
    expect(ariaControl('Backend port 1-1').value).toBe('8443')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('create')
  })

  it('requires a choice among multiple ALB classes and carries host, pathType and named ports', async () => {
    state.classes = [albClass('public-gateway'), nginxClass('alb'), albClass('internal-gateway')]
    await openDialog()
    expect(classSelect().value).toBe('')
    expect([...classSelect().options].map((option) => option.value)).toEqual(['', 'internal-gateway', 'public-gateway'])
    expect(button('Review manifest')).toBeUndefined()
    expect(document.getElementById('gw-set-ingress-class-status')?.textContent).toBe('Select an ALB IngressClass.')
    await pickClass('internal-gateway')
    await click('Add rule')
    await type('gw-set-ingress-host-2', 'api.example.com')
    await setAria('Backend service 2-1', 'nginx-svc')
    await setAria('Path type 2-1', 'Exact')
    await setAria('Backend port 2-1', 'http')
    await click('Review manifest')
    const manifest = yaml.parse(editor.props.initialYaml)
    expect(manifest.spec.ingressClassName).toBe('internal-gateway')
    expect(manifest.spec.rules[1]).toEqual({
      host: 'api.example.com',
      http: { paths: [{ path: '/', pathType: 'Exact', backend: { service: { name: 'nginx-svc', port: { name: 'http' } } } }] },
    })
  })

  it('advanced configuration adds catalog ALB annotations on demand with defaults', async () => {
    await openDialog()
    // 默认网关即 ALB，高级配置分区打开弹窗即可见。
    expect(document.getElementById('gw-alb-annotation-search')).toBeTruthy()
    // 展开选择器即可看到每条注解的用途说明。
    await act(async () => input('gw-alb-annotation-search').focus())
    const item = document.body.querySelector('[data-annotation="alb.ingress.kubernetes.io/healthcheck-enabled"]')
    expect(item?.textContent).toContain('Enable health checks for the backend server group.')
    await addAnnotation('alb.ingress.kubernetes.io/healthcheck-enabled')
    expect((ariaControl('Annotation value 1') as HTMLSelectElement).value).toBe('false')
    expect(document.body.textContent).toContain('Default: false')
    expect(document.body.textContent).toContain('Enable health checks for the backend server group.')
    await setAria('Annotation value 1', 'true')
    await addAnnotation('alb.ingress.kubernetes.io/backend-scheduler')
    await setAria('Annotation value 2', 'sch')
    await click('Review manifest')
    expect(yaml.parse(editor.props.initialYaml).metadata.annotations).toEqual({
      'alb.ingress.kubernetes.io/healthcheck-enabled': 'true',
      'alb.ingress.kubernetes.io/backend-scheduler': 'sch',
    })
  })

  it('validates advanced annotation values and allows custom combo input', async () => {
    await openDialog()
    await click('ALB Ingress')
    await addAnnotation('alb.ingress.kubernetes.io/order')
    expect((ariaControl('Annotation value 1') as HTMLInputElement).value).toBe('10')
    expect(document.body.textContent).toContain('Range: 1–1000')
    await setAria('Annotation value 1', '2000')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('must be between 1 and 1000.')
    await setAria('Annotation value 1', '5')
    await addAnnotation('alb.ingress.kubernetes.io/listen-ports')
    await setAria('Annotation value 2', 'not json')
    expect(document.body.textContent).toContain('enter a valid JSON value.')
    await setAria('Annotation value 2', '[{"HTTP": 8080}]')
    expect(button('Review manifest')).toBeTruthy()
    await click('Review manifest')
    const annotations = yaml.parse(editor.props.initialYaml).metadata.annotations
    expect(annotations['alb.ingress.kubernetes.io/order']).toBe('5')
    expect(annotations['alb.ingress.kubernetes.io/listen-ports']).toBe('[{"HTTP": 8080}]')
  })

  it('parametrized annotations resolve the backend service into the key', async () => {
    await openDialog()
    await click('ALB Ingress')
    await addAnnotation('alb.ingress.kubernetes.io/rule-direction.{svcName}')
    expect((ariaControl('Annotation service 1') as HTMLInputElement).value).toBe('nginx-svc')
    expect((ariaControl('Annotation value 1') as HTMLSelectElement).value).toBe('Request')
    await click('Review manifest')
    expect(yaml.parse(editor.props.initialYaml).metadata.annotations).toEqual({
      'alb.ingress.kubernetes.io/rule-direction.nginx-svc': 'Request',
    })
  })

  it('splits existing ALB annotations into advanced rows and keeps unknown ones free-form', async () => {
    state.ingresses = [{
      metadata: {
        name: 'nginx-ing', namespace: 'prod',
        annotations: {
          'alb.ingress.kubernetes.io/healthcheck-enabled': 'true',
          'alb.ingress.kubernetes.io/conditions.tea-svc': '[{"type": "Path"}]',
          'custom.example.com/note': 'keep',
        },
      },
      spec: {
        ingressClassName: 'alb',
        rules: [{ http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'nginx-svc', port: { number: 80 } } } }] } }],
      },
    }]
    await openDialog()
    expect((ariaControl('Annotation value 1') as HTMLSelectElement).value).toBe('true')
    expect((ariaControl('Annotation service 2') as HTMLInputElement).value).toBe('tea-svc')
    expect((ariaControl('Annotation value 2') as HTMLTextAreaElement).value).toBe('[{"type": "Path"}]')
    expect((ariaControl('annotation key 1') as HTMLInputElement).value).toBe('custom.example.com/note')
    await click('Review manifest')
    expect(yaml.parse(editor.props.initialYaml).metadata.annotations).toEqual({
      'alb.ingress.kubernetes.io/healthcheck-enabled': 'true',
      'alb.ingress.kubernetes.io/conditions.tea-svc': '[{"type": "Path"}]',
      'custom.example.com/note': 'keep',
    })
  })

  it('rejects duplicate keys across advanced and free-form annotations', async () => {
    await openDialog()
    await click('ALB Ingress')
    await addAnnotation('alb.ingress.kubernetes.io/order')
    await click('Add')
    await setAria('annotation key 1', 'alb.ingress.kubernetes.io/order')
    await setAria('annotation value 1', '20')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('duplicate key.')
  })

  it('filters the annotation picker by both key and description', async () => {
    await openDialog()
    await click('ALB Ingress')
    await act(async () => input('gw-alb-annotation-search').focus())
    // 键名命中：cookie 同时命中 cookie 与 canary-by-cookie，无关项被过滤。
    await type('gw-alb-annotation-search', 'cookie')
    expect(document.body.querySelector('[data-annotation="alb.ingress.kubernetes.io/cookie"]')).toBeTruthy()
    expect(document.body.querySelector('[data-annotation="alb.ingress.kubernetes.io/canary-by-cookie"]')).toBeTruthy()
    expect(document.body.querySelector('[data-annotation="alb.ingress.kubernetes.io/order"]')).toBeNull()
    // 说明命中：搜描述词而非键名。
    await type('gw-alb-annotation-search', 'load balancing algorithm')
    expect(document.body.querySelector('[data-annotation="alb.ingress.kubernetes.io/backend-scheduler"]')).toBeTruthy()
    expect(document.body.querySelector('[data-annotation="alb.ingress.kubernetes.io/cookie"]')).toBeNull()
    // 中文界面下词典译文参与匹配，支持中文搜说明。
    ;(window as unknown as Record<string, unknown>).__RADAR_ZH_DICT = { 'Health check path.': '健康检查路径。' }
    await type('gw-alb-annotation-search', '健康检查路径')
    expect(document.body.querySelector('[data-annotation="alb.ingress.kubernetes.io/healthcheck-path"]')).toBeTruthy()
    delete (window as unknown as Record<string, unknown>).__RADAR_ZH_DICT
    // 无匹配空态；回车直接添加当前首项。
    await type('gw-alb-annotation-search', 'zzz-none')
    expect(document.body.textContent).toContain('No matching annotations.')
    await type('gw-alb-annotation-search', 'ssl-redirect')
    await act(async () => input('gw-alb-annotation-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect((ariaControl('Annotation value 1') as HTMLSelectElement).value).toBe('false')
  })

  it('TLS entries map hosts lines and secret names into spec.tls', async () => {
    await openDialog()
    await check('Enable TLS (HTTPS)')
    await setAria('TLS hosts 1', 'app.example.com\nwww.example.com')
    await type('gw-set-ingress-secret-1', 'app-tls')
    await click('Review manifest')
    expect(yaml.parse(editor.props.initialYaml).spec.tls).toEqual([
      { hosts: ['app.example.com', 'www.example.com'], secretName: 'app-tls' },
    ])
  })

  it('shows the installation hint and blocks review when no ALB IngressClass exists', async () => {
    state.classes = [nginxClass('alb')]
    await openDialog()
    expect(button('Nginx Ingress')).toBeUndefined()
    expect(button('APIG Ingress (TODO)')?.disabled).toBe(true)
    expect(classSelect().disabled).toBe(true)
    expect(classSelect().value).toBe('')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('install the ALB Ingress Controller in ACK')
  })

  it('waits for class discovery and preserves draft fields when the only class arrives', async () => {
    state.classes = undefined
    state.classFetching = true
    await openDialog()
    expect(document.body.textContent).toContain('Loading IngressClass resources')
    expect(document.body.textContent).not.toContain('install the ALB Ingress Controller')
    expect(button('Review manifest')).toBeUndefined()
    await type('gw-set-ingress-name', 'app-route')
    state.classes = [albClass('edge-gateway')]
    state.classFetching = false
    await render()
    expect(classSelect().value).toBe('edge-gateway')
    await click('Review manifest')
    expect(yaml.parse(editor.props.initialYaml)).toMatchObject({
      metadata: { name: 'app-route' }, spec: { ingressClassName: 'edge-gateway' },
    })
  })

  it('reports read errors or incomplete coverage without claiming the controller is missing', async () => {
    state.classes = []
    state.classReadError = true
    await openDialog()
    expect(document.body.textContent).toContain('Could not read IngressClass resources from this cluster.')
    expect(document.body.textContent).not.toContain('install the ALB Ingress Controller')
    expect(button('Review manifest')).toBeUndefined()
    state.classReadError = false
    state.classCoverage = 'partial'
    await render()
    expect(document.body.textContent).toContain('Could not read IngressClass resources from this cluster.')
    expect(document.body.textContent).not.toContain('install the ALB Ingress Controller')
    expect(button('Review manifest')).toBeUndefined()
  })

  it('gates review on path, backend and TLS completeness', async () => {
    await openDialog()
    await setAria('Rule path 1-1', 'bad')
    expect(document.body.textContent).toContain('path must start with')
    await setAria('Rule path 1-1', '/')
    await setAria('Backend service 1-1', '')
    expect(document.body.textContent).toContain('select the backend service.')
    await setAria('Backend service 1-1', 'nginx-svc')
    expect(button('Review manifest')).toBeTruthy()
    await check('Enable TLS (HTTPS)')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('enter at least one domain.')
    await setAria('TLS hosts 1', 'app.example.com')
    expect(document.body.textContent).toContain('enter the secret name.')
    await type('gw-set-ingress-secret-1', 'app-tls')
    expect(button('Review manifest')).toBeTruthy()
  })

  it('pre-fills an existing Ingress routing to the workload Service and updates via apply', async () => {
    state.classes = [albClass('alb'), albClass('internal-gateway')]
    state.ingresses = [{
      metadata: { name: 'nginx-ing', namespace: 'prod' },
      spec: {
        ingressClassName: 'internal-gateway',
        rules: [{ host: 'app.example.com', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'nginx-svc', port: { number: 80 } } } }] } }],
        tls: [{ hosts: ['app.example.com'], secretName: 'app-tls' }],
      },
    }]
    await openDialog()
    expect(input('gw-set-ingress-name').value).toBe('nginx-ing')
    expect(classSelect().value).toBe('internal-gateway')
    expect(input('gw-set-ingress-host-1').value).toBe('app.example.com')
    expect((control('Enable TLS (HTTPS)') as HTMLInputElement).checked).toBe(true)
    expect(input('gw-set-ingress-secret-1').value).toBe('app-tls')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.lockMode).toBe(false)
    const manifest = yaml.parse(editor.props.initialYaml)
    expect(manifest.spec.ingressClassName).toBe('internal-gateway')
    expect(manifest.spec.tls).toEqual([{ hosts: ['app.example.com'], secretName: 'app-tls' }])
  })

  it('keeps an edited YAML draft when returning to setup unchanged', async () => {
    await openDialog()
    await click('Review manifest')
    const edited = `${editor.props.initialYaml}# hand-edited\n`
    await act(async () => editor.props.onBack(edited))
    expect(document.body.textContent).toContain('TLS configuration')
    await click('Review manifest')
    expect(editor.props.initialYaml).toBe(edited)
  })

  it('opens the written Ingress through the host callback', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => editor.props.onCreated({ kind: 'Ingress', namespace: 'prod', name: 'nginx-ingress', created: true }))
    expect(opened).toEqual([{ kind: 'ingresses', namespace: 'prod', name: 'nginx-ingress', group: 'networking.k8s.io' }])
    expect(document.body.textContent).not.toContain('TLS configuration')
  })
})

const production = 'https://acme-v02.api.letsencrypt.org/directory'
const readyIssuer = (name: string, solvers: object[], server = production) => ({
  metadata: { name, generation: 1 },
  spec: { acme: { server, solvers } },
  status: { conditions: [{ type: 'Ready', status: 'True', observedGeneration: 1 }] },
})
const publicSolver = { http01: { ingress: { ingressClassName: 'alb' } } }
const dnsSolver = { selector: { dnsZones: ['example.com'] }, dns01: { webhook: { solverName: 'alidns' } } }

async function startCertificate(host = 'app.example.com') {
  await openDialog()
  await type('gw-set-ingress-host-1', host)
  await click('Request Let’s Encrypt certificate')
}

const issuerChoices = () => [...(ariaControl('Let’s Encrypt issuer') as HTMLSelectElement).options].map(option => option.value)

describe('Let’s Encrypt in Set Ingress', () => {
  it('keeps manual TLS available when the Certificate API is missing, and does not offer to install it', async () => {
    state.discovery = []
    await startCertificate()
    expect(document.body.textContent).toContain('Ask your administrator to install cert-manager in this cluster.')
    expect(button('Review Certificate')).toBeUndefined()
    expect(button('Review manifest')).toBeUndefined()
    await click('Back to manual TLS')
    expect(button('Review manifest')).toBeTruthy()
  })

  it('does not mistake pending or failed discovery for a missing installation', async () => {
    state.discovery = []
    state.discoveryFetching = true
    await startCertificate()
    expect(document.body.textContent).toContain('Checking the cert-manager API…')
    state.discoveryFetching = false
    state.discoveryError = true
    await render()
    expect(document.body.textContent).toContain('Could not check whether the cert-manager API is available.')
    expect(document.body.textContent).not.toContain('install cert-manager')
  })

  it('issues a standalone HTTP-01 Certificate and binds only after the matching Certificate and TLS Secret are ready', async () => {
    state.clusterIssuers = [readyIssuer('letsencrypt-public', [publicSolver])]
    await startCertificate()
    expect(document.body.textContent).toContain('including at renewal')
    expect(button('Review manifest')).toBeUndefined()
    await click('Review Certificate')
    expect(editor.props).toMatchObject({ initialMode: 'create', lockMode: true })
    const cert = yaml.parse(editor.props.initialYaml)
    expect(cert).toEqual({
      apiVersion: 'cert-manager.io/v1', kind: 'Certificate', metadata: { name: 'nginx-ingress-le-tls', namespace: 'prod' },
      spec: {
        dnsNames: ['app.example.com'], secretName: 'nginx-ingress-le-tls',
        issuerRef: { group: 'cert-manager.io', kind: 'ClusterIssuer', name: 'letsencrypt-public' },
      },
    })
    await act(async () => {
      editor.props.onClose()
      editor.props.onCreated({ ...cert.metadata, kind: 'Certificate', apiVersion: cert.apiVersion, uid: 'uid-created', created: true })
    })
    expect(button('Review Certificate')).toBeUndefined()
    expect(button('Use issued certificate')).toBeUndefined()
    state.certs = [{ ...cert, metadata: { ...cert.metadata, uid: 'uid-created', generation: 2 }, status: {
      conditions: [{ type: 'Ready', status: 'True', observedGeneration: 1 }],
    } }]
    state.secrets.push({ metadata: { name: cert.spec.secretName }, type: 'kubernetes.io/tls' })
    await render()
    expect(button('Use issued certificate')).toBeUndefined()
    state.certs[0].status.conditions[0].observedGeneration = 2
    await render()
    await click('Use issued certificate')
    expect(opened).toEqual([])
    await click('Review manifest')
    const ingress = yaml.parse(editor.props.initialYaml)
    expect(ingress.kind).toBe('Ingress')
    expect(ingress.spec.tls).toEqual([{ hosts: ['app.example.com'], secretName: 'nginx-ingress-le-tls' }])
    expect(ingress.metadata.annotations).toBeUndefined()
  })

  it('supports private ALB DNS-01 through a namespaced issuer even when ClusterIssuer access is denied', async () => {
    state.classes = [albClass('private-gateway')]
    state.clusterIssuerError = true
    state.issuers = [readyIssuer('letsencrypt-private', [dnsSolver])]
    await startCertificate('*.example.com')
    expect(document.body.textContent).toContain('Wildcard domains require DNS-01.')
    expect(button('Review Certificate')).toBeUndefined()
    await setAria('ACME challenge', 'dns01')
    expect(issuerChoices()).toEqual(['', 'Issuer/letsencrypt-private'])
    await click('Review Certificate')
    expect(yaml.parse(editor.props.initialYaml).spec).toEqual({
      dnsNames: ['*.example.com'], secretName: 'nginx-ingress-le-tls',
      issuerRef: { group: 'cert-manager.io', kind: 'Issuer', name: 'letsencrypt-private' },
    })
  })

  it('excludes staging, wrong ALB classes and other challenges selected by a more specific solver', async () => {
    state.clusterIssuers = [
      readyIssuer('staging', [publicSolver], 'https://acme-staging-v02.api.letsencrypt.org/directory'),
      readyIssuer('other-class', [{ http01: { ingress: { ingressClassName: 'dev-alb' } } }]),
      readyIssuer('specific-dns', [publicSolver, { ...dnsSolver, selector: { dnsNames: ['app.example.com'] } }]),
      readyIssuer('public', [publicSolver]),
    ]
    await startCertificate()
    expect(issuerChoices()).toEqual(['', 'ClusterIssuer/public'])
    await setAria('ACME challenge', 'dns01')
    expect(issuerChoices()).toEqual(['', 'ClusterIssuer/specific-dns'])
  })

  it('resumes a ready Certificate and preserves TLS references for unrelated hosts', async () => {
    const name = 'nginx-ingress-le-tls'
    state.ingresses = [{
      metadata: { name: 'nginx-ingress', namespace: 'prod' },
      spec: {
        ingressClassName: 'alb',
        rules: [{ host: 'app.example.com', http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: 'nginx-svc', port: { number: 80 } } } }] } }],
        tls: [{ hosts: ['app.example.com', 'other.example.com'], secretName: 'app-tls' }],
      },
    }]
    state.clusterIssuers = [readyIssuer('letsencrypt-public', [publicSolver])]
    state.certs = [{
      metadata: { name, generation: 1 },
      spec: { dnsNames: ['app.example.com'], secretName: name, issuerRef: { kind: 'ClusterIssuer', name: 'letsencrypt-public' } },
      status: { conditions: [{ type: 'Ready', status: 'True', observedGeneration: 1 }] },
    }]
    await startCertificate()
    expect(button('Review Certificate')).toBeUndefined()
    expect(button('Use issued certificate')).toBeUndefined()
    state.secrets.push({ metadata: { name }, type: 'kubernetes.io/tls' })
    await render()
    await click('Use issued certificate')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    expect(yaml.parse(editor.props.initialYaml).spec.tls).toEqual([
      { hosts: ['other.example.com'], secretName: 'app-tls' },
      { hosts: ['app.example.com'], secretName: name },
    ])
  })

  it('does not request a Certificate into a pre-existing Secret', async () => {
    state.clusterIssuers = [readyIssuer('letsencrypt-public', [publicSolver])]
    state.secrets.push({ metadata: { name: 'nginx-ingress-le-tls' }, type: 'kubernetes.io/tls' })
    await startCertificate()
    expect(document.body.textContent).toContain('This Secret name is already in use.')
    expect(button('Review Certificate')).toBeUndefined()
    await type('gw-ingress-certificate-name', 'different-certificate')
    expect(button('Review Certificate')).toBeTruthy()
  })
})