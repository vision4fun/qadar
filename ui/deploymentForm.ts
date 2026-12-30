// 引导式工作负载表单模型（ACK 控制台风格）：
// types, defaults, per-step validation and manifest generation. No React in
// here so the whole form→YAML mapping stays unit-testable without a DOM.
// Vendor-only surfaces from the reference console (SLS log collection,
// CronHPA scheduled scaling) are intentionally out of scope; metric scaling
// (HPA) is a standalone resource managed natively by Radar, not part of this
// form. The YAML step remains the escape hatch for anything not covered.
import yaml from 'yaml'
import { validateRFC1123Label, validatePort } from '@skyhook-io/k8s-ui/utils/validators'

export interface Kv { key: string; value: string }
export interface PortRow { name: string; port: string; protocol: 'TCP' | 'UDP' }
// Environment rows are either plain values or single-key Secret references
// (env.valueFrom.secretKeyRef). Values never enter the form or the manifest —
// only the Secret name / key reference does. Whole-Secret injection (envFrom)
// is modeled separately below.
export type EnvRow =
  | { name: string; value: string }
  | { name: string; secret: string; key: string }
export interface SecretEnvFromRow { secret: string; prefix: string }
export type ProbeType = 'http' | 'tcp' | 'exec'
export interface Probe {
  enabled: boolean
  type: ProbeType
  path: string
  port: string
  command: string
  delay: string
  period: string
  timeout: string
  failure: string
}
export type VolumeType = 'emptyDir' | 'hostPath' | 'pvc' | 'claimTemplate'
export interface VolumeRow { type: VolumeType; name: string; source: string; mountPath: string; subPath: string; storageGiB?: string }
export const APP_WORKLOADS = { Deployment: 'deployments', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets' } as const
export type AppWorkloadKind = keyof typeof APP_WORKLOADS
export type FormWorkloadKind = AppWorkloadKind | 'Rollout'
export type AffinityMode = 'required' | 'preferred'
export type MatchOperator = 'In' | 'NotIn' | 'Exists' | 'DoesNotExist'
export interface AffinityCondition { key: string; operator: MatchOperator; values: string }
// 一条规则 = 一组键值条件（组内 AND，对应同一 selector 的多条 matchExpressions）
// + 拓扑键 + 强制/优先；多条规则之间各自独立求值。
export interface AffinityRow { mode: AffinityMode; conditions: AffinityCondition[]; topologyKey: string }
export interface TolerationRow { key: string; operator: 'Equal' | 'Exists'; value: string; effect: 'NoSchedule' | 'PreferNoSchedule' | 'NoExecute' }

export interface ContainerForm {
  name: string
  image: string
  pullPolicy: 'Always' | 'IfNotPresent' | 'Never'
  cpuLimit: string
  memLimit: string
  ephLimit: string
  cpuRequest: string
  memRequest: string
  ephRequest: string
  gpu: 'none' | 'exclusive' | 'shared'
  gpuCount: string
  stdin: boolean
  tty: boolean
  privileged: boolean
  init: boolean
  /** TZ env value ('' = image default). Owned by Advanced properties, not the env editor. */
  timezone: string
  ports: PortRow[]
  env: EnvRow[]
  secretEnvFrom: SecretEnvFromRow[]
  liveness: Probe
  readiness: Probe
  startup: Probe
  command: string
  args: string
  postStart: string
  preStop: string
  volumes: VolumeRow[]
}

export interface DeploymentForm {
  name: string
  /** Optional app group → app.kubernetes.io/name on the Deployment and Pods. */
  appGroup: string
  namespace: string
  replicas: string
  governingServiceMode: 'create' | 'existing'
  governingServiceName: string
  updateStrategy: '' | 'RollingUpdate' | 'OnDelete'
  partition: string
  daemonMaxUnavailable: string
  podManagementPolicy: 'OrderedReady' | 'Parallel'
  labels: Kv[]
  annotations: Kv[]
  containers: ContainerForm[]
  strategy: boolean
  strategyType: 'RollingUpdate' | 'Recreate'
  maxSurge: string
  maxUnavailable: string
  minReadySeconds: string
  nodeAffinity: AffinityRow[]
  podAffinity: AffinityRow[]
  podAntiAffinity: AffinityRow[]
  tolerations: TolerationRow[]
  podLabels: Kv[]
  podAnnotations: Kv[]
}

export const defaultProbe = (): Probe => ({
  enabled: false, type: 'http', path: '/', port: '', command: '',
  delay: '0', period: '10', timeout: '1', failure: '3',
})

export const defaultContainer = (index: number): ContainerForm => ({
  name: `container-${index + 1}`,
  image: '',
  pullPolicy: 'IfNotPresent',
  cpuLimit: '', memLimit: '', ephLimit: '',
  cpuRequest: '', memRequest: '', ephRequest: '',
  gpu: 'none', gpuCount: '1',
  stdin: false, tty: false, privileged: false, init: false,
  timezone: '',
  ports: [], env: [],
  secretEnvFrom: [],
  liveness: defaultProbe(), readiness: defaultProbe(), startup: defaultProbe(),
  command: '', args: '', postStart: '', preStop: '',
  volumes: [],
})

export const defaultForm = (namespace: string): DeploymentForm => ({
  name: '',
  appGroup: '',
  namespace,
  replicas: '2',
  governingServiceMode: 'create', governingServiceName: '',
  updateStrategy: '', partition: '', daemonMaxUnavailable: '1', podManagementPolicy: 'OrderedReady',
  labels: [], annotations: [],
  containers: [defaultContainer(0)],
  strategy: false, strategyType: 'RollingUpdate', maxSurge: '25%', maxUnavailable: '25%', minReadySeconds: '',
  nodeAffinity: [], podAffinity: [], podAntiAffinity: [],
  tolerations: [],
  podLabels: [], podAnnotations: [],
})

// Curated IANA zones for the per-container Time zone select (TZ env). The empty
// value leaves TZ unset (image default); an existing out-of-list value is kept
// as an extra option so editing never silently drops it. TZ needs no hostPath
// mount, so it stays within PodSecurity baseline.
export const TIMEZONES = [
  'UTC', 'Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Taipei', 'Asia/Tokyo', 'Asia/Seoul',
  'Asia/Singapore', 'Asia/Kolkata', 'Asia/Dubai', 'Europe/London', 'Europe/Paris',
  'Europe/Berlin', 'Europe/Moscow', 'America/New_York', 'America/Chicago',
  'America/Denver', 'America/Los_Angeles', 'America/Sao_Paulo', 'Australia/Sydney', 'Pacific/Auckland',
]
export function timezoneOptions(current: string): { value: string; label: string }[] {
  const options = [{ value: '', label: 'Default (not set)' }, ...TIMEZONES.map((zone) => ({ value: zone, label: zone }))]
  if (current && !TIMEZONES.includes(current)) options.push({ value: current, label: current })
  return options
}

// ── parsing helpers ─────────────────────────────────────────────────────────

const num = (value: string, fallback: number): number => {
  const parsed = Number(value.trim())
  return Number.isFinite(parsed) ? parsed : fallback
}

// ACK accepts either a shell-ish string ("sleep 3600") or a JSON array
// (["sleep","3600"]); mirror both so pasted examples work unchanged.
export function parseCommand(text: string): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) return parsed
    } catch { /* not JSON — fall through to whitespace split */ }
  }
  return trimmed.split(/\s+/)
}

const cpuQuantity = (cores: string): string => `${Math.round(Number(cores.trim()) * 1000)}m`
const isNumber = (value: string): boolean => value.trim() !== '' && Number.isFinite(Number(value.trim()))
const isPositive = (value: string): boolean => isNumber(value) && Number(value.trim()) > 0
const isWhole = (value: string): boolean => /^\d+$/.test(value.trim())
const isIntOrPercent = (value: string): boolean => /^\d+%?$/.test(value.trim())

function kvMap(rows: Kv[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of rows) if (row.key.trim()) out[row.key.trim()] = row.value
  return out
}

function kvIssue(rows: Kv[], what: string): string | undefined {
  for (const row of rows) {
    if (!row.key.trim() && row.value.trim()) return `Every ${what} needs a key.`
    if (row.key.trim() && !/^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?(\/[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$/.test(row.key.trim())) {
      return `${what} key "${row.key.trim()}" is not a valid label/annotation key.`
    }
  }
  return undefined
}

// ── validation, per wizard step ─────────────────────────────────────────────

function probeIssue(probe: Probe, what: string): string | undefined {
  if (!probe.enabled) return undefined
  if (probe.type === 'exec') {
    if (parseCommand(probe.command).length === 0) return `${what}: enter the probe command.`
  } else {
    const check = validatePort(probe.port.trim())
    if (!check.valid) return `${what}: ${check.error}`
  }
  for (const [value, label] of [[probe.delay, 'initial delay'], [probe.period, 'period'], [probe.timeout, 'timeout'], [probe.failure, 'failure threshold']] as const) {
    if (!isWhole(value)) return `${what}: ${label} must be a whole number.`
  }
  if (Number(probe.period.trim()) < 1) return `${what}: period must be at least 1 second.`
  return undefined
}

function volumeIssue(row: VolumeRow): string | undefined {
  if (!row.name.trim()) return 'Every volume needs a name.'
  if (!validateRFC1123Label(row.name.trim()).valid) return `Volume name "${row.name.trim()}" must be a lowercase label.`
  if (!row.mountPath.trim().startsWith('/')) return `Volume "${row.name.trim()}": mount path must be absolute.`
  if (row.type === 'hostPath' && !row.source.trim().startsWith('/')) return `Volume "${row.name.trim()}": enter the host path.`
  if (row.type === 'pvc' && !row.source.trim()) return `Volume "${row.name.trim()}": choose the PersistentVolumeClaim.`
  return undefined
}

function affinityIssue(rows: AffinityRow[], what: string, needsTopology: boolean): string | undefined {
  for (const row of rows) {
    for (const cond of row.conditions) {
      if (!cond.key.trim()) return `${what}: every rule needs a label key.`
      if ((cond.operator === 'In' || cond.operator === 'NotIn') && cond.values.split(',').every((v) => !v.trim())) {
        return `${what}: operator ${cond.operator} needs at least one value.`
      }
    }
    if (needsTopology && !row.topologyKey.trim()) return `${what}: every rule needs a topology key.`
  }
  return undefined
}

export function appSelectorKey(kind: AppWorkloadKind): string {
  return kind === 'Deployment' ? 'app' : `radar.skyhook.io/${APP_WORKLOADS[kind]}`
}

export function governingServiceName(form: DeploymentForm): string {
  const name = form.name.trim().slice(0, 54).replace(/-+$/, '')
  return form.governingServiceName.trim() || (form.governingServiceMode === 'create' && name ? `headless-${name}` : '')
}

export function stepIssue(form: DeploymentForm, step: 1 | 2 | 3, kind: FormWorkloadKind = 'Deployment', creating = true): string | undefined {
  if (step === 1) {
    const name = form.name.trim()
    if (!name) return 'Enter a name for the application.'
    const nameCheck = validateRFC1123Label(name)
    if (!nameCheck.valid) return nameCheck.error
    const namespace = form.namespace.trim()
    if (!namespace) return 'Choose a namespace.'
    const nsCheck = validateRFC1123Label(namespace)
    if (!nsCheck.valid) return nsCheck.error
    if (kind !== 'DaemonSet' && !isWhole(form.replicas)) return 'Replicas must be a whole number (0 or more).'
    if (creating && kind === 'StatefulSet') {
      const serviceName = governingServiceName(form)
      if (!serviceName) return 'Enter the name of the existing headless Service.'
      const serviceCheck = validateRFC1123Label(serviceName)
      if (!serviceCheck.valid) return serviceCheck.error
    }
    if (creating && kind !== 'Deployment' && kind !== 'Rollout') {
      const key = appSelectorKey(kind)
      if ([form.labels, form.podLabels].some((rows) => rows.some((row) => row.key.trim() === key && row.value !== name))) {
        return 'The generated workload selector label must keep the application name as its value.'
      }
    }
    const group = form.appGroup.trim()
    if (group && !/^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/.test(group)) {
      return 'Application group must be 1–63 characters: letters, digits, hyphens, underscores or dots, starting and ending with a letter or digit.'
    }
    return kvIssue(form.labels, 'label') ?? kvIssue(form.annotations, 'annotation')
  }
  if (step === 2) {
    const volumes = new Map<string, VolumeRow>()
    for (const container of form.containers) {
      const label = `Container "${container.name.trim() || '?'}"`
      if (!container.name.trim()) return 'Every container needs a name.'
      if (!validateRFC1123Label(container.name.trim()).valid) return `${label}: name must be a lowercase label.`
      if (!container.image.trim()) return `${label}: enter the container image.`
      for (const [value, what] of [
        [container.cpuLimit, 'CPU limit'], [container.memLimit, 'memory limit'], [container.ephLimit, 'ephemeral-storage limit'],
        [container.cpuRequest, 'CPU request'], [container.memRequest, 'memory request'], [container.ephRequest, 'ephemeral-storage request'],
      ] as const) {
        if (value.trim() && !isPositive(value)) return `${label}: ${what} must be a positive number.`
      }
      if (container.gpu !== 'none' && !isWhole(container.gpuCount)) return `${label}: GPU amount must be a whole number.`
      for (const port of container.ports) {
        const check = validatePort(port.port.trim())
        if (!check.valid) return `${label}: port — ${check.error}`
        if (port.name.trim() && !validateRFC1123Label(port.name.trim()).valid) return `${label}: port name must be a lowercase label.`
      }
      for (const row of container.env) {
        if ('secret' in row) {
          if (!row.name.trim() && !row.secret.trim() && !row.key.trim()) continue // untouched empty row
          if (!row.name.trim()) return `${label}: every Secret environment variable needs a name.`
          if (!row.secret.trim()) return `${label}: Secret variable "${row.name.trim()}" needs a credential.`
          if (!row.key.trim()) return `${label}: Secret variable "${row.name.trim()}" needs a key.`
        } else if (!row.name.trim() && row.value.trim()) {
          return `${label}: every environment variable needs a name.`
        }
      }
      if (container.env.some((row) => row.name.trim() === 'TZ')) {
        return `${label}: TZ is managed by the Time zone field in Advanced properties.`
      }
      for (const row of container.secretEnvFrom) {
        if (!row.secret.trim() && !row.prefix.trim()) continue // untouched empty row
        if (!row.secret.trim()) return `${label}: every Secret envFrom needs a credential.`
        if (row.prefix.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.prefix.trim())) {
          return `${label}: Secret prefix "${row.prefix.trim()}" must start with a letter or underscore and contain only letters, digits or underscores.`
        }
      }
      const probe = probeIssue(container.liveness, `${label} liveness`) ?? probeIssue(container.readiness, `${label} readiness`) ?? probeIssue(container.startup, `${label} startup`)
      if (probe) return probe
      for (const row of container.volumes) {
        const issue = volumeIssue(row)
        if (issue) return `${label}: ${issue}`
        if (row.type === 'claimTemplate') {
          if (kind !== 'StatefulSet' || !creating) return 'Per-Pod claims can only be configured when creating a StatefulSet.'
          if (!row.storageGiB || !isWhole(row.storageGiB) || !isPositive(row.storageGiB)) return 'Per-Pod claim size must be a positive whole number of GiB.'
        }
        const previous = volumes.get(row.name.trim())
        if (previous && (previous.type === 'claimTemplate' || row.type === 'claimTemplate') &&
          (previous.type !== row.type || previous.storageGiB?.trim() !== row.storageGiB?.trim() || previous.source.trim() !== row.source.trim())) {
          return 'Volumes with the same per-Pod claim name must use the same claim settings.'
        }
        volumes.set(row.name.trim(), row)
      }
    }
    if (!form.containers.some((c) => !c.init)) return 'Add at least one regular container.'
    const names = form.containers.map((c) => c.name.trim())
    if (new Set(names).size !== names.length) return 'Container names must be unique.'
    return undefined
  }
  if (creating && kind === 'StatefulSet' && form.updateStrategy === 'RollingUpdate' && form.partition.trim() && !isWhole(form.partition)) {
    return 'Partition must be a whole number (0 or more).'
  }
  if (creating && kind === 'DaemonSet' && form.updateStrategy === 'RollingUpdate') {
    const unavailable = form.daemonMaxUnavailable.trim()
    const count = Number(unavailable.replace(/%$/, ''))
    if (!isIntOrPercent(unavailable) || count < 1 || (unavailable.endsWith('%') && count > 100)) {
      return 'DaemonSet max unavailable must be a positive integer or a percentage from 1% to 100%.'
    }
  }
  if (kind === 'Deployment' && form.strategy && form.strategyType === 'RollingUpdate') {
    if (!isIntOrPercent(form.maxSurge)) return 'Max surge must be a number or percentage (e.g. 1 or 25%).'
    if (!isIntOrPercent(form.maxUnavailable)) return 'Max unavailable must be a number or percentage (e.g. 0 or 25%).'
  }
  if (form.minReadySeconds.trim() && !isWhole(form.minReadySeconds)) return 'Min ready seconds must be a whole number of seconds (e.g. 10).'
  const tolerationIssue = form.tolerations.some((row) => row.operator === 'Equal' && !row.key.trim())
    ? 'Tolerations: operator Equal needs a key (use Exists to match every key).'
    : undefined
  return affinityIssue(form.nodeAffinity, 'Node affinity', false)
    ?? affinityIssue(form.podAffinity, 'Pod affinity', true)
    ?? affinityIssue(form.podAntiAffinity, 'Pod anti-affinity', true)
    ?? tolerationIssue
    ?? kvIssue(form.podLabels, 'Pod label')
    ?? kvIssue(form.podAnnotations, 'Pod annotation')
    ?? undefined
}

export const formIssue = (form: DeploymentForm, kind: FormWorkloadKind = 'Deployment', creating = true): string | undefined =>
  stepIssue(form, 1, kind, creating) ?? stepIssue(form, 2, kind, creating) ?? stepIssue(form, 3, kind, creating)

// ── manifest generation ─────────────────────────────────────────────────────

function probeSpec(probe: Probe): Record<string, unknown> | undefined {
  if (!probe.enabled) return undefined
  const spec: Record<string, unknown> = {
    initialDelaySeconds: num(probe.delay, 0),
    periodSeconds: num(probe.period, 10),
    timeoutSeconds: num(probe.timeout, 1),
    failureThreshold: num(probe.failure, 3),
  }
  if (probe.type === 'http') spec.httpGet = { path: probe.path.trim() || '/', port: Number(probe.port.trim()) }
  if (probe.type === 'tcp') spec.tcpSocket = { port: Number(probe.port.trim()) }
  if (probe.type === 'exec') spec.exec = { command: parseCommand(probe.command) }
  return spec
}

function resourceQuantities(cpu: string, mem: string, eph: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (cpu.trim()) out.cpu = cpuQuantity(cpu)
  if (mem.trim()) out.memory = `${mem.trim()}Mi`
  if (eph.trim()) out['ephemeral-storage'] = `${eph.trim()}Gi`
  return out
}

// Form env rows → manifest env entries: plain values pass through, complete
// Secret references become valueFrom.secretKeyRef; incomplete rows are dropped.
function envEntries(rows: EnvRow[]): Record<string, unknown>[] {
  return rows.flatMap((row): Record<string, unknown>[] => {
    if (!row.name.trim()) return []
    if ('secret' in row) {
      if (!row.secret.trim() || !row.key.trim()) return []
      return [{ name: row.name.trim(), valueFrom: { secretKeyRef: { name: row.secret.trim(), key: row.key.trim() } } }]
    }
    return [{ name: row.name.trim(), value: row.value }]
  })
}

function buildContainer(container: ContainerForm): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: container.name.trim(),
    image: container.image.trim(),
    imagePullPolicy: container.pullPolicy,
  }
  const limits = resourceQuantities(container.cpuLimit, container.memLimit, container.ephLimit)
  const requests = resourceQuantities(container.cpuRequest, container.memRequest, container.ephRequest)
  if (container.gpu === 'exclusive') limits['nvidia.com/gpu'] = container.gpuCount.trim()
  if (container.gpu === 'shared') limits['aliyun.com/gpu-mem'] = container.gpuCount.trim()
  const resources: Record<string, unknown> = {}
  if (Object.keys(limits).length) resources.limits = limits
  if (Object.keys(requests).length) resources.requests = requests
  if (Object.keys(resources).length) out.resources = resources
  if (container.stdin) out.stdin = true
  if (container.tty) out.tty = true
  if (container.privileged) out.securityContext = { privileged: true }
  if (container.ports.length) {
    out.ports = container.ports.map((port) => ({
      ...(port.name.trim() ? { name: port.name.trim() } : {}),
      containerPort: Number(port.port.trim()),
      protocol: port.protocol,
    }))
  }
  const env = envEntries(container.env)
  if (container.timezone.trim()) env.push({ name: 'TZ', value: container.timezone.trim() })
  if (env.length) out.env = env
  const envFrom = container.secretEnvFrom.filter((row) => row.secret.trim()).map((row) => ({
    ...(row.prefix.trim() ? { prefix: row.prefix.trim() } : {}),
    secretRef: { name: row.secret.trim() },
  }))
  if (envFrom.length) out.envFrom = envFrom
  const liveness = probeSpec(container.liveness)
  const readiness = probeSpec(container.readiness)
  const startup = probeSpec(container.startup)
  if (liveness) out.livenessProbe = liveness
  if (readiness) out.readinessProbe = readiness
  if (startup) out.startupProbe = startup
  const command = parseCommand(container.command)
  const args = parseCommand(container.args)
  if (command.length) out.command = command
  if (args.length) out.args = args
  const postStart = parseCommand(container.postStart)
  const preStop = parseCommand(container.preStop)
  if (postStart.length || preStop.length) {
    out.lifecycle = {
      ...(postStart.length ? { postStart: { exec: { command: postStart } } } : {}),
      ...(preStop.length ? { preStop: { exec: { command: preStop } } } : {}),
    }
  }
  const mounts = container.volumes.map((row) => ({
    name: row.name.trim(),
    mountPath: row.mountPath.trim(),
    ...(row.subPath.trim() ? { subPath: row.subPath.trim() } : {}),
    ...(row.type === 'pvc' ? { readOnly: false } : {}),
  }))
  if (mounts.length) out.volumeMounts = mounts
  return out
}

function matchExpressions(conditions: AffinityCondition[]): Record<string, unknown>[] {
  return conditions.map((cond) => ({
    key: cond.key.trim(),
    operator: cond.operator,
    ...(cond.operator === 'In' || cond.operator === 'NotIn'
      ? { values: cond.values.split(',').map((v) => v.trim()).filter(Boolean) }
      : {}),
  }))
}

function buildAffinity(form: DeploymentForm): Record<string, unknown> | undefined {
  const affinity: Record<string, unknown> = {}
  const nodeRequired = form.nodeAffinity.filter((row) => row.mode === 'required')
  const nodePreferred = form.nodeAffinity.filter((row) => row.mode === 'preferred')
  if (nodeRequired.length || nodePreferred.length) {
    affinity.nodeAffinity = {
      ...(nodeRequired.length ? { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: matchExpressions(nodeRequired.flatMap((row) => row.conditions)) }] } } : {}),
      ...(nodePreferred.length ? { preferredDuringSchedulingIgnoredDuringExecution: nodePreferred.map((row) => ({ weight: 100, preference: { matchExpressions: matchExpressions(row.conditions) } })) } : {}),
    }
  }
  for (const [rows, key] of [[form.podAffinity, 'podAffinity'], [form.podAntiAffinity, 'podAntiAffinity']] as const) {
    const required = rows.filter((row) => row.mode === 'required')
    const preferred = rows.filter((row) => row.mode === 'preferred')
    if (!required.length && !preferred.length) continue
    const term = (row: AffinityRow) => ({ labelSelector: { matchExpressions: matchExpressions(row.conditions) }, topologyKey: row.topologyKey.trim() })
    affinity[key] = {
      ...(required.length ? { requiredDuringSchedulingIgnoredDuringExecution: required.map(term) } : {}),
      ...(preferred.length ? { preferredDuringSchedulingIgnoredDuringExecution: preferred.map((row) => ({ weight: 100, podAffinityTerm: term(row) })) } : {}),
    }
  }
  return Object.keys(affinity).length ? affinity : undefined
}

function buildWorkload(form: DeploymentForm, kind: AppWorkloadKind): Record<string, unknown> {
  const name = form.name.trim()
  const namespace = form.namespace.trim()
  const selector = { [appSelectorKey(kind)]: name }
  // The app group stamps the recommended name label on both the Deployment and
  // its Pods so Radar groups same-group workloads in this namespace as one app.
  // Selector stays derived from the name; manual labels keep the final say.
  const groupLabel = form.appGroup.trim() ? { 'app.kubernetes.io/name': form.appGroup.trim() } : {}
  const labels = { ...selector, ...groupLabel, ...kvMap(form.labels) }
  const annotations = kvMap(form.annotations)
  const podLabels = { ...selector, ...groupLabel, ...kvMap(form.podLabels) }
  if (kind !== 'Deployment') {
    // 允许不同 kind 同名，但新控制器的默认选择器绝不能相互选中。
    Object.assign(labels, selector)
    Object.assign(podLabels, selector)
  }
  const podAnnotations = kvMap(form.podAnnotations)
  const volumes = new Map<string, Record<string, unknown>>()
  const claims = new Map<string, Record<string, unknown>>()
  for (const container of form.containers) {
    for (const row of container.volumes) {
      const name = row.name.trim()
      if (row.type === 'claimTemplate' && kind === 'StatefulSet' && !claims.has(name)) {
        claims.set(name, {
          metadata: { name },
          spec: {
            accessModes: ['ReadWriteOnce'],
            resources: { requests: { storage: `${row.storageGiB?.trim()}Gi` } },
            ...(row.source.trim() ? { storageClassName: row.source.trim() } : {}),
          },
        })
      }
      if (volumes.has(name)) continue
      if (row.type === 'emptyDir') volumes.set(name, { name, emptyDir: {} })
      if (row.type === 'hostPath') volumes.set(name, { name, hostPath: { path: row.source.trim() } })
      if (row.type === 'pvc') volumes.set(name, { name, persistentVolumeClaim: { claimName: row.source.trim() } })
    }
  }
  const regular = form.containers.filter((c) => !c.init)
  const init = form.containers.filter((c) => c.init)
  const affinity = buildAffinity(form)
  const spec: Record<string, unknown> = {
    ...(kind !== 'DaemonSet' ? { replicas: Number(form.replicas.trim()) } : {}),
    selector: { matchLabels: selector },
    template: {
      metadata: { labels: podLabels, ...(Object.keys(podAnnotations).length ? { annotations: podAnnotations } : {}) },
      spec: {
        containers: regular.map((c) => buildContainer(c)),
        ...(init.length ? { initContainers: init.map((c) => buildContainer(c)) } : {}),
        ...(volumes.size ? { volumes: [...volumes.values()] } : {}),
        ...(affinity ? { affinity } : {}),
        ...(form.tolerations.length ? {
          tolerations: form.tolerations.map((row) => ({
            ...(row.key.trim() ? { key: row.key.trim() } : {}),
            operator: row.operator,
            ...(row.operator === 'Equal' ? { value: row.value } : {}),
            effect: row.effect,
          })),
        } : {}),
      },
    },
  }
  if (kind === 'Deployment' && form.strategy) {
    spec.strategy = form.strategyType === 'Recreate'
      ? { type: 'Recreate' }
      : { type: 'RollingUpdate', rollingUpdate: { maxSurge: form.maxSurge.trim(), maxUnavailable: form.maxUnavailable.trim() } }
  }
  if (kind === 'StatefulSet') {
    spec.serviceName = governingServiceName(form)
    if (form.podManagementPolicy === 'Parallel') spec.podManagementPolicy = 'Parallel'
    if (claims.size) spec.volumeClaimTemplates = [...claims.values()]
  }
  if (kind !== 'Deployment' && form.updateStrategy) {
    let rollingUpdate: Record<string, number | string> | undefined
    if (form.updateStrategy === 'RollingUpdate') {
      if (kind === 'DaemonSet') {
        const max = form.daemonMaxUnavailable.trim()
        rollingUpdate = { maxUnavailable: max.endsWith('%') ? max : Number(max) }
      } else if (form.partition.trim()) rollingUpdate = { partition: Number(form.partition.trim()) }
    }
    spec.updateStrategy = { type: form.updateStrategy, ...(rollingUpdate ? { rollingUpdate } : {}) }
  }
  if (form.minReadySeconds.trim()) spec.minReadySeconds = Number(form.minReadySeconds.trim())
  return {
    apiVersion: 'apps/v1',
    kind,
    metadata: { name, namespace, labels, ...(Object.keys(annotations).length ? { annotations } : {}) },
    spec,
  }
}

export function buildManifests(form: DeploymentForm, kind: AppWorkloadKind = 'Deployment'): string {
  const workload = yaml.stringify(buildWorkload(form, kind))
  if (kind !== 'StatefulSet' || form.governingServiceMode !== 'create') return workload
  // 先创建治理 Service。它只提供 Pod 的 DNS 身份，不追加流量端口。
  const service = {
    apiVersion: 'v1', kind: 'Service',
    metadata: { name: governingServiceName(form), namespace: form.namespace.trim() },
    spec: { clusterIP: 'None', selector: { [appSelectorKey(kind)]: form.name.trim() } },
  }
  return `${yaml.stringify(service)}---\n${workload}`
}

// ── guided editing: live workload → form → merged manifest ─────────────────
// The edit dialog pre-fills the same form from the live object and merges the
// form back onto it at review time. Contract: whatever the form shows is fully
// editable; whatever it cannot faithfully represent (valueFrom env, hostPort
// ports, gRPC probes, complex affinity, …) is kept byte-for-byte from the live
// object and disclosed in the dialog. The selector is immutable and never
// rewritten. Everything here is pure so the round-trip stays unit-testable.
// Works for apps/v1 Deployments and StatefulSets alike: STS-only settings
// (updateStrategy, serviceName, volumeClaimTemplates, …) are never modeled and
// survive the merge untouched.

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const kvRows = (map: Record<string, string> | undefined): Kv[] =>
  Object.entries(map ?? {}).map(([key, value]) => ({ key, value }))

const QUANTITY_SUFFIX: Record<string, number> = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, K: 1000, M: 1000 ** 2, G: 1000 ** 3, T: 1000 ** 4 }

/** Kubernetes quantity → base number (cores for CPU, bytes otherwise). */
function parseQuantity(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined
  if (typeof raw !== 'string') return undefined
  const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T|m)?$/.exec(raw.trim())
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value)) return undefined
  if (match[2] === 'm') return value / 1000
  return match[2] ? value * QUANTITY_SUFFIX[match[2]] : value
}

/** Quantity → the form's unit (cores/MiB/GiB), only when regeneration is exact. */
function quantityToForm(raw: unknown, unit: 'cores' | 'Mi' | 'Gi'): string | undefined {
  const base = parseQuantity(raw)
  if (base === undefined) return undefined
  const value = unit === 'cores' ? base : base / (unit === 'Mi' ? 1024 ** 2 : 1024 ** 3)
  if (!Number.isFinite(value)) return undefined
  const text = String(value)
  if (text.includes('e') || text.includes('E')) return undefined
  const regen = unit === 'cores' ? `${Math.round(value * 1000)}m` : `${text}${unit}`
  return parseQuantity(regen) === base ? text : undefined
}

const GPU_KEYS = ['nvidia.com/gpu', 'aliyun.com/gpu-mem'] as const

/** Resources the form cannot round-trip (odd quantities, both GPU kinds). */
function resourcesKept(resources: any): boolean {
  for (const side of ['limits', 'requests'] as const) {
    const map = resources?.[side]
    if (!map) continue
    for (const [key, unit] of [['cpu', 'cores'], ['memory', 'Mi'], ['ephemeral-storage', 'Gi']] as const) {
      if (map[key] !== undefined && quantityToForm(map[key], unit) === undefined) return true
    }
    for (const key of GPU_KEYS) {
      if (map[key] !== undefined && !/^\d+$/.test(String(map[key]))) return true
    }
  }
  return resources?.limits?.[GPU_KEYS[0]] !== undefined && resources?.limits?.[GPU_KEYS[1]] !== undefined
}

function portsModelable(ports: any): boolean {
  return Array.isArray(ports) && ports.every((port) => port
    && Number.isInteger(port.containerPort)
    && (port.protocol === undefined || port.protocol === 'TCP' || port.protocol === 'UDP')
    && Object.keys(port).every((key) => ['name', 'containerPort', 'protocol'].includes(key)))
}

const PROBE_KEYS = ['httpGet', 'tcpSocket', 'exec', 'initialDelaySeconds', 'periodSeconds', 'timeoutSeconds', 'failureThreshold', 'successThreshold']

function probeModelable(probe: any): boolean {
  if (!probe || typeof probe !== 'object') return false
  if (!Object.keys(probe).every((key) => PROBE_KEYS.includes(key))) return false
  if (probe.successThreshold !== undefined && probe.successThreshold !== 1) return false
  const handlers = ['httpGet', 'tcpSocket', 'exec'].filter((key) => probe[key] !== undefined)
  if (handlers.length !== 1) return false
  const handler = probe[handlers[0]]
  if (handlers[0] === 'exec') {
    return Array.isArray(handler?.command) && handler.command.every((item: unknown) => typeof item === 'string')
      && Object.keys(handler).every((key) => key === 'command')
  }
  if (!Number.isInteger(handler?.port)) return false
  return Object.keys(handler).every((key) => key === 'port' || (handlers[0] === 'httpGet' && key === 'path'))
}

function hookModelable(hook: any): boolean {
  return Boolean(hook) && Object.keys(hook).every((key) => key === 'exec')
    && Array.isArray(hook.exec?.command) && hook.exec.command.every((item: unknown) => typeof item === 'string')
    && Object.keys(hook.exec).every((key) => key === 'command')
}

function volumeModelable(volume: any): boolean {
  if (!volume || typeof volume.name !== 'string') return false
  if (Object.keys(volume).filter((key) => key !== 'name').length !== 1) return false
  if (volume.emptyDir) return Object.keys(volume.emptyDir).length === 0
  if (volume.hostPath) return typeof volume.hostPath.path === 'string' && Object.keys(volume.hostPath).every((key) => key === 'path')
  if (volume.persistentVolumeClaim) return typeof volume.persistentVolumeClaim.claimName === 'string' && Object.keys(volume.persistentVolumeClaim).every((key) => key === 'claimName')
  return false
}

function mountModelable(mount: any): boolean {
  return Boolean(mount) && typeof mount.name === 'string' && typeof mount.mountPath === 'string'
    && (mount.readOnly === undefined || mount.readOnly === false)
    && Object.keys(mount).every((key) => ['name', 'mountPath', 'subPath', 'readOnly'].includes(key))
}

const allContainers = (podSpec: any): any[] => [...(podSpec?.containers ?? []), ...(podSpec?.initContainers ?? [])]

const MATCH_OPS = ['In', 'NotIn', 'Exists', 'DoesNotExist']

function exprsModelable(exprs: any): boolean {
  return Array.isArray(exprs) && exprs.every((expr) => expr && typeof expr.key === 'string'
    && MATCH_OPS.includes(expr.operator)
    && Object.keys(expr).every((key) => ['key', 'operator', 'values'].includes(key))
    && ((expr.operator !== 'In' && expr.operator !== 'NotIn') || (Array.isArray(expr.values) && expr.values.length > 0)))
}

// 一条规则 = 一个 selector：同一 selector 内多条 matchExpressions 是 AND，
// 可建模为组内多条件；多个 nodeSelectorTerms（OR）仍无法表达，走 kept。
function selectorModelable(selector: any): boolean {
  return Boolean(selector) && Object.keys(selector).every((key) => key === 'matchExpressions')
    && selector.matchExpressions?.length >= 1 && exprsModelable(selector.matchExpressions)
}

function affinityModelable(affinity: any): boolean {
  if (!affinity || typeof affinity !== 'object') return false
  if (!Object.keys(affinity).every((key) => ['nodeAffinity', 'podAffinity', 'podAntiAffinity'].includes(key))) return false
  const node = affinity.nodeAffinity
  if (node) {
    if (!Object.keys(node).every((key) => ['requiredDuringSchedulingIgnoredDuringExecution', 'preferredDuringSchedulingIgnoredDuringExecution'].includes(key))) return false
    const required = node.requiredDuringSchedulingIgnoredDuringExecution
    if (required && !(required.nodeSelectorTerms?.length === 1
      && Object.keys(required.nodeSelectorTerms[0]).every((key) => key === 'matchExpressions')
      && required.nodeSelectorTerms[0].matchExpressions?.length >= 1
      && exprsModelable(required.nodeSelectorTerms[0].matchExpressions))) return false
    const preferred = node.preferredDuringSchedulingIgnoredDuringExecution
    if (preferred && !(Array.isArray(preferred) && preferred.every((item: any) => item?.weight === 100
      && Object.keys(item).every((key) => ['weight', 'preference'].includes(key))
      && selectorModelable(item.preference)))) return false
  }
  for (const key of ['podAffinity', 'podAntiAffinity'] as const) {
    const part = affinity[key]
    if (!part) continue
    if (!Object.keys(part).every((k) => ['requiredDuringSchedulingIgnoredDuringExecution', 'preferredDuringSchedulingIgnoredDuringExecution'].includes(k))) return false
    const termOk = (term: any) => Boolean(term) && typeof term.topologyKey === 'string' && term.topologyKey
      && Object.keys(term).every((k) => ['labelSelector', 'topologyKey'].includes(k)) && selectorModelable(term.labelSelector)
    const required = part.requiredDuringSchedulingIgnoredDuringExecution
    if (required && !(Array.isArray(required) && required.every(termOk))) return false
    const preferred = part.preferredDuringSchedulingIgnoredDuringExecution
    if (preferred && !(Array.isArray(preferred) && preferred.every((item: any) => item?.weight === 100
      && Object.keys(item).every((k) => ['weight', 'podAffinityTerm'].includes(k)) && termOk(item.podAffinityTerm)))) return false
  }
  return true
}

const TOLERATION_EFFECTS = ['NoSchedule', 'PreferNoSchedule', 'NoExecute']

function tolerationsModelable(tolerations: any): boolean {
  return Array.isArray(tolerations) && tolerations.every((row) => row
    && (row.operator === 'Equal' || row.operator === 'Exists')
    && TOLERATION_EFFECTS.includes(row.effect)
    && Object.keys(row).every((key) => ['key', 'operator', 'value', 'effect'].includes(key)))
}

export interface ContainerKept {
  name: string
  ports: boolean
  resources: boolean
  probes: ('liveness' | 'readiness' | 'startup')[]
  envValueFrom: number
  envFrom: boolean
  lifecycle: boolean
  /** A TZ env references a Secret/ConfigMap; the Time zone select cannot model it. */
  timezoneKept: boolean
}

export interface DeploymentKept {
  containers: ContainerKept[]
  /** Volume names kept unchanged (complex sources, mount options, unreferenced). */
  volumes: string[]
  affinity: boolean
  tolerations: boolean
}

/** The parts of a live Deployment/StatefulSet the guided form cannot represent. */
export function deploymentKept(data: any): DeploymentKept {
  const podSpec = data?.spec?.template?.spec
  const volumes: any[] = podSpec?.volumes ?? []
  const volumeByName = new Map(volumes.map((volume) => [volume?.name, volume]))
  const containers = allContainers(podSpec)
  const keptMountVolumes = new Set<string>()
  const keptContainers = containers.map((c): ContainerKept => {
    for (const mount of c.volumeMounts ?? []) {
      const volume = volumeByName.get(mount?.name)
      if (!mountModelable(mount) || !volumeModelable(volume)) keptMountVolumes.add(mount?.name)
    }
    return {
      name: c.name ?? '',
      ports: c.ports !== undefined && !portsModelable(c.ports),
      resources: resourcesKept(c.resources),
      probes: (['liveness', 'readiness', 'startup'] as const).filter((kind) => c[`${kind}Probe`] !== undefined && !probeModelable(c[`${kind}Probe`])),
      envValueFrom: (c.env ?? []).filter((env: any) => env?.valueFrom !== undefined).length,
      envFrom: Array.isArray(c.envFrom) && c.envFrom.length > 0,
      lifecycle: ['postStart', 'preStop'].some((hook) => c.lifecycle?.[hook] !== undefined && !hookModelable(c.lifecycle[hook])),
      timezoneKept: (c.env ?? []).some((env: any) => env?.name === 'TZ' && env?.valueFrom !== undefined),
    }
  })
  const referenced = new Set(containers.flatMap((c) => (c.volumeMounts ?? []).map((mount: any) => mount?.name)))
  const keptVolumes = volumes.filter((volume) => !volumeModelable(volume) || keptMountVolumes.has(volume.name) || !referenced.has(volume.name)).map((volume) => volume.name)
  // StatefulSet: volumeClaimTemplates become controller-injected volumes the
  // form never models — disclose them as kept and block form volume name
  // collisions through the same kept-list guard in editIssue.
  if (data?.kind === 'StatefulSet') {
    for (const template of data?.spec?.volumeClaimTemplates ?? []) {
      const name = template?.metadata?.name
      if (typeof name === 'string' && name && !keptVolumes.includes(name)) keptVolumes.push(name)
    }
  }
  return {
    containers: keptContainers,
    volumes: keptVolumes,
    affinity: podSpec?.affinity !== undefined && !affinityModelable(podSpec.affinity),
    tolerations: podSpec?.tolerations !== undefined && !tolerationsModelable(podSpec.tolerations),
  }
}

const commandToForm = (command: unknown): string => {
  if (!Array.isArray(command) || command.length === 0 || !command.every((item) => typeof item === 'string')) return ''
  return command.every((item: string) => /^\S+$/.test(item)) ? command.join(' ') : JSON.stringify(command)
}

function probeToForm(probe: any): Probe {
  const out = defaultProbe()
  if (!probeModelable(probe)) return out
  out.enabled = true
  out.delay = String(probe.initialDelaySeconds ?? 0)
  out.period = String(probe.periodSeconds ?? 10)
  out.timeout = String(probe.timeoutSeconds ?? 1)
  out.failure = String(probe.failureThreshold ?? 3)
  if (probe.httpGet) { out.type = 'http'; out.path = probe.httpGet.path ?? '/'; out.port = String(probe.httpGet.port) }
  if (probe.tcpSocket) { out.type = 'tcp'; out.port = String(probe.tcpSocket.port) }
  if (probe.exec) { out.type = 'exec'; out.command = commandToForm(probe.exec.command) }
  return out
}

function resourcesToForm(resources: any, out: ContainerForm): void {
  const quantity = (side: 'limits' | 'requests', key: string, unit: 'cores' | 'Mi' | 'Gi') => quantityToForm(resources?.[side]?.[key], unit) ?? ''
  out.cpuLimit = quantity('limits', 'cpu', 'cores')
  out.memLimit = quantity('limits', 'memory', 'Mi')
  out.ephLimit = quantity('limits', 'ephemeral-storage', 'Gi')
  out.cpuRequest = quantity('requests', 'cpu', 'cores')
  out.memRequest = quantity('requests', 'memory', 'Mi')
  out.ephRequest = quantity('requests', 'ephemeral-storage', 'Gi')
  const exclusive = resources?.limits?.['nvidia.com/gpu']
  const shared = resources?.limits?.['aliyun.com/gpu-mem']
  if (exclusive !== undefined) { out.gpu = 'exclusive'; out.gpuCount = String(exclusive) }
  else if (shared !== undefined) { out.gpu = 'shared'; out.gpuCount = String(shared) }
}

const GROUP_LABEL = 'app.kubernetes.io/name'
const SKIP_ANNOTATIONS = ['kubectl.kubernetes.io/last-applied-configuration', 'deployment.kubernetes.io/revision']

/** Pre-fill the guided form from a live Deployment/StatefulSet (kept parts stay default). */
export function formFromDeployment(data: any): DeploymentForm {
  const kept = deploymentKept(data)
  const meta = data?.metadata ?? {}
  const spec = data?.spec ?? {}
  const podSpec = spec.template?.spec ?? {}
  const podMeta = spec.template?.metadata ?? {}
  const form = defaultForm(meta.namespace ?? '')
  form.name = meta.name ?? ''
  form.appGroup = meta.labels?.[GROUP_LABEL] ?? ''
  form.replicas = String(spec.replicas ?? 1)
  form.labels = kvRows(meta.labels).filter((row) => row.key !== GROUP_LABEL)
  form.annotations = kvRows(meta.annotations).filter((row) => !SKIP_ANNOTATIONS.includes(row.key))
  form.podLabels = kvRows(podMeta.labels).filter((row) => row.key !== GROUP_LABEL)
  form.podAnnotations = kvRows(podMeta.annotations)
  const strategy = spec.strategy
  form.strategy = Boolean(strategy?.type)
  form.strategyType = strategy?.type === 'Recreate' ? 'Recreate' : 'RollingUpdate'
  form.maxSurge = strategy?.rollingUpdate?.maxSurge !== undefined ? String(strategy.rollingUpdate.maxSurge) : '25%'
  form.maxUnavailable = strategy?.rollingUpdate?.maxUnavailable !== undefined ? String(strategy.rollingUpdate.maxUnavailable) : '25%'
  form.minReadySeconds = data?.kind !== 'StatefulSet' && data?.kind !== 'DaemonSet' && data?.kind !== 'Rollout' && spec.minReadySeconds !== undefined ? String(spec.minReadySeconds) : ''
  if (!kept.affinity) {
    const affinity = podSpec.affinity ?? {}
    const rowOf = (exprs: any[], mode: AffinityMode, topologyKey = ''): AffinityRow => ({
      mode,
      conditions: exprs.map((expr: any) => ({ key: expr.key, operator: expr.operator, values: (expr.values ?? []).join(',') })),
      topologyKey,
    })
    const node = affinity.nodeAffinity ?? {}
    // required 的单个 nodeSelectorTerm 内多表达式是 AND，收进一条规则的多条件。
    const nodeRequiredExprs = node.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms?.[0]?.matchExpressions
    form.nodeAffinity = [
      ...(nodeRequiredExprs?.length ? [rowOf(nodeRequiredExprs, 'required')] : []),
      ...(node.preferredDuringSchedulingIgnoredDuringExecution ?? []).map((item: any) => rowOf(item.preference.matchExpressions, 'preferred')),
    ]
    for (const [rows, key] of [[form.podAffinity, 'podAffinity'], [form.podAntiAffinity, 'podAntiAffinity']] as const) {
      const part = affinity[key] ?? {}
      rows.push(
        ...(part.requiredDuringSchedulingIgnoredDuringExecution ?? []).map((term: any) => rowOf(term.labelSelector.matchExpressions, 'required', term.topologyKey)),
        ...(part.preferredDuringSchedulingIgnoredDuringExecution ?? []).map((item: any) => rowOf(item.podAffinityTerm.labelSelector.matchExpressions, 'preferred', item.podAffinityTerm.topologyKey)),
      )
    }
  }
  if (!kept.tolerations) {
    form.tolerations = (podSpec.tolerations ?? []).map((row: any) => ({
      key: row.key ?? '', operator: row.operator, value: row.value ?? '', effect: row.effect,
    }))
  }
  const volumeByName = new Map<string, any>((podSpec.volumes ?? []).map((volume: any) => [volume?.name, volume]))
  const keptVolumes = new Set(kept.volumes)
  const toContainer = (c: any, init: boolean): ContainerForm => {
    const out = defaultContainer(0)
    const containerKept = kept.containers.find((item) => item.name === c.name)
    out.name = c.name ?? ''
    out.image = c.image ?? ''
    out.pullPolicy = ['Always', 'IfNotPresent', 'Never'].includes(c.imagePullPolicy) ? c.imagePullPolicy : 'IfNotPresent'
    if (!containerKept?.resources) resourcesToForm(c.resources, out)
    out.stdin = c.stdin === true
    out.tty = c.tty === true
    out.privileged = c.securityContext?.privileged === true
    out.init = init
    if (!containerKept?.ports) {
      out.ports = (c.ports ?? []).map((port: any) => ({ name: port.name ?? '', port: String(port.containerPort), protocol: port.protocol === 'UDP' ? 'UDP' : 'TCP' }))
    }
    // Plain TZ is owned by the Time zone select, not the env editor; a TZ that
    // references a Secret/ConfigMap stays in the kept envValueFrom bucket.
    const tzEnv = (c.env ?? []).find((env: any) => env?.name === 'TZ' && env?.valueFrom === undefined)
    out.timezone = tzEnv ? String(tzEnv.value ?? '') : ''
    out.env = (c.env ?? []).filter((env: any) => env?.valueFrom === undefined && env?.name !== 'TZ').map((env: any) => ({ name: env.name ?? '', value: env.value ?? '' }))
    out.liveness = probeToForm(c.livenessProbe)
    out.readiness = probeToForm(c.readinessProbe)
    out.startup = probeToForm(c.startupProbe)
    out.command = commandToForm(c.command)
    out.args = commandToForm(c.args)
    out.postStart = hookModelable(c.lifecycle?.postStart) ? commandToForm(c.lifecycle.postStart.exec.command) : ''
    out.preStop = hookModelable(c.lifecycle?.preStop) ? commandToForm(c.lifecycle.preStop.exec.command) : ''
    out.volumes = (c.volumeMounts ?? []).flatMap((mount: any) => {
      const volume = volumeByName.get(mount?.name)
      if (!mountModelable(mount) || !volumeModelable(volume) || keptVolumes.has(mount.name)) return []
      return [{
        type: volume.emptyDir ? 'emptyDir' as const : volume.hostPath ? 'hostPath' as const : 'pvc' as const,
        name: mount.name,
        source: volume.hostPath?.path ?? volume.persistentVolumeClaim?.claimName ?? '',
        mountPath: mount.mountPath,
        subPath: mount.subPath ?? '',
      }]
    })
    return out
  }
  form.containers = [
    ...(podSpec.containers ?? []).map((c: any) => toContainer(c, false)),
    ...(podSpec.initContainers ?? []).map((c: any) => toContainer(c, true)),
  ]
  if (form.containers.length === 0) form.containers = [defaultContainer(0)]
  return form
}

/** Validation for the edit flow: full form checks plus edit-only invariants. */
export function editIssue(data: any, form: DeploymentForm): string | undefined {
  const kind = data?.kind === 'StatefulSet' || data?.kind === 'DaemonSet' || data?.kind === 'Rollout' ? data.kind : 'Deployment'
  const issue = formIssue(form, kind, false)
  if (issue) return issue
  if (data?.spec?.selector?.matchExpressions?.length) {
    return `This ${kind} selects Pods with matchExpressions; edit it in the YAML step.`
  }
  const kept = deploymentKept(data)
  const groupLabel: Record<string, string> = form.appGroup.trim() ? { [GROUP_LABEL]: form.appGroup.trim() } : {}
  const podLabels = { ...kvMap(form.podLabels), ...groupLabel }
  for (const [key, value] of Object.entries(data?.spec?.selector?.matchLabels ?? {})) {
    if (podLabels[key] !== value) return `Pod labels must keep ${key}=${value} — the ${kind} selector is immutable.`
  }
  for (const container of form.containers) {
    for (const row of container.volumes) {
      if (kept.volumes.includes(row.name.trim())) return `Volume name "${row.name.trim()}" is already used by a volume the form keeps unchanged.`
    }
  }
  for (const container of form.containers) {
    const containerKept = kept.containers.find((item) => item.name === container.name.trim())
    if (container.timezone.trim() && containerKept?.timezoneKept) {
      return `Container "${container.name.trim()}": TZ references a Secret or ConfigMap; edit it in the YAML step.`
    }
  }
  return undefined
}

function mergeContainer(orig: any, container: ContainerForm, kept: DeploymentKept, volumeByName: Map<string, any>): Record<string, unknown> {
  const out: any = orig ? clone(orig) : {}
  const containerKept = kept.containers.find((item) => item.name === container.name.trim())
  out.name = container.name.trim()
  out.image = container.image.trim()
  out.imagePullPolicy = container.pullPolicy
  if (!containerKept?.resources) {
    const limits: Record<string, string | number> = { ...out.resources?.limits }
    const requests: Record<string, string | number> = { ...out.resources?.requests }
    const put = (map: Record<string, string | number>, key: string, raw: string, unit: 'cores' | 'Mi' | 'Gi') => {
      const value = raw.trim()
      // 没有改动表单预填值时，保留原始数量和单位，避免只因换算而修改 Pod 模板。
      if (value === quantityToForm(map[key], unit)) return
      if (!value) delete map[key]
      else map[key] = unit === 'cores' ? cpuQuantity(value) : `${value}${unit}`
    }
    put(limits, 'cpu', container.cpuLimit, 'cores')
    put(limits, 'memory', container.memLimit, 'Mi')
    put(limits, 'ephemeral-storage', container.ephLimit, 'Gi')
    put(requests, 'cpu', container.cpuRequest, 'cores')
    put(requests, 'memory', container.memRequest, 'Mi')
    put(requests, 'ephemeral-storage', container.ephRequest, 'Gi')
    delete limits['nvidia.com/gpu']
    delete limits['aliyun.com/gpu-mem']
    if (container.gpu === 'exclusive') limits['nvidia.com/gpu'] = container.gpuCount.trim()
    if (container.gpu === 'shared') limits['aliyun.com/gpu-mem'] = container.gpuCount.trim()
    const resources: any = { ...out.resources }
    if (Object.keys(limits).length) resources.limits = limits; else delete resources.limits
    if (Object.keys(requests).length) resources.requests = requests; else delete resources.requests
    if (Object.keys(resources).length) out.resources = resources; else delete out.resources
  }
  if (container.stdin) out.stdin = true; else delete out.stdin
  if (container.tty) out.tty = true; else delete out.tty
  if (container.privileged) out.securityContext = { ...out.securityContext, privileged: true }
  else if (out.securityContext) {
    delete out.securityContext.privileged
    if (Object.keys(out.securityContext).length === 0) delete out.securityContext
  }
  if (!containerKept?.ports) {
    if (container.ports.length) {
      out.ports = container.ports.map((port) => ({
        ...(port.name.trim() ? { name: port.name.trim() } : {}),
        containerPort: Number(port.port.trim()),
        protocol: port.protocol,
      }))
    } else delete out.ports
  }
  // Plain values and new Secret references come from the form; existing
  // valueFrom entries stay untouched.
  const env = [
    ...envEntries(container.env),
    ...(orig?.env ?? []).filter((env: any) => env?.valueFrom !== undefined),
  ]
  if (container.timezone.trim()) env.push({ name: 'TZ', value: container.timezone.trim() })
  if (env.length) out.env = env; else delete out.env
  for (const kind of ['liveness', 'readiness', 'startup'] as const) {
    const key = `${kind}Probe`
    if (containerKept?.probes.includes(kind) && !container[kind].enabled) continue
    const spec = probeSpec(container[kind])
    if (spec) out[key] = spec; else delete out[key]
  }
  const command = parseCommand(container.command)
  const args = parseCommand(container.args)
  if (command.length) out.command = command; else delete out.command
  if (args.length) out.args = args; else delete out.args
  for (const hook of ['postStart', 'preStop'] as const) {
    const origHook = orig?.lifecycle?.[hook]
    const parsed = parseCommand(container[hook])
    if (origHook !== undefined && !hookModelable(origHook) && !parsed.length) continue
    const lifecycle: any = { ...out.lifecycle }
    if (parsed.length) lifecycle[hook] = { exec: { command: parsed } }; else delete lifecycle[hook]
    if (Object.keys(lifecycle).length) out.lifecycle = lifecycle; else delete out.lifecycle
  }
  const keptMounts = (orig?.volumeMounts ?? []).filter((mount: any) => {
    const volume = volumeByName.get(mount?.name)
    return !mountModelable(mount) || !volumeModelable(volume) || kept.volumes.includes(mount?.name)
  })
  const mounts: any[] = container.volumes.map((row) => ({
    name: row.name.trim(),
    mountPath: row.mountPath.trim(),
    ...(row.subPath.trim() ? { subPath: row.subPath.trim() } : {}),
    ...(row.type === 'pvc' ? { readOnly: false } : {}),
  }))
  mounts.push(...keptMounts)
  if (mounts.length) out.volumeMounts = mounts; else delete out.volumeMounts
  return out
}

/**
 * Overlay the form onto the live Deployment/StatefulSet/Rollout. Modeled fields are
 * form-driven; everything else (serviceAccountName, imagePullSecrets,
 * nodeSelector, sidecar restartPolicy, kept ports/probes/volumes/affinity/
 * tolerations, STS updateStrategy/serviceName/volumeClaimTemplates, Rollout
 * canary strategy, …) survives from the live object. The selector is never touched.
 */
export function mergeDeployment(data: any, form: DeploymentForm, { omitReplicas = false } = {}): Record<string, unknown> {
  const kept = deploymentKept(data)
  const out: any = clone(data ?? {})
  delete out.status
  const meta = out.metadata ?? {}
  for (const key of ['managedFields', 'resourceVersion', 'uid', 'creationTimestamp', 'generation', 'selfLink']) delete meta[key]
  const groupLabel = form.appGroup.trim() ? { [GROUP_LABEL]: form.appGroup.trim() } : {}
  const labels = { ...kvMap(form.labels), ...groupLabel }
  if (Object.keys(labels).length) meta.labels = labels; else delete meta.labels
  const annotations = kvMap(form.annotations)
  if (Object.keys(annotations).length) meta.annotations = annotations; else delete meta.annotations
  out.metadata = meta
  const spec = out.spec ?? {}
  if (omitReplicas || data?.kind === 'DaemonSet') delete spec.replicas
  else spec.replicas = num(form.replicas, spec.replicas ?? 1)
  if ((data?.kind === 'Deployment' || !data?.kind) && form.strategy) {
    spec.strategy = form.strategyType === 'Recreate'
      ? { type: 'Recreate' }
      : { type: 'RollingUpdate', rollingUpdate: { maxSurge: form.maxSurge.trim(), maxUnavailable: form.maxUnavailable.trim() } }
  }
  // 编辑时仅 Deployment 建模此字段，其他 kind 的存量设置原样保留。
  if (data?.kind !== 'StatefulSet' && data?.kind !== 'DaemonSet' && data?.kind !== 'Rollout') {
    if (form.minReadySeconds.trim()) spec.minReadySeconds = Number(form.minReadySeconds.trim())
    else delete spec.minReadySeconds
  }
  const template = spec.template ?? {}
  const podMeta = template.metadata ?? {}
  delete podMeta.creationTimestamp
  const podLabels = { ...kvMap(form.podLabels), ...groupLabel }
  if (Object.keys(podLabels).length) podMeta.labels = podLabels; else delete podMeta.labels
  const podAnnotations = kvMap(form.podAnnotations)
  if (Object.keys(podAnnotations).length) podMeta.annotations = podAnnotations; else delete podMeta.annotations
  template.metadata = podMeta
  const podSpec = template.spec ?? {}
  const origPodSpec = data?.spec?.template?.spec ?? {}
  const volumeByName = new Map<string, any>((origPodSpec.volumes ?? []).map((volume: any) => [volume?.name, volume]))
  const origByName = new Map<string, any>(allContainers(origPodSpec).map((c: any) => [c.name, c]))
  const merged = form.containers.map((container) => mergeContainer(origByName.get(container.name.trim()), container, kept, volumeByName))
  const regular = merged.filter((_, i) => !form.containers[i].init)
  const init = merged.filter((_, i) => form.containers[i].init)
  podSpec.containers = regular
  if (init.length) podSpec.initContainers = init; else delete podSpec.initContainers
  const volumes = new Map<string, Record<string, unknown>>()
  for (const container of form.containers) {
    for (const row of container.volumes) {
      if (volumes.has(row.name.trim())) continue
      if (row.type === 'emptyDir') volumes.set(row.name.trim(), { name: row.name.trim(), emptyDir: {} })
      if (row.type === 'hostPath') volumes.set(row.name.trim(), { name: row.name.trim(), hostPath: { path: row.source.trim() } })
      if (row.type === 'pvc') volumes.set(row.name.trim(), { name: row.name.trim(), persistentVolumeClaim: { claimName: row.source.trim() } })
    }
  }
  for (const volume of origPodSpec.volumes ?? []) {
    if (!kept.volumes.includes(volume.name) || volumes.has(volume.name)) continue
    volumes.set(volume.name, clone(volume))
  }
  if (volumes.size) podSpec.volumes = [...volumes.values()]; else delete podSpec.volumes
  if (!kept.affinity) {
    const affinity = buildAffinity(form)
    if (affinity) podSpec.affinity = affinity; else delete podSpec.affinity
  }
  if (!kept.tolerations) {
    if (form.tolerations.length) {
      podSpec.tolerations = form.tolerations.map((row) => ({
        ...(row.key.trim() ? { key: row.key.trim() } : {}),
        operator: row.operator,
        ...(row.operator === 'Equal' ? { value: row.value } : {}),
        effect: row.effect,
      }))
    } else delete podSpec.tolerations
  }
  template.spec = podSpec
  spec.template = template
  out.spec = spec
  return out
}