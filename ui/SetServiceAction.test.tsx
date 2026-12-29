// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import yaml from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SetServiceAction, workloadTrafficServices } from './SetServiceAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// The shared review dialog and the services list query are upstream wiring:
// stub them and capture what the guided flow hands over.
const state = vi.hoisted(() => ({ services: [] as any[], deployments: [] as any[] }))
const editor: { props: any } = { props: null }
vi.mock('@radar-web/api/client', () => ({
  useResources: (kind: string) => ({ data: kind === 'deployments' ? state.deployments : state.services, isError: false }),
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

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let opened: { kind: string; namespace: string; name: string; group?: string }[]

beforeEach(() => {
  editor.props = null
  state.services = []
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
    root.render(<SetServiceAction data={data} namespace="prod" name="nginx" onOpenResource={(r) => opened.push(r)} />)
  })
}

async function openDialog(data: any = workload) {
  await render(data)
  await act(async () => (container.querySelector('[aria-label="Set Service"]') as HTMLButtonElement).click())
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

async function clickAria(label: string) {
  const el = document.body.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement | null
  if (!el) throw new Error(`aria button not found: ${label}`)
  await act(async () => el.click())
}

function nameInput(): HTMLInputElement {
  const el = document.getElementById('gw-set-service-name')
  if (!el) throw new Error('service name input not found')
  return el as HTMLInputElement
}

async function typeName(value: string) {
  const el = nameInput()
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

function ariaInput(label: string): HTMLInputElement {
  const el = document.body.querySelector(`[aria-label="${label}"]`)
  if (!el) throw new Error(`aria input not found: ${label}`)
  return el as HTMLInputElement
}

async function typeAria(label: string, value: string) {
  const el = ariaInput(label)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function pressedType(): string | undefined {
  return [...document.body.querySelectorAll('[aria-pressed="true"]')].map((b) => b.textContent?.trim()).find((t) => t?.includes('('))
}

describe('SetServiceAction', () => {
  it('shows the entry only for workloads with a pod template', async () => {
    await render({ metadata: { name: 'nginx', namespace: 'prod' } })
    expect(container.querySelector('[aria-label="Set Service"]')).toBeNull()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render()
    expect(container.querySelector('[aria-label="Set Service"]')).toBeTruthy()
  })

  it('creates a separate traffic Service instead of editing the StatefulSet governing Service', async () => {
    const sts = { ...workload, apiVersion: 'apps/v1', kind: 'StatefulSet', spec: { ...workload.spec, serviceName: 'nginx-svc' } }
    const dns = { metadata: { name: 'nginx-svc' }, spec: { clusterIP: 'None', selector: { app: 'nginx' } } }
    state.services = [dns]
    await openDialog(sts)
    expect(nameInput().value).toBe('nginx-traffic')
    await typeName('nginx-svc')
    expect(button('Review manifest')).toBeUndefined()
    await typeName('nginx-traffic')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('create')
    expect(yaml.parse(editor.props.initialYaml)).toMatchObject({ metadata: { name: 'nginx-traffic' }, spec: { type: 'ClusterIP', selector: { app: 'nginx' } } })
    expect(workloadTrafficServices([dns], sts)).toEqual([])
    const dnsWithPort = { ...dns, spec: { ...dns.spec, ports: [{ port: 80 }] } }
    expect(workloadTrafficServices([dnsWithPort], sts)).toEqual([dnsWithPort])
  })

  it('resolves workloadRef Rollouts to the referenced Deployment', async () => {
    const rollout = {
      apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
      metadata: { name: 'nginx-rollout', namespace: 'prod' },
      spec: { workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'nginx' } },
    }
    await render(rollout)
    expect(container.querySelector('[aria-label="Set Service"]')).toBeNull()
    state.deployments = [{ ...workload, apiVersion: 'apps/v1', kind: 'Deployment' }]
    await openDialog(rollout)
    expect(document.body.textContent).toContain('The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.')
    expect(nameInput().value).toBe('nginx-svc')
    expect(document.body.textContent).toContain('app=nginx')
    expect(ariaInput('Service port 1').value).toBe('80')
  })

  it('pre-fills selector and ports from the workload and creates in strict mode', async () => {
    await openDialog()
    expect(nameInput().value).toBe('nginx-svc')
    expect(pressedType()).toBe('Virtual cluster IP (ClusterIP)')
    // The selector is auto-derived from the workload and shown read-only.
    expect(document.body.textContent).toContain('app=nginx')
    expect(button('Use workload labels')).toBeUndefined()
    expect(ariaInput('Service port name 1').value).toBe('http')
    expect(ariaInput('Service port 1').value).toBe('80')
    expect(ariaInput('Target port 1').value).toBe('80')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('create')
    expect(editor.props.lockMode).toBe(true)
    const manifest = yaml.parse(editor.props.initialYaml)
    expect(manifest.kind).toBe('Service')
    expect(manifest.metadata).toEqual({ name: 'nginx-svc', namespace: 'prod' })
    expect(manifest.spec).toEqual({
      type: 'ClusterIP',
      selector: { app: 'nginx' },
      ports: [{ name: 'http', port: 80, targetPort: 80, protocol: 'TCP' }],
    })
  })

  it('headless forces ClusterIP and switching type clears headless', async () => {
    await openDialog()
    await check('Instance-to-instance service discovery (Headless Service)')
    await click('Review manifest')
    expect(yaml.parse(editor.props.initialYaml).spec.clusterIP).toBe('None')
    await act(async () => editor.props.onBack(editor.props.initialYaml))
    await click('Load balancing (LoadBalancer)')
    expect((control('Instance-to-instance service discovery (Headless Service)') as HTMLInputElement).checked).toBe(false)
    await click('Review manifest')
    const spec = yaml.parse(editor.props.initialYaml).spec
    expect(spec.type).toBe('LoadBalancer')
    expect(spec.clusterIP).toBeUndefined()
  })

  it('does not offer NodePort and falls back to ClusterIP for an existing NodePort Service', async () => {
    state.services = [{
      metadata: { name: 'nginx-svc', namespace: 'prod' },
      spec: { type: 'NodePort', selector: { app: 'nginx' }, ports: [{ name: 'http', port: 8080, targetPort: 80, protocol: 'TCP' }] },
    }]
    await openDialog()
    expect(button('Node port (NodePort)')).toBeUndefined()
    expect(pressedType()).toBe('Virtual cluster IP (ClusterIP)')
    await click('Review manifest')
    expect(yaml.parse(editor.props.initialYaml).spec.type).toBe('ClusterIP')
  })

  it('pre-fills an existing matching Service and updates it via apply', async () => {
    state.services = [{
      metadata: { name: 'nginx-svc', namespace: 'prod', labels: { team: 'web' }, annotations: { note: 'keep' } },
      spec: { type: 'LoadBalancer', selector: { app: 'nginx' }, ports: [{ name: 'http', port: 8080, targetPort: 80, protocol: 'TCP' }] },
    }]
    await openDialog()
    expect(nameInput().value).toBe('nginx-svc')
    expect(pressedType()).toBe('Load balancing (LoadBalancer)')
    expect(ariaInput('Service port 1').value).toBe('8080')
    expect(document.body.textContent).toContain('app=nginx')
    expect(ariaInput('label key 1').value).toBe('team')
    expect(ariaInput('annotation key 1').value).toBe('note')
    await click('Review manifest')
    expect(editor.props.initialMode).toBe('apply')
    expect(editor.props.lockMode).toBe(false)
    const manifest = yaml.parse(editor.props.initialYaml)
    expect(manifest.spec.type).toBe('LoadBalancer')
    expect(manifest.spec.ports).toEqual([{ name: 'http', port: 8080, targetPort: 80, protocol: 'TCP' }])
    expect(manifest.metadata.labels).toEqual({ team: 'web' })
    expect(manifest.metadata.annotations).toEqual({ note: 'keep' })
  })

  it('gates review on port mappings and restores workload-derived rows on demand', async () => {
    await openDialog()
    await clickAria('Remove port mapping 1')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('Add at least one port mapping.')
    expect(button('From workload ports')).toBeUndefined()
    await click('Add port mapping')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('Port mapping 1: enter the service port.')
    await typeAria('Service port 1', '8080')
    expect(document.body.textContent).toContain('Port mapping 1: enter the container port.')
    await typeAria('Target port 1', '80')
    expect(button('Review manifest')).toBeTruthy()
    await typeName('Bad_Name')
    expect(button('Review manifest')).toBeUndefined()
    expect(document.body.textContent).toContain('lowercase')
    await typeName('nginx-svc')
    expect(button('Review manifest')).toBeTruthy()
  })

  it('keeps an edited YAML draft when returning to setup unchanged', async () => {
    await openDialog()
    await click('Review manifest')
    const edited = `${editor.props.initialYaml}# hand-edited\n`
    await act(async () => editor.props.onBack(edited))
    expect(document.body.textContent).toContain('Service association')
    await click('Review manifest')
    expect(editor.props.initialYaml).toBe(edited)
  })

  it('opens the written Service through the host callback', async () => {
    await openDialog()
    await click('Review manifest')
    await act(async () => editor.props.onCreated({ kind: 'Service', namespace: 'prod', name: 'nginx-svc', created: true }))
    expect(opened).toEqual([{ kind: 'services', namespace: 'prod', name: 'nginx-svc', group: '' }])
    expect(document.body.textContent).not.toContain('Service association')
  })
})