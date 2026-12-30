// 工作负载动作栏的 "Set Service" 入口（Set image 左侧，网关补丁注入）。
// 参考 ACK 控制台"创建服务"弹窗：名称/类型切换（NodePort 方案已禁用）/Headless/服务关联
// （选择器，可一键引用工作负载标签）/端口映射（可从容器端口获取）/注解/标签。
// 已存在匹配该工作负载的 Service 时预填并走 apply 更新，否则 strict create；
// 审查仍复用上游共享 CreateResourceDialog（服务端 dry-run）。radar 零修改。
import { useState } from 'react'
import { Minus, Network } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, ConfirmDialog } from '@skyhook-io/k8s-ui'
import { validateRFC1123Label, validatePort } from '@skyhook-io/k8s-ui/utils/validators'
import { useResources } from '@radar-web/api/client'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import type { SelectedResource } from '@radar-web/types'
import { AddButton, CheckField, KvEditor, SectionCard, TextField, updateRow } from './deploymentFields'
import type { Kv } from './deploymentForm'
import { useWorkloadTarget } from './workloadTarget'

const MINI = 'w-full rounded-md border border-theme-border bg-theme-base px-2 py-1 text-xs text-theme-text-primary'
// NodePort 方案不允许使用，仅保留 ClusterIP / LoadBalancer。
const TYPES = ['ClusterIP', 'LoadBalancer'] as const
type ServiceType = typeof TYPES[number]

interface ServicePortRow { name: string; port: string; targetPort: string; protocol: 'TCP' | 'UDP' }
interface ServiceForm {
  name: string
  type: ServiceType
  headless: boolean
  selector: Kv[]
  ports: ServicePortRow[]
  annotations: Kv[]
  labels: Kv[]
}

export const podTemplate = (data: any) => data?.spec?.template ?? data?.spec?.jobTemplate?.spec?.template
export const kvFrom = (map: Record<string, string> | undefined): Kv[] =>
  Object.entries(map ?? {}).map(([key, value]) => ({ key, value }))
export const kvMap = (rows: Kv[]): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const row of rows) if (row.key.trim()) out[row.key.trim()] = row.value
  return out
}
const selectorMatches = (selector: Record<string, string> | undefined, labels: Record<string, string>): boolean =>
  Boolean(selector && Object.keys(selector).length > 0 && Object.entries(selector).every(([k, v]) => labels[k] === v))

function workloadPortRows(data: any): ServicePortRow[] {
  const containers = podTemplate(data)?.spec?.containers ?? []
  return containers.flatMap((c: any) => (c.ports ?? []).map((p: any) => ({
    name: p.name ?? '',
    port: String(p.containerPort ?? ''),
    targetPort: String(p.containerPort ?? ''),
    protocol: p.protocol === 'UDP' ? 'UDP' : 'TCP',
  })))
}

export function workloadPodLabels(data: any): Record<string, string> {
  return podTemplate(data)?.metadata?.labels ?? {}
}

function governingServiceOf(workload: any): string | undefined {
  return workload?.apiVersion === 'apps/v1' && workload?.kind === 'StatefulSet' ? workload.spec?.serviceName : undefined
}

/** 只提供 DNS 的治理 Service 没有可供 Ingress/Canary 选择的后端端口。 */
export function workloadTrafficServices(services: any[], workload: any): any[] {
  const governing = governingServiceOf(workload)
  return governing ? services.filter((s) => s.metadata?.name !== governing || s.spec?.ports?.length) : services
}

/** The Service whose selector is fully satisfied by the workload's Pod labels. */
export function matchWorkloadService(services: any[], podLabels: Record<string, string>): any {
  return (services ?? []).find((s: any) => selectorMatches(s?.spec?.selector, podLabels))
}

export function kvIssue(rows: Kv[], what: string): string | undefined {
  for (const row of rows) {
    if (!row.key.trim() && row.value.trim()) return `Every ${what} needs a key.`
    if (row.key.trim() && !validateRFC1123Label(row.key.trim()).valid && !row.key.trim().includes('/')) {
      return `${what} key "${row.key.trim()}" is not a valid label key.`
    }
  }
  return undefined
}

function formIssue(form: ServiceForm): string | undefined {
  const name = form.name.trim()
  if (!name) return 'Enter a name for the Service.'
  const nameCheck = validateRFC1123Label(name)
  if (!nameCheck.valid) return nameCheck.error
  if (form.ports.length === 0) return 'Add at least one port mapping.'
  for (let i = 0; i < form.ports.length; i++) {
    const row = form.ports[i]
    const label = `Port mapping ${i + 1}`
    if (!row.port.trim()) return `${label}: enter the service port.`
    const portCheck = validatePort(row.port.trim())
    if (!portCheck.valid) return `${label}: ${portCheck.error}`
    if (!row.targetPort.trim()) return `${label}: enter the container port.`
    if (/^\d+$/.test(row.targetPort.trim())) {
      const targetCheck = validatePort(row.targetPort.trim())
      if (!targetCheck.valid) return `${label}: ${targetCheck.error}`
    } else if (!validateRFC1123Label(row.targetPort.trim()).valid) {
      return `${label}: container port must be a number or a port name.`
    }
    if (row.name.trim() && !validateRFC1123Label(row.name.trim()).valid) return `${label}: name must be a lowercase label.`
  }
  return kvIssue(form.annotations, 'annotation') ?? kvIssue(form.labels, 'label')
}

function buildService(form: ServiceForm, namespace: string): Record<string, unknown> {
  const annotations = kvMap(form.annotations)
  const labels = kvMap(form.labels)
  const selector = kvMap(form.selector)
  const spec: Record<string, unknown> = {
    type: form.type,
    ports: form.ports.map((row) => ({
      ...(row.name.trim() ? { name: row.name.trim() } : {}),
      port: Number(row.port.trim()),
      targetPort: /^\d+$/.test(row.targetPort.trim()) ? Number(row.targetPort.trim()) : row.targetPort.trim(),
      protocol: row.protocol,
    })),
  }
  if (form.headless) spec.clusterIP = 'None'
  if (Object.keys(selector).length) spec.selector = selector
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: form.name.trim(),
      namespace,
      ...(Object.keys(labels).length ? { labels } : {}),
      ...(Object.keys(annotations).length ? { annotations } : {}),
    },
    spec,
  }
}

export function SetServiceAction({ data, namespace, name, onOpenResource }: {
  /** The live workload object; the button hides for kinds without a pod template. */
  data: any
  namespace: string
  name: string
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  // workloadRef Rollout 解析到被引用 Deployment，其余负载直接用自身。
  const { target, viaRollout } = useWorkloadTarget(data, namespace)
  const podLabels = workloadPodLabels(target)
  const eligible = Boolean(podTemplate(target)) && !data?.metadata?.deletionTimestamp && !target?.metadata?.deletionTimestamp
  const services = useResources<any>('services', namespace, undefined, { enabled: eligible })
  const governingService = governingServiceOf(target)
  const candidates = services.data ?? []
  const existing = eligible ? matchWorkloadService(governingService ? candidates.filter((s) => s.metadata?.name !== governingService) : candidates, podLabels) : undefined
  if (!eligible) return null
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Set Service"
      className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
    >
      <Network className="w-3.5 h-3.5" />
      Set Service
    </button>
    {open && (
      <SetServiceDialog
        namespace={namespace}
        workloadName={target?.metadata?.name ?? name}
        podLabels={podLabels}
        workloadPorts={workloadPortRows(target)}
        governingService={governingService}
        existing={existing}
        viaRollout={viaRollout}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    )}
  </>
}

function SetServiceDialog({ namespace, workloadName, podLabels, workloadPorts, governingService, existing, viaRollout, onClose, onOpenResource }: {
  namespace: string
  workloadName: string
  podLabels: Record<string, string>
  workloadPorts: ServicePortRow[]
  governingService?: string
  existing: any
  viaRollout: boolean
  onClose: () => void
  onOpenResource: (resource: SelectedResource) => void
}) {
  const { connection } = useConnection()
  const [context] = useState(connection.context)
  const defaultName = `${workloadName.slice(0, 59).replace(/-+$/, '')}-svc`
  const [form, setForm] = useState<ServiceForm>(() => ({
    name: existing?.metadata?.name ?? (governingService === defaultName ? `${workloadName.slice(0, 55).replace(/-+$/, '')}-traffic` : defaultName),
    // 存量 NodePort Service 回落到 ClusterIP（NodePort 方案已禁用）。
    type: TYPES.includes(existing?.spec?.type) ? existing.spec.type : 'ClusterIP',
    headless: existing?.spec?.clusterIP === 'None',
    selector: kvFrom(existing?.spec?.selector ?? podLabels),
    ports: existing?.spec?.ports?.length
      ? existing.spec.ports.map((p: any) => ({
        name: p.name ?? '',
        port: String(p.port ?? ''),
        targetPort: String(p.targetPort ?? ''),
        protocol: p.protocol === 'UDP' ? 'UDP' : 'TCP',
      }))
      : workloadPorts.length ? workloadPorts : [{ name: '', port: '', targetPort: '', protocol: 'TCP' }],
    annotations: kvFrom(existing?.metadata?.annotations),
    labels: kvFrom(existing?.metadata?.labels),
  }))
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestForm, setManifestForm] = useState<ServiceForm | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context
  const issue = governingService === form.name.trim()
    ? 'Choose a different name from the StatefulSet governing Service.'
    : formIssue(form)

  const generate = (from: ServiceForm) => yaml.stringify(buildService(from, namespace))
  const review = () => {
    if (manifest !== null && manifestForm !== null) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      if (manifest !== generate(manifestForm)) { setReplace(true); return }
    }
    setManifest(generate(form))
    setManifestForm(form)
    setEditing(true)
  }
  const set = (patch: Partial<ServiceForm>) => setForm({ ...form, ...patch })
  const setPort = (index: number, patch: Partial<ServicePortRow>) => set({ ports: updateRow(form.ports, index, patch) })

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Set Service" subject={{ kind: 'Service', namespace, name: form.name || 'new service' }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { setManifest(generate(form)); setManifestForm(form); setReplace(false); setEditing(true) }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode={existing ? 'apply' : 'create'}
    lockMode={!existing}
    title={existing ? 'Update Service' : 'Create Service'}
    onCreated={(created) => onOpenResource({ kind: 'services', namespace: created.namespace, name: created.name, group: '' })}
  />

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : review}
    title={existing ? 'Update Service' : 'Create Service'}
    subject={{ kind: 'Service', namespace, name: form.name.trim() || 'new service' }}
    context={context || undefined}
    effect={existing
      ? 'Update the Service that selects this workload, then review the exact manifest before anything is written.'
      : 'Create a Service for this workload, then review the exact manifest before anything is written.'}
    confirmLabel="Review manifest"
    incompleteReason={issue}
    notes={[
      'Ports start from the workload; the selector always follows its Pod labels.',
      ...(governingService ? ['This action manages a traffic Service, not the StatefulSet governing Service.'] : []),
      existing ? 'The existing Service is updated with server-side apply.' : 'An existing Service will not be created twice.',
      ...(viaRollout ? ['The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.'] : []),
    ]}
  >
    <div className="space-y-3">
      <TextField id="gw-set-service-name" label="Service name" value={form.name} onChange={(name) => set({ name })} placeholder={`${workloadName}-svc`} />
      <div>
        <span className="text-xs font-medium text-theme-text-secondary">Service type</span>
        <div className="mt-1 flex" role="group" aria-label="Service type">
          {TYPES.map((type, i) => (
            <button
              key={type}
              type="button"
              aria-pressed={form.type === type}
              onClick={() => set({ type, headless: type === 'ClusterIP' ? form.headless : false })}
              className={`px-3 py-1.5 text-xs border border-theme-border ${i > 0 ? '-ml-px' : ''} ${form.type === type ? 'border-accent-text text-accent-text font-medium' : 'text-theme-text-secondary hover:text-theme-text-primary'}`}
            >
              {type === 'ClusterIP' ? 'Virtual cluster IP (ClusterIP)' : 'Load balancing (LoadBalancer)'}
            </button>
          ))}
        </div>
      </div>
      <CheckField label="Instance-to-instance service discovery (Headless Service)" checked={form.headless} onChange={(headless) => set({ headless, type: headless ? 'ClusterIP' : form.type })} />
      <SectionCard title="Service association" hint="Auto-referenced from this workload's Pod labels.">
        {/* Creation is scoped to this workload: the selector is derived, not edited. */}
        <div className="flex flex-wrap gap-1.5">
          {form.selector.map((row) => (
            <span key={row.key} className="rounded-md border border-theme-border bg-theme-elevated px-2 py-0.5 text-xs text-theme-text-secondary">
              {row.key}={row.value}
            </span>
          ))}
          {form.selector.length === 0 && <span className="text-xs text-theme-text-tertiary">No Pod labels on this workload.</span>}
        </div>
      </SectionCard>
      <SectionCard title="Port mappings" hint="Pre-filled from the container ports of this workload.">
        <div className="space-y-2">
          {form.ports.map((row, index) => (
            <div key={index} className="flex items-end gap-2">
              <div className="grid flex-1 gap-2 sm:grid-cols-4">
                <input aria-label={`Service port name ${index + 1}`} className={MINI} value={row.name} placeholder="Name" onChange={(e) => setPort(index, { name: e.target.value })} />
                <input aria-label={`Service port ${index + 1}`} className={MINI} value={row.port} placeholder="e.g. 8080" type="number" min={1} max={65535} onChange={(e) => setPort(index, { port: e.target.value })} />
                <input aria-label={`Target port ${index + 1}`} className={MINI} value={row.targetPort} placeholder="e.g. 8080" onChange={(e) => setPort(index, { targetPort: e.target.value })} />
                <select aria-label={`Service protocol ${index + 1}`} className={MINI} value={row.protocol} onChange={(e) => setPort(index, { protocol: e.target.value as 'TCP' | 'UDP' })}>
                  <option value="TCP">TCP</option>
                  <option value="UDP">UDP</option>
                </select>
              </div>
              <button type="button" aria-label={`Remove port mapping ${index + 1}`} onClick={() => set({ ports: form.ports.filter((_, i) => i !== index) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <AddButton label="Add port mapping" onClick={() => set({ ports: [...form.ports, { name: '', port: '', targetPort: '', protocol: 'TCP' }] })} />
        </div>
      </SectionCard>
      <SectionCard title="Annotations"><KvEditor rows={form.annotations} onChange={(annotations) => set({ annotations })} what="annotation" /></SectionCard>
      <SectionCard title="Labels"><KvEditor rows={form.labels} onChange={(labels) => set({ labels })} what="label" /></SectionCard>
    </div>
  </ActionConfirmDialog>
}