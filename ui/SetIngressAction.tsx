// 工作负载动作栏的 "Set Ingress" 入口（Set Service 左侧，网关补丁注入）。
// 参考 ACK 控制台"创建路由 Ingress"弹窗：名称/网关类型切换（Nginx 方案已禁用，
// APIG 标记 TODO 禁止选择）/Ingress Class/
// 规则（域名 + 路径映射：路径/pathType/服务/端口）/TLS 配置/注解/标签。
// ALB 网关额外提供"高级配置"：按 ACK《ALB Ingress 全量配置》文档固定全部
// 支持的 Annotation（见 albAnnotations.ts），按需添加、带说明与默认值提示，
// 有参考值的走下拉、允许自定义的走下拉+输入；灰度与自定义转发注解也在此按需添加。
// 后端服务自动识别关联当前工作负载的 Service 并预填；已存在路由到该 Service
// 的 Ingress 时预填并走 apply 更新，否则 strict create；审查复用上游共享
// CreateResourceDialog（服务端 dry-run）。radar 零修改。
import { useEffect, useRef, useState } from 'react'
import { Minus, Route } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, ConfirmDialog } from '@skyhook-io/k8s-ui'
import { validateRFC1123Label, validateRFC1123Subdomain, validatePort } from '@skyhook-io/k8s-ui/utils/validators'
import { useResources } from '@radar-web/api/client'
import { useAPIResources } from '@radar-web/api/apiResources'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import type { SelectedResource } from '@radar-web/types'
import { AddButton, CheckField, Field, KvEditor, SectionCard, TextField, updateRow } from './deploymentFields'
import type { Kv } from './deploymentForm'
import { kvFrom, kvIssue, kvMap, matchWorkloadService, podTemplate, workloadPodLabels, workloadTrafficServices } from './SetServiceAction'
import { useWorkloadTarget } from './workloadTarget'
import { ALB_ANNOTATIONS, ALB_GROUPS, albDef, albMap, albRowIssue, albRowKey, splitAlbAnnotations } from './albAnnotations'
import type { AlbAnnotationDef, AlbRow } from './albAnnotations'

const MINI = 'w-full rounded-md border border-theme-border bg-theme-base px-2 py-1 text-xs text-theme-text-primary'
const ALB_CONTROLLER = 'ingress.k8s.alibabacloud/alb'
const CERT_MANAGER = 'cert-manager.io'
const CERT_API = `${CERT_MANAGER}/v1`
const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory'
type ChallengeType = 'http01' | 'dns01'
interface CertCondition { type: string; status: string; observedGeneration?: number; message?: string }
interface CertResource {
  metadata: { name: string; uid?: string; generation?: number; deletionTimestamp?: string; ownerReferences?: { kind: string }[] }
  status?: { conditions?: CertCondition[] }
}
interface Solver {
  selector?: { dnsNames?: string[]; dnsZones?: string[]; matchLabels?: Record<string, string> }
  http01?: { ingress?: { ingressClassName?: string; class?: string; name?: string } }
  dns01?: Record<string, unknown>
}
interface CertIssuer extends CertResource { spec?: { acme?: { server?: string; solvers?: Solver[] } } }
interface ManagedCertificate extends CertResource {
  spec?: { dnsNames?: string[]; secretName?: string; issuerRef?: { name: string; kind?: string; group?: string } }
}
interface TlsSecret { metadata: { name: string }; type?: string }
const normalizedHosts = (hosts: string[]) => [...new Set(hosts.map(host => host.trim().toLowerCase()).filter(Boolean))].sort()

function readyCondition(resource: CertResource | undefined): CertCondition | undefined {
  return resource?.status?.conditions?.find(condition => condition.type === 'Ready')
}

function certificateReady(resource: CertResource | undefined): boolean {
  const ready = readyCondition(resource)
  return !!resource && !resource.metadata.deletionTimestamp && ready?.status === 'True' &&
    (ready.observedGeneration ?? 1) === (resource.metadata.generation ?? 1)
}

// 使用 apiVersion 固定的 Certificate，并按 cert-manager 的优先顺序匹配 solver。
// 此向导不向 Certificate 附加标签，因此跳过需要标签的 solver。
function solverForHost(issuer: CertIssuer, host: string): Solver | undefined {
  const dnsName = host.replace(/^\*\./, '')
  let chosen: Solver | undefined
  let highestRank = -1
  for (const solver of issuer.spec?.acme?.solvers ?? []) {
    const { dnsNames = [], dnsZones = [], matchLabels } = solver.selector ?? {}
    if (Object.keys(matchLabels ?? {}).length) continue
    if (dnsNames.length && !dnsNames.includes(host)) continue
    const zoneRank = dnsZones.reduce((rank, zone) => {
      const suffix = zone.replace(/\.$/, '').toLowerCase()
      return suffix && (dnsName === suffix || dnsName.endsWith(`.${suffix}`)) ? Math.max(rank, suffix.split('.').length) : rank
    }, 0)
    if (dnsZones.length && !zoneRank) continue
    const rank = dnsNames.length ? Infinity : zoneRank
    if (rank > highestRank) {
      highestRank = rank
      chosen = solver
    }
  }
  return chosen
}

function issuerSupports(issuer: CertIssuer, hosts: string[], challenge: ChallengeType, ingressClass: string): boolean {
  const ready = readyCondition(issuer)
  if (issuer.spec?.acme?.server?.replace(/\/$/, '') !== LETS_ENCRYPT || issuer.metadata.deletionTimestamp || ready?.status !== 'True' ||
    (ready.observedGeneration !== undefined && ready.observedGeneration !== issuer.metadata.generation)) return false
  return hosts.every(host => {
    const solver = solverForHost(issuer, host)
    if (challenge === 'dns01') return !!solver?.dns01
    const ingress = solver?.http01?.ingress
    return !host.startsWith('*.') && !!ingress && !ingress.name && (ingress.ingressClassName ?? ingress.class) === ingressClass
  })
}

interface IngressClassResource {
  metadata: { name: string }
  spec: { controller: string }
}
const PATH_TYPES = ['Prefix', 'Exact', 'ImplementationSpecific'] as const
type PathType = typeof PATH_TYPES[number]

interface PathRow { path: string; pathType: PathType; service: string; port: string }
interface RuleRow { host: string; paths: PathRow[] }
interface TlsRow { hosts: string; secret: string }
interface IngressForm {
  name: string
  ingressClassName: string
  rules: RuleRow[]
  tls: boolean
  tlsRows: TlsRow[]
  advanced: AlbRow[]
  annotations: Kv[]
  labels: Kv[]
}

const hostIssue = (host: string): string | undefined => {
  const trimmed = host.trim()
  if (!trimmed) return undefined
  const check = validateRFC1123Subdomain(trimmed.replace(/^\*\./, ''))
  return check.valid ? undefined : check.error
}

function formIssue(form: IngressForm): string | undefined {
  const name = form.name.trim()
  if (!name) return 'Enter a name for the Ingress.'
  const nameCheck = validateRFC1123Subdomain(name)
  if (!nameCheck.valid) return nameCheck.error
  if (form.rules.length === 0) return 'Add at least one rule.'
  for (let r = 0; r < form.rules.length; r++) {
    const rule = form.rules[r]
    const host = hostIssue(rule.host)
    if (host) return `Rule ${r + 1}: ${host}`
    if (rule.paths.length === 0) return `Rule ${r + 1}: add at least one path.`
    for (let p = 0; p < rule.paths.length; p++) {
      const row = rule.paths[p]
      const label = `Rule ${r + 1} path ${p + 1}`
      if (!row.path.trim().startsWith('/')) return `${label}: path must start with "/".`
      if (!row.service.trim()) return `${label}: select the backend service.`
      if (!row.port.trim()) return `${label}: enter the backend port.`
      if (/^\d+$/.test(row.port.trim())) {
        const portCheck = validatePort(row.port.trim())
        if (!portCheck.valid) return `${label}: ${portCheck.error}`
      } else if (!validateRFC1123Label(row.port.trim()).valid) {
        return `${label}: backend port must be a number or a port name.`
      }
    }
  }
  if (form.tls) {
    if (form.tlsRows.length === 0) return 'Add at least one TLS entry.'
    for (let i = 0; i < form.tlsRows.length; i++) {
      const row = form.tlsRows[i]
      const label = `TLS entry ${i + 1}`
      const hosts = row.hosts.split('\n').map((h) => h.trim()).filter(Boolean)
      if (hosts.length === 0) return `${label}: enter at least one domain.`
      for (const host of hosts) {
        const issue = hostIssue(host)
        if (issue) return `${label}: ${issue}`
      }
      if (!row.secret.trim()) return `${label}: enter the secret name.`
    }
  }
  for (const row of form.advanced) {
    const issue = albRowIssue(row)
    if (issue) return `Annotation ${albRowKey(row)}: ${issue}`
  }
  const seen = new Set<string>()
  for (const key of [...form.advanced.map(albRowKey), ...form.annotations.map((r) => r.key.trim())]) {
    if (!key) continue
    if (seen.has(key)) return `Annotation ${key}: duplicate key.`
    seen.add(key)
  }
  return kvIssue(form.annotations, 'annotation') ?? kvIssue(form.labels, 'label')
}

function buildIngress(form: IngressForm, namespace: string): Record<string, unknown> {
  const annotations = { ...albMap(form.advanced), ...kvMap(form.annotations) }
  const labels = kvMap(form.labels)
  const spec: Record<string, unknown> = {
    ingressClassName: form.ingressClassName.trim(),
    rules: form.rules.map((rule) => ({
      ...(rule.host.trim() ? { host: rule.host.trim() } : {}),
      http: {
        paths: rule.paths.map((row) => ({
          path: row.path.trim(),
          pathType: row.pathType,
          backend: {
            service: {
              name: row.service.trim(),
              port: /^\d+$/.test(row.port.trim()) ? { number: Number(row.port.trim()) } : { name: row.port.trim() },
            },
          },
        })),
      },
    })),
  }
  if (form.tls) {
    spec.tls = form.tlsRows.map((row) => ({
      hosts: row.hosts.split('\n').map((h) => h.trim()).filter(Boolean),
      secretName: row.secret.trim(),
    }))
  }
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: {
      name: form.name.trim(),
      namespace,
      ...(Object.keys(labels).length ? { labels } : {}),
      ...(Object.keys(annotations).length ? { annotations } : {}),
    },
    spec,
  }
}

export function SetIngressAction({ data, namespace, name, onOpenResource }: {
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
  const ingresses = useResources<any>('ingresses', namespace, 'networking.k8s.io', { enabled: eligible })
  const loadingRoutes = services.isLoading || ingresses.isLoading
  const trafficServices = workloadTrafficServices(services.data ?? [], target)
  const service = eligible ? matchWorkloadService(trafficServices, podLabels) : undefined
  // An Ingress already routing to this workload's Service is the one to edit.
  const existing = eligible && service
    ? (ingresses.data ?? []).find((ing: any) => ing?.spec?.rules?.some((r: any) =>
      r?.http?.paths?.some((p: any) => p?.backend?.service?.name === service.metadata?.name)))
    : undefined
  if (!eligible) return null
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Set Ingress"
      className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
    >
      <Route className="w-3.5 h-3.5" />
      Set Ingress
    </button>
    {open && (loadingRoutes ? (
      <ActionConfirmDialog
        open
        onClose={() => setOpen(false)}
        title="Set Ingress"
        subject={{ kind: 'Ingress', namespace, name: `${target?.metadata?.name ?? name}-ingress` }}
        effect="Loading Services and Ingresses…"
        onConfirm={undefined}
        confirmLabel="Review manifest"
      />
    ) : (
      <SetIngressDialog
        namespace={namespace}
        workloadName={target?.metadata?.name ?? name}
        services={trafficServices}
        service={service}
        existing={existing}
        viaRollout={viaRollout}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    ))}
  </>
}

function SetIngressDialog({ namespace, workloadName, services, service, existing: initialIngress, viaRollout, onClose, onOpenResource }: {
  namespace: string
  workloadName: string
  services: any[]
  service: any
  existing: any
  viaRollout: boolean
  onClose: () => void
  onOpenResource: (resource: SelectedResource) => void
}) {
  const { connection } = useConnection()
  const [context] = useState(connection.context)
  const [connectionId] = useState(connection.connectionId)
  // 列表后台刷新时不切换当前草稿的创建/更新模式。
  const [existing] = useState(initialIngress)
  const [certificateWizard, setCertificateWizard] = useState(false)
  const [challenge, setChallenge] = useState<ChallengeType>('http01')
  const [issuerKey, setIssuerKey] = useState('')
  const [certificateNameInput, setCertificateName] = useState<string>()
  const [certificateReview, setCertificateReview] = useState<string>()
  const [requested, setRequested] = useState<{ name: string; uid?: string }>()
  const [unexpectedCertificate, setUnexpectedCertificate] = useState(false)
  const classes = useResources<IngressClassResource>('ingressclasses', undefined, 'networking.k8s.io', { refetchOnMount: 'always' })
  const secrets = useResources<TlsSecret>('secrets', namespace, undefined, { refetchInterval: certificateWizard ? 5000 : false })
  const discovery = useAPIResources()
  const certificateAPI = (name: string) => discovery.data?.some(resource => resource.group === CERT_MANAGER && resource.version === 'v1' && resource.name === name)
  const certificatesServed = certificateAPI('certificates')
  const issuersServed = certificateAPI('issuers')
  const clusterIssuersServed = certificateAPI('clusterissuers')
  const issuers = useResources<CertIssuer>('issuers', namespace, CERT_MANAGER, { enabled: certificateWizard && !!issuersServed })
  const clusterIssuers = useResources<CertIssuer>('clusterissuers', undefined, CERT_MANAGER, { enabled: certificateWizard && !!clusterIssuersServed })
  const certificates = useResources<ManagedCertificate>('certificates', namespace, CERT_MANAGER, {
    enabled: certificateWizard && !!certificatesServed, refetchInterval: 5000, refetchOnMount: 'always',
  })
  const existingAnnotations = splitAlbAnnotations(existing?.metadata?.annotations)
  const [draft, setForm] = useState<IngressForm>(() => existing ? {
    name: existing.metadata?.name ?? '',
    ingressClassName: existing.spec?.ingressClassName ?? '',
    rules: (existing.spec?.rules ?? []).map((r: any) => ({
      host: r.host ?? '',
      paths: (r.http?.paths ?? []).map((p: any) => ({
        path: p.path ?? '/',
        pathType: PATH_TYPES.includes(p.pathType) ? p.pathType : 'Prefix',
        service: p.backend?.service?.name ?? '',
        port: String(p.backend?.service?.port?.number ?? p.backend?.service?.port?.name ?? ''),
      })),
    })),
    tls: Boolean(existing.spec?.tls?.length),
    tlsRows: (existing.spec?.tls ?? []).map((t: any) => ({ hosts: (t.hosts ?? []).join('\n'), secret: t.secretName ?? '' })),
    advanced: existingAnnotations.advanced,
    annotations: existingAnnotations.rest,
    labels: kvFrom(existing.metadata?.labels),
  } : {
    name: `${workloadName}-ingress`,
    ingressClassName: '',
    rules: [{
      host: '',
      paths: [{
        path: '/',
        pathType: 'Prefix',
        service: service?.metadata?.name ?? '',
        port: service?.spec?.ports?.[0] ? String(service.spec.ports[0].port) : '',
      }],
    }],
    tls: false,
    tlsRows: [],
    advanced: [],
    annotations: [],
    labels: [],
  })
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestForm, setManifestForm] = useState<IngressForm | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context || (!!connectionId && connectionId !== connection.connectionId)
  const albClasses = (classes.data ?? [])
    .filter((c) => c.spec?.controller === ALB_CONTROLLER && c.metadata?.name)
    .map((c) => c.metadata.name)
    .sort()
  // 新建时仅自动填入唯一候选；编辑时不静默替换原有 IngressClass。
  const ingressClassName = draft.ingressClassName || (!existing && albClasses.length === 1 ? albClasses[0] : '')
  const form = { ...draft, ingressClassName }
  const classSelected = albClasses.includes(ingressClassName)
  let classIssue: string | undefined
  if (classes.isError) {
    classIssue = 'Could not read IngressClass resources from this cluster.'
  } else if (!classes.data || (albClasses.length === 0 && classes.isFetching)) {
    classIssue = 'Loading IngressClass resources…'
  } else if (albClasses.length === 0) {
    classIssue = classes.coverage?.status === 'complete'
      ? 'No ALB IngressClass found. Ask your administrator to install the ALB Ingress Controller in ACK or configure an ALB IngressClass if it is already installed.'
      : 'Could not read IngressClass resources from this cluster.'
  } else if (!classSelected) {
    classIssue = ingressClassName
      ? 'The current Ingress Class is not an available ALB IngressClass.'
      : 'Select an ALB IngressClass.'
  }
  const issue = classIssue ?? formIssue(form)
  const certificateName = (certificateNameInput ?? `${form.name.trim().slice(0, 56).replace(/[-.]+$/, '')}-le-tls`).trim()
  const domains = normalizedHosts(form.rules.map(rule => rule.host))
  const domainIssue = !domains.length || domains.some(host => !host.includes('.') || hostIssue(host) || !/[a-z]/.test(host.split('.').at(-1) ?? ''))
    ? 'Enter a valid public DNS domain in the Ingress rules first.'
    : challenge === 'http01' && domains.some(host => host.startsWith('*.')) ? 'Wildcard domains require DNS-01.' : undefined
  const issuerOptions = ([
    ['Issuer', issuers], ['ClusterIssuer', clusterIssuers],
  ] as const).flatMap(([kind, query]) => query.isError ? [] : (query.data ?? [])
    .filter(issuer => !domainIssue && issuerSupports(issuer, domains, challenge, ingressClassName))
    .map(issuer => ({ kind, name: issuer.metadata.name, key: `${kind}/${issuer.metadata.name}` })))
  const selectedIssuer = issuerOptions.find(issuer => issuer.key === issuerKey) ?? (issuerKey ? undefined : issuerOptions.length === 1 ? issuerOptions[0] : undefined)
  const currentCert = certificates.isError ? undefined : certificates.data?.find(cert => cert.metadata.name === certificateName)
  const currentSecret = secrets.isError ? undefined : secrets.data?.find(secret => secret.metadata?.name === certificateName)
  const currentRef = currentCert?.spec?.issuerRef
  const matchingCert = currentCert && selectedIssuer && currentRef?.name === selectedIssuer.name &&
    (currentRef.kind ?? 'Issuer') === selectedIssuer.kind && (currentRef.group ?? CERT_MANAGER) === CERT_MANAGER &&
    currentCert.spec?.secretName === certificateName &&
    JSON.stringify(normalizedHosts(currentCert.spec?.dnsNames ?? [])) === JSON.stringify(domains) &&
    !currentCert.metadata.deletionTimestamp && !currentCert.metadata.ownerReferences?.some(ref => ref.kind === 'Ingress') &&
    (requested?.name !== certificateName || !requested.uid || currentCert.metadata.uid === requested.uid)
  const otherCertificateUsesSecret = certificates.data?.some(cert => cert.metadata.name !== certificateName && cert.spec?.secretName === certificateName)
  const usesShim = [...kvFrom(existing?.metadata?.annotations), ...form.annotations].some(({ key, value }) =>
    ['cert-manager.io/issuer', 'cert-manager.io/cluster-issuer', 'kubernetes.io/tls-acme'].includes(key.trim()) && value.trim() && value.trim() !== 'false')
  const installMessage = 'Certificate API not found. Ask your administrator to install cert-manager in this cluster.'
  const certificateIssue = discovery.isError ? 'Could not check whether the cert-manager API is available.'
    : !discovery.data || (discovery.isFetching && !certificatesServed) ? 'Checking the cert-manager API…'
    : !certificatesServed ? installMessage
    : classIssue ?? (usesShim ? 'This Ingress uses cert-manager annotations. Edit that configuration separately before using this wizard.' : undefined)
      ?? domainIssue ?? (!validateRFC1123Subdomain(certificateName).valid ? 'Enter a valid Certificate name.' : undefined)
      ?? (certificates.isError || secrets.isError || (certificates.data && certificates.coverage?.status !== 'complete') || (secrets.data && secrets.coverage?.status !== 'complete')
        ? 'Could not verify Certificate and Secret names in this namespace.' : undefined)
      ?? (!certificates.data || !secrets.data ? 'Checking Certificate and Secret names…' : undefined)
      ?? (otherCertificateUsesSecret || (currentSecret && !currentCert) ? 'This Secret name is already in use. Choose another Certificate name.' : undefined)
      ?? (!selectedIssuer && !issuerOptions.length
        ? ((issuersServed && issuers.isFetching) || (clusterIssuersServed && clusterIssuers.isFetching)
          ? 'Checking Let’s Encrypt issuers…'
          : issuers.isError || clusterIssuers.isError || issuers.coverage?.status === 'partial' || clusterIssuers.coverage?.status === 'partial'
            ? 'No compatible issuer is visible. Ask your administrator to configure one or check your access.'
            : 'No ready Let’s Encrypt issuer supports these domains and this challenge. Ask your administrator to configure one.') : undefined)
      ?? (!selectedIssuer ? 'Select a Let’s Encrypt issuer.' : undefined)
      ?? (currentCert && !matchingCert ? 'A different Certificate already uses this name. Choose another name.' : undefined)
      ?? (currentSecret && currentSecret.type !== 'kubernetes.io/tls' ? 'The issued Secret is not a TLS Secret.' : undefined)
  const canBindCertificate = !certificateIssue && matchingCert && certificateReady(currentCert) && !!currentSecret
  const requestInProgress = requested?.name === certificateName || !!currentCert
  const requestCertificate = () => {
    if (certificateIssue || requestInProgress || !selectedIssuer) return
    setUnexpectedCertificate(false)
    setCertificateReview(yaml.stringify({
      apiVersion: CERT_API, kind: 'Certificate', metadata: { name: certificateName, namespace },
      spec: { secretName: certificateName, issuerRef: { group: CERT_MANAGER, kind: selectedIssuer.kind, name: selectedIssuer.name }, dnsNames: domains },
    }))
  }

  const generate = (from: IngressForm) => yaml.stringify(buildIngress(from, namespace))
  const review = () => {
    if (manifest !== null && manifestForm !== null) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      if (manifest !== generate(manifestForm)) { setReplace(true); return }
    }
    setManifest(generate(form))
    setManifestForm(form)
    setEditing(true)
  }
  const set = (patch: Partial<IngressForm>) => setForm((current) => ({ ...current, ...patch }))
  const bindCertificate = () => {
    if (!canBindCertificate) return
    // 仅替换本次签发域名的 TLS 引用，保留原有其他域名和 Secret。
    const tlsRows = form.tls ? form.tlsRows.flatMap(row => {
      const hosts = row.hosts.split('\n')
      const remaining = hosts.filter(host => !domains.includes(host.trim().toLowerCase()))
      if (remaining.length === hosts.length) return [row]
      return remaining.some(host => host.trim()) ? [{ ...row, hosts: remaining.join('\n') }] : []
    }) : []
    set({ tls: true, tlsRows: [...tlsRows, { hosts: domains.join('\n'), secret: certificateName }] })
    setCertificateWizard(false)
  }
  const setRule = (index: number, patch: Partial<RuleRow>) => set({ rules: updateRow(form.rules, index, patch) })
  const setPath = (ruleIndex: number, pathIndex: number, patch: Partial<PathRow>) =>
    setRule(ruleIndex, { paths: updateRow(form.rules[ruleIndex].paths, pathIndex, patch) })
  // Picking a backend service adopts its first port, like the console does.
  const pickService = (ruleIndex: number, pathIndex: number, serviceName: string) => {
    const svc = services.find((s: any) => s.metadata?.name === serviceName)
    const first = svc?.spec?.ports?.[0]
    setPath(ruleIndex, pathIndex, { service: serviceName, port: first ? String(first.port) : '' })
  }
  // 新建默认使用 ALB；编辑时也显示已填的 ALB 注解，避免隐藏原有配置。
  const showAdvanced = !existing || classSelected || form.advanced.length > 0
  const usedKeys = new Set(form.advanced.map((r) => r.key))
  // 可检索选择器：过滤同时命中键名与说明；中文界面下说明已被词典汉化，
  // 故额外拿 __RADAR_ZH_DICT 的译文参与匹配，支持中文搜索。
  const [annoQuery, setAnnoQuery] = useState('')
  const [annoPickerOpen, setAnnoPickerOpen] = useState(false)
  const [annoActive, setAnnoActive] = useState(0)
  const annoPanelRef = useRef<HTMLDivElement>(null)
  const annoQueryLower = annoQuery.trim().toLowerCase()
  const zhDict = (window as unknown as { __RADAR_ZH_DICT?: Record<string, string> }).__RADAR_ZH_DICT
  const annoMatches = ALB_ANNOTATIONS.filter((d) => {
    if (!d.key.includes('{svcName}') && usedKeys.has(d.key)) return false
    if (!annoQueryLower) return true
    return d.key.toLowerCase().includes(annoQueryLower)
      || d.desc.toLowerCase().includes(annoQueryLower)
      || (zhDict?.[d.desc] ?? '').toLowerCase().includes(annoQueryLower)
  })
  useEffect(() => {
    annoPanelRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [annoActive, annoPickerOpen])
  const addAdvanced = (key: string) => {
    const def = albDef(key)
    if (!def) return
    const backends = new Set(form.rules.flatMap((rule) => rule.paths.map((path) => path.service).filter(Boolean)))
    const svc = def.key.includes('{svcName}') && backends.size === 1 ? [...backends][0] : ''
    set({ advanced: [...form.advanced, { key, svc, value: def.defaultValue ?? '' }] })
    setAnnoQuery('')
    setAnnoActive(0)
    setAnnoPickerOpen(false)
  }

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Set Ingress" subject={{ kind: 'Ingress', namespace, name: form.name || 'new ingress' }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (certificateReview !== undefined) return <CreateResourceDialog
    key="certificate-review"
    open
    onClose={() => setCertificateReview(undefined)}
    onBack={() => setCertificateReview(undefined)}
    backLabel="Back to setup"
    initialYaml={certificateReview}
    initialMode="create"
    lockMode
    title="Request Let’s Encrypt certificate"
    onCreated={(created) => {
      if (created.kind !== 'Certificate' || (created.apiVersion && created.apiVersion !== CERT_API) || created.namespace !== namespace || created.name !== certificateName) {
        setUnexpectedCertificate(true)
        return
      }
      setRequested({ name: created.name, uid: created.uid })
      void certificates.refetch()
      void secrets.refetch()
    }}
  />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { setManifest(generate(form)); setManifestForm(form); setReplace(false); setEditing(true) }} confirmDisabled={Boolean(issue)} details={issue} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode={existing ? 'apply' : 'create'}
    lockMode={!existing}
    title={existing ? 'Update Ingress' : 'Create Ingress'}
    onCreated={(created) => onOpenResource({ kind: 'ingresses', namespace: created.namespace, name: created.name, group: 'networking.k8s.io' })}
  />

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue || certificateWizard ? undefined : review}
    title={existing ? 'Update Ingress' : 'Create Ingress'}
    subject={{ kind: 'Ingress', namespace, name: form.name.trim() || 'new ingress' }}
    context={context || undefined}
    effect={existing
      ? 'Update the Ingress routing rules, then review the exact manifest before anything is written.'
      : 'Create an Ingress for this workload, then review the exact manifest before anything is written.'}
    confirmLabel="Review manifest"
    incompleteReason={classIssue ? undefined : issue}
    notes={[
      'Advanced configuration lists the supported ALB Ingress annotations.',
      ...(viaRollout ? ['The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.'] : []),
    ]}
  >
    <div className="space-y-3">
      <TextField id="gw-set-ingress-name" label="Ingress name" value={form.name} onChange={(name) => set({ name })} placeholder={`${workloadName}-ingress`} hint="1–253 characters: lowercase letters, digits, hyphens and dots." />
      <Field label="Namespace"><p className="mt-1 text-xs text-theme-text-primary">{namespace}</p></Field>
      <div>
        <span className="text-xs font-medium text-theme-text-secondary">Gateway type</span>
        <div className="mt-1 flex" role="group" aria-label="Gateway type">
          <button type="button" aria-pressed="true" className="px-3 py-1.5 text-xs border border-accent-text text-accent-text font-medium">ALB Ingress</button>
          <button type="button" disabled className="-ml-px px-3 py-1.5 text-xs border border-theme-border cursor-not-allowed opacity-50">APIG Ingress (TODO)</button>
        </div>
      </div>
      <Field label="Ingress Class">
        <select
          id="gw-set-ingress-class"
          className={`${MINI} mt-1 disabled:opacity-60`}
          value={ingressClassName}
          onChange={(e) => set({ ingressClassName: e.target.value })}
          disabled={classes.isError || albClasses.length === 0}
          aria-describedby={classIssue ? 'gw-set-ingress-class-status' : undefined}
        >
          <option value="" disabled>Select an ALB IngressClass</option>
          {ingressClassName && !classSelected && <option value={ingressClassName} disabled>{ingressClassName}</option>}
          {albClasses.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </Field>
      {classIssue && <p id="gw-set-ingress-class-status" role="status" className="text-xs text-theme-text-secondary">{classIssue}</p>}
      <div className="space-y-2">
        <span className="text-xs font-medium text-theme-text-secondary">Rules</span>
        {!existing && service && <p className="text-xs text-theme-text-secondary">The default backend comes from this workload and can be changed.</p>}
        {form.rules.map((rule, ri) => (
          <section key={ri} className="rounded-lg border border-theme-border p-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-semibold text-theme-text-primary">{`Rule ${ri + 1}`}</h4>
              <button type="button" aria-label={`Remove rule ${ri + 1}`} onClick={() => set({ rules: form.rules.filter((_, i) => i !== ri) })} className="rounded p-1 text-theme-text-tertiary hover:text-red-400">
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="mt-2 space-y-2">
              <TextField id={`gw-set-ingress-host-${ri + 1}`} label="Domain" value={rule.host} onChange={(host) => setRule(ri, { host })} placeholder="e.g. app.example.com · optional" />
              <div className="space-y-2">
                <span className="text-xs text-theme-text-tertiary">Path mappings</span>
                {rule.paths.map((row, pi) => {
                  const svc = services.find((s: any) => s.metadata?.name === row.service)
                  const pathId = `${ri + 1}-${pi + 1}`
                  const portsId = `gw-set-ingress-ports-${pathId}`
                  return (
                    <div key={pi} className="space-y-2 rounded-md border border-theme-border bg-theme-surface p-2">
                      <div className="flex items-end gap-2">
                        <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                          <Field label="Path">
                            <input aria-label={`Rule path ${pathId}`} className={`${MINI} mt-1`} value={row.path} placeholder="/" onChange={(e) => setPath(ri, pi, { path: e.target.value })} />
                          </Field>
                          <Field label="Path type">
                            <select aria-label={`Path type ${pathId}`} className={`${MINI} mt-1`} value={row.pathType} onChange={(e) => setPath(ri, pi, { pathType: e.target.value as PathType })}>
                              <option value="Prefix">Prefix match (Prefix)</option>
                              <option value="Exact">Exact match (Exact)</option>
                              <option value="ImplementationSpecific">Implementation-specific (ImplementationSpecific)</option>
                            </select>
                          </Field>
                        </div>
                        <button type="button" aria-label={`Remove path ${pathId}`} onClick={() => setRule(ri, { paths: rule.paths.filter((_, i) => i !== pi) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="grid gap-2 border-t border-theme-border pt-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,9rem)]">
                        <Field label="Backend Service">
                          <select aria-label={`Backend service ${pathId}`} className={`${MINI} mt-1 font-mono`} value={row.service} onChange={(e) => pickService(ri, pi, e.target.value)}>
                            <option value="">Select a service</option>
                            {row.service && !svc && <option data-no-translate value={row.service}>{row.service}</option>}
                            {services.map((s: any) => <option data-no-translate key={s.metadata?.name} value={s.metadata?.name}>{s.metadata?.name}</option>)}
                          </select>
                        </Field>
                        <Field label="Backend port">
                          <input aria-label={`Backend port ${pathId}`} className={`${MINI} mt-1 font-mono`} value={row.port} list={portsId} onChange={(e) => setPath(ri, pi, { port: e.target.value })} />
                        </Field>
                        <datalist id={portsId}>
                          {(svc?.spec?.ports ?? []).flatMap((p: any) => [
                            <option key={`n${p.port}`} value={String(p.port)} />,
                            ...(p.name ? [<option key={`s${p.name}`} value={p.name} />] : []),
                          ])}
                        </datalist>
                      </div>
                    </div>
                  )
                })}
                <AddButton label="Add path" onClick={() => setRule(ri, { paths: [...rule.paths, { path: '/', pathType: 'Prefix', service: '', port: '' }] })} />
              </div>
            </div>
          </section>
        ))}
        <AddButton label="Add rule" onClick={() => set({ rules: [...form.rules, { host: '', paths: [{ path: '/', pathType: 'Prefix', service: '', port: '' }] }] })} />
      </div>
      <SectionCard title="TLS configuration">
        <button type="button" aria-expanded={certificateWizard} aria-controls="gw-ingress-certificate" className="btn-secondary rounded-md px-2.5 py-1.5 text-xs" onClick={() => {
          if (!certificateWizard) void discovery.refetch()
          setCertificateWizard(!certificateWizard)
        }}>
          {certificateWizard ? 'Back to manual TLS' : 'Request Let’s Encrypt certificate'}
        </button>
        {certificateWizard && <div id="gw-ingress-certificate" className="space-y-3 rounded-md border border-theme-border bg-theme-surface p-3">
          {certificatesServed && !discovery.isError && <>
            <p className="text-xs text-theme-text-secondary">Request first, then bind the issued Secret to this Ingress.</p>
            <Field label="ACME challenge">
              <select aria-label="ACME challenge" className={`${MINI} mt-1`} value={challenge} onChange={event => {
                setChallenge(event.target.value === 'dns01' ? 'dns01' : 'http01')
                setIssuerKey('')
              }}>
                <option value="http01">HTTP-01 · Public ALB</option>
                <option value="dns01">DNS-01 · Public or private ALB</option>
              </select>
            </Field>
            <p className="text-xs text-theme-text-secondary">{challenge === 'http01'
              ? 'The domains must point to this public ALB and port 80 must reach the ACME challenge path, including at renewal.'
              : 'Use an existing DNS-01 issuer that can update public TXT records for these domains.'}</p>
            <Field label="Domains from Ingress rules">
              <p className="mt-1 break-words font-mono text-xs text-theme-text-primary" data-no-translate>{domains.join(', ') || '—'}</p>
            </Field>
            <Field label="Let’s Encrypt issuer">
              <select aria-label="Let’s Encrypt issuer" className={`${MINI} mt-1`} value={selectedIssuer?.key ?? ''} onChange={event => setIssuerKey(event.target.value)}>
                <option value="">Select a Let’s Encrypt issuer</option>
                {issuerOptions.map(issuer => <option data-no-translate key={issuer.key} value={issuer.key}>{issuer.kind} / {issuer.name}</option>)}
              </select>
            </Field>
            <TextField id="gw-ingress-certificate-name" label="Certificate and Secret name" value={certificateName} onChange={setCertificateName} />
            <p className="text-xs text-theme-text-secondary">The ALB needs an HTTPS listener to serve the certificate.</p>
            <p className="text-xs text-theme-text-secondary">cert-manager renews the certificate, and ALB picks up the updated Secret.</p>
          </>}
          {certificateIssue && <p role="status" className="text-xs text-theme-text-secondary">{certificateIssue}</p>}
          {unexpectedCertificate && <p role="status" className="text-xs text-theme-text-secondary">The submitted manifest did not create the expected Certificate.</p>}
          {!certificateIssue && requestInProgress && <p role="status" className="text-xs text-theme-text-secondary">
            {canBindCertificate ? 'Certificate is ready to bind.' : 'Waiting for cert-manager to issue the TLS Secret.'}
          </p>}
          {!certificateIssue && !canBindCertificate && readyCondition(currentCert)?.message && <p className="break-words text-xs text-theme-text-secondary" data-no-translate>{readyCondition(currentCert)?.message}</p>}
          <div className="flex flex-wrap gap-2">
            {!certificateIssue && !requestInProgress && <button type="button" onClick={requestCertificate} className="btn-secondary rounded-md px-2.5 py-1.5 text-xs">Review Certificate</button>}
            {canBindCertificate && <button type="button" onClick={bindCertificate} className="btn-primary rounded-md px-2.5 py-1.5 text-xs">Use issued certificate</button>}
            {currentCert && <button type="button" onClick={() => onOpenResource({ kind: 'certificates', group: CERT_MANAGER, namespace, name: currentCert.metadata.name })} className="btn-secondary rounded-md px-2.5 py-1.5 text-xs">Open Certificate</button>}
          </div>
        </div>}
        <CheckField label="Enable TLS (HTTPS)" checked={form.tls} onChange={(tls) => set({ tls, tlsRows: tls && form.tlsRows.length === 0 ? [{ hosts: '', secret: '' }] : form.tlsRows })} />
        {form.tls && (
          <div className="space-y-2">
            {form.tlsRows.map((row, i) => (
              <div key={i} className="flex items-end gap-2">
                <div className="grid flex-1 gap-2 sm:grid-cols-2">
                  <textarea aria-label={`TLS hosts ${i + 1}`} rows={2} className={MINI} value={row.hosts} placeholder="One or more domains, one per line" onChange={(e) => set({ tlsRows: updateRow(form.tlsRows, i, { hosts: e.target.value }) })} />
                  <TextField id={`gw-set-ingress-secret-${i + 1}`} label="Secret name" value={row.secret} onChange={(secret) => set({ tlsRows: updateRow(form.tlsRows, i, { secret }) })} placeholder="tls-secret" list="gw-set-ingress-secrets" />
                </div>
                <button type="button" aria-label={`Remove TLS entry ${i + 1}`} onClick={() => set({ tlsRows: form.tlsRows.filter((_, j) => j !== i) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                  <Minus className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            <AddButton label="Add TLS entry" onClick={() => set({ tlsRows: [...form.tlsRows, { hosts: '', secret: '' }] })} />
          </div>
        )}
      </SectionCard>
      <datalist id="gw-set-ingress-secrets">
        {(secrets.data ?? []).map((s: any) => <option key={s.metadata?.name} value={s.metadata?.name} />)}
      </datalist>
      {showAdvanced && (
        <SectionCard title="Advanced configuration" hint="ALB Ingress annotations with descriptions and defaults, added on demand.">
          {form.advanced.map((row, i) => (
            <AlbAnnotationField
              key={`${row.key}-${i}`}
              row={row}
              index={i}
              onChange={(patch) => set({ advanced: updateRow(form.advanced, i, patch) })}
              onRemove={() => set({ advanced: form.advanced.filter((_, j) => j !== i) })}
            />
          ))}
          {/* 可检索选择器：输入即过滤（键名+说明），展开每项直接看到用途；
              键名用 code 保留原文，说明独立文本节点由 l10n 精确命中。 */}
          <div
            className="relative"
            onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setAnnoPickerOpen(false) }}
          >
            <input
              id="gw-alb-annotation-search"
              aria-label="Search ALB annotations"
              aria-expanded={annoPickerOpen}
              role="combobox"
              autoComplete="off"
              className={MINI}
              value={annoQuery}
              placeholder="Search by name or description…"
              onFocus={() => setAnnoPickerOpen(true)}
              onChange={(e) => { setAnnoQuery(e.target.value); setAnnoActive(0); setAnnoPickerOpen(true) }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') { e.preventDefault(); setAnnoPickerOpen(true); setAnnoActive((i) => Math.min(i + 1, annoMatches.length - 1)) }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setAnnoActive((i) => Math.max(i - 1, 0)) }
                else if (e.key === 'Enter') { e.preventDefault(); if (annoPickerOpen && annoMatches[annoActive]) addAdvanced(annoMatches[annoActive].key) }
                else if (e.key === 'Escape') { setAnnoPickerOpen(false) }
              }}
            />
            {annoPickerOpen && (
              <div ref={annoPanelRef} className="absolute left-0 right-0 top-full z-10 mt-1 max-h-64 overflow-y-auto rounded-md border border-theme-border bg-theme-elevated shadow-lg">
                {annoMatches.length === 0 && <p className="px-2 py-1.5 text-xs text-theme-text-tertiary">No matching annotations.</p>}
                {(annoQueryLower ? [undefined] : ALB_GROUPS).map((group) => {
                  const items = annoMatches.filter((d) => group === undefined || d.group === group)
                  if (items.length === 0) return null
                  return (
                    <div key={group ?? 'all'}>
                      {group !== undefined && <p className="px-2 py-1 text-xs font-semibold text-theme-text-tertiary">{group}</p>}
                      {items.map((d) => {
                        const active = annoMatches.indexOf(d) === annoActive
                        return (
                          <button
                            key={d.key}
                            type="button"
                            data-annotation={d.key}
                            data-active={active}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => addAdvanced(d.key)}
                            className={`block w-full px-2 py-1.5 text-left ${active ? 'bg-theme-surface' : 'hover:bg-theme-surface'}`}
                          >
                            <code className="block text-xs font-medium text-theme-text-primary">{d.key.replace('alb.ingress.kubernetes.io/', '')}</code>
                            <span className="block text-xs text-theme-text-tertiary">{d.desc}</span>
                          </button>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
          <datalist id="gw-set-ingress-annotation-services">
            {services.map((s: any) => <option key={s.metadata?.name} value={s.metadata?.name} />)}
          </datalist>
        </SectionCard>
      )}
      <SectionCard title="Annotations"><KvEditor rows={form.annotations} onChange={(annotations) => set({ annotations })} what="annotation" /></SectionCard>
      <SectionCard title="Labels"><KvEditor rows={form.labels} onChange={(labels) => set({ labels })} what="label" /></SectionCard>
    </div>
  </ActionConfirmDialog>
}

// 单条 ALB 注解：键名 + 说明 + 按目录定义渲染的取值控件 + 默认值/取值范围提示。
function AlbAnnotationField({ row, index, onChange, onRemove }: {
  row: AlbRow
  index: number
  onChange: (patch: Partial<AlbRow>) => void
  onRemove: () => void
}) {
  const def = albDef(row.key) as AlbAnnotationDef
  const valueLabel = `Annotation value ${index + 1}`
  const listId = `gw-alb-annotation-options-${index + 1}`
  const comboOptions = [...(def.options ?? []), ...(def.multi && def.defaultValue?.includes(',') ? [def.defaultValue] : [])]
  return (
    <div className="rounded-md border border-theme-border p-2">
      <div className="flex items-center justify-between gap-2">
        <code className="break-all text-xs text-theme-text-primary">{albRowKey(row)}</code>
        <button type="button" aria-label={`Remove advanced annotation ${index + 1}`} onClick={onRemove} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
          <Minus className="h-3.5 w-3.5" />
        </button>
      </div>
      <p className="mt-0.5 text-xs text-theme-text-tertiary">{def.desc}</p>
      <div className="mt-1.5 space-y-1.5">
        {def.key.includes('{svcName}') && (
          <input aria-label={`Annotation service ${index + 1}`} className={MINI} value={row.svc} placeholder="Backend service name" list="gw-set-ingress-annotation-services" onChange={(e) => onChange({ svc: e.target.value })} />
        )}
        {def.control === 'select' ? (
          <select aria-label={valueLabel} className={MINI} value={row.value} onChange={(e) => onChange({ value: e.target.value })}>
            {!def.options!.includes(row.value) && <option value={row.value}>{row.value || 'Select a value'}</option>}
            {def.options!.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        ) : def.control === 'json' ? (
          <textarea aria-label={valueLabel} rows={3} className={MINI} value={row.value} placeholder={def.placeholder ?? '[{…}]'} onChange={(e) => onChange({ value: e.target.value })} />
        ) : (
          <>
            <input
              aria-label={valueLabel}
              className={MINI}
              type={def.control === 'number' ? 'number' : 'text'}
              min={def.min}
              max={def.max}
              value={row.value}
              placeholder={def.placeholder}
              list={def.control === 'combo' ? listId : undefined}
              onChange={(e) => onChange({ value: e.target.value })}
            />
            {def.control === 'combo' && (
              <datalist id={listId}>
                {comboOptions.map((o) => <option key={o} value={o} />)}
              </datalist>
            )}
          </>
        )}
      </div>
      {(def.defaultValue !== undefined || def.min !== undefined) && (
        <p className="mt-1 space-x-2 text-xs text-theme-text-tertiary">
          {def.defaultValue !== undefined && <span>{`Default: ${def.defaultValue === '' ? '""' : def.defaultValue}`}</span>}
          {def.min !== undefined && <span>{`Range: ${def.min}–${def.max}`}</span>}
        </p>
      )}
    </div>
  )
}