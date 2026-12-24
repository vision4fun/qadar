// 引导创建弹性伸缩（HPA / CronHPA / AHPA）的表单 ↔ 清单纯函数层。
// HPA 走原生 autoscaling/v2：Resource（cpu/memory 利用率）与 Prometheus
// 指标（Pods=custom.metrics / External=external.metrics，经
// ack-alibaba-cloud-metrics-adapter 转换）共存，behavior 精细调节扩缩灵敏度。
// CronHPA / AHPA 走 autoscaling.alibabacloud.com/v1beta1（ACK 组件 CRD）：
// CronHPA 按 6 字段 cron（含秒）定时调副本，与 HPA 共存时 scaleTargetRef
// 须指向 HPA（官方兼容方案，避免两者互相覆盖）；AHPA 基于历史数据预测，
// 默认 observer 只观察不伸缩。审查/提交通道复用 CreateResourceDialog。
import { validateRFC1123Subdomain } from '@skyhook-io/k8s-ui/utils/validators'

export type AutoscalingScheme = 'hpa' | 'cron' | 'ahpa'

// ── 共用 ────────────────────────────────────────────────────────────

export interface LabelRow { key: string; value: string }

/** scaleTargetRef 是否指向该负载（apiVersion 缺省视为匹配）。 */
export function refMatches(ref: any, target: any): boolean {
  if (!ref || !target) return false
  return ref.kind === target.kind && ref.name === target.metadata?.name
    && (!ref.apiVersion || ref.apiVersion === target.apiVersion)
}

/** 指向该负载的全部 HPA（CronHPA 兼容模式可能引用其中之一）。 */
export function workloadHpas(hpas: any[], target: any): any[] {
  return (hpas ?? []).filter((hpa: any) => refMatches(hpa?.spec?.scaleTargetRef, target))
}

/** 指向该负载（直接或经其 HPA 兼容指向）的 CronHPA。 */
export function findWorkloadCron(cronhpas: any[], target: any, hpas: any[]): any {
  const hpaNames = new Set((hpas ?? []).map((hpa: any) => hpa?.metadata?.name))
  return (cronhpas ?? []).find((cron: any) => {
    const ref = cron?.spec?.scaleTargetRef
    if (refMatches(ref, target)) return true
    return ref?.kind === 'HorizontalPodAutoscaler' && hpaNames.has(ref?.name)
  })
}

export function findWorkloadAhpa(ahpas: any[], target: any): any {
  return (ahpas ?? []).find((ahpa: any) => refMatches(ahpa?.spec?.scaleTargetRef, target))
}

/** 剥掉服务端元数据与 status，克隆出可提交的更新底稿。list 接口返回的
 * 对象不带 apiVersion/kind，而 apply 通道要求 GVK，克隆时按方案补齐。 */
function liveCopy(existing: any, name: string, namespace: string, apiVersion: string, kind: string): any {
  const next = structuredClone(existing)
  next.apiVersion = next.apiVersion ?? apiVersion
  next.kind = next.kind ?? kind
  next.metadata = { ...next.metadata, name, namespace }
  for (const key of ['resourceVersion', 'uid', 'creationTimestamp', 'generation', 'managedFields', 'selfLink']) delete next.metadata[key]
  delete next.status
  return next
}

const isInt = (value: string, min: number, max = Number.MAX_SAFE_INTEGER): boolean => {
  const text = value.trim()
  return /^\d+$/.test(text) && Number(text) >= min && Number(text) <= max
}

// K8s quantity：整数/小数 + 可选后缀（m 毫值、k/M/G 十进制、Ki/Mi/Gi 二进制）。
const isQuantity = (value: string): boolean => /^\d+(\.\d+)?(m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/.test(value.trim()) && Number(value.trim().replace(/[a-zA-Z]+$/, '')) > 0

/** 名称 / 副本区间 / 撞名的公共校验（CronHPA 无副本区间，跳过）。 */
function commonIssue(form: { name: string; minReplicas?: string; maxReplicas?: string }, list: any[], existing: any, kindLabel: string): string | undefined {
  const name = form.name.trim()
  if (!name) return `Enter a name for the ${kindLabel}.`
  const nameCheck = validateRFC1123Subdomain(name)
  if (!nameCheck.valid) return nameCheck.error
  if (form.minReplicas !== undefined && !isInt(form.minReplicas, 1)) return 'Minimum replicas must be a whole number of at least 1.'
  if (form.maxReplicas !== undefined && !isInt(form.maxReplicas, 1)) return 'Maximum replicas must be a whole number of at least 1.'
  if (form.minReplicas !== undefined && form.maxReplicas !== undefined
    && isInt(form.minReplicas, 1) && isInt(form.maxReplicas, 1)
    && Number(form.maxReplicas.trim()) < Number(form.minReplicas.trim())) {
    return 'Maximum replicas must be greater than or equal to minimum replicas.'
  }
  const updated = existing?.metadata?.name
  if ((list ?? []).some((item: any) => item?.metadata?.name === name && item?.metadata?.name !== updated)) {
    return `This name is already used by another ${kindLabel}.`
  }
  return undefined
}

// ── HPA（autoscaling/v2）────────────────────────────────────────────

export interface ResourceMetricRow { type: 'Resource'; resource: 'cpu' | 'memory'; utilization: string }
export interface PodsMetricRow { type: 'Pods'; metric: string; targetValue: string }
export interface ExternalMetricRow { type: 'External'; metric: string; targetType: 'Value' | 'AverageValue'; targetValue: string; labels: LabelRow[] }
export type MetricRow = ResourceMetricRow | PodsMetricRow | ExternalMetricRow

export interface BehaviorPolicyRow { type: 'Percent' | 'Pods'; value: string; periodSeconds: string }
export interface BehaviorSide { stabilization: string; policies: BehaviorPolicyRow[]; selectPolicy: 'Max' | 'Min' | 'Disabled' }

export interface HpaForm {
  name: string
  minReplicas: string
  maxReplicas: string
  metrics: MetricRow[]
  behaviorEnabled: boolean
  scaleUp: BehaviorSide
  scaleDown: BehaviorSide
}

/** Prometheus 预设指标（ack-alibaba-cloud-metrics-adapter 文档模板）。 */
export const PROM_PRESETS: { label: string; row: MetricRow }[] = [
  { label: 'HTTP requests per second (Pods)', row: { type: 'Pods', metric: 'http_requests_per_second', targetValue: '100' } },
  { label: 'CPU cores per second (Pods)', row: { type: 'Pods', metric: 'container_cpu_usage_core_per_second', targetValue: '500m' } },
  { label: 'Memory bytes per second (Pods)', row: { type: 'Pods', metric: 'container_memory_working_set_bytes_per_second', targetValue: '1024000m' } },
  { label: 'HTTP requests per second (External)', row: { type: 'External', metric: 'http_requests_per_second', targetType: 'AverageValue', targetValue: '500m', labels: [] } },
]

export const PODS_METRIC_NAMES = ['http_requests_per_second', 'container_cpu_usage_core_per_second', 'container_memory_working_set_bytes_per_second']
export const EXTERNAL_METRIC_NAMES = ['http_requests_per_second', 'arms_app_requests_count_per_second']

const side = (stabilization: string, policies: BehaviorPolicyRow[], selectPolicy: BehaviorSide['selectPolicy'] = 'Max'): BehaviorSide =>
  ({ stabilization, policies, selectPolicy })

export type BehaviorPreset = 'default' | 'fastUp' | 'fastUpSlowDown' | 'noScaleDown'

/** behavior 预设（ACK《通过 behavior 字段精细调节 HPA 扩缩容灵敏度》）。 */
export function behaviorPreset(preset: BehaviorPreset): { scaleUp: BehaviorSide; scaleDown: BehaviorSide } {
  const down = side('300', [{ type: 'Pods', value: '10', periodSeconds: '15' }])
  switch (preset) {
    case 'fastUp':
      return { scaleUp: side('0', [{ type: 'Percent', value: '900', periodSeconds: '15' }]), scaleDown: down }
    case 'fastUpSlowDown':
      return { scaleUp: side('0', [{ type: 'Percent', value: '900', periodSeconds: '60' }]), scaleDown: side('300', [{ type: 'Pods', value: '1', periodSeconds: '600' }]) }
    case 'noScaleDown':
      return { scaleUp: side('0', [{ type: 'Percent', value: '100', periodSeconds: '15' }, { type: 'Pods', value: '4', periodSeconds: '15' }]), scaleDown: side('300', [], 'Disabled') }
    default:
      return { scaleUp: side('0', [{ type: 'Percent', value: '100', periodSeconds: '15' }, { type: 'Pods', value: '4', periodSeconds: '15' }]), scaleDown: down }
  }
}

export function defaultHpaForm(workloadName: string): HpaForm {
  return {
    name: `${workloadName}-hpa`,
    minReplicas: '1',
    maxReplicas: '10',
    metrics: [{ type: 'Resource', resource: 'cpu', utilization: '50' }],
    behaviorEnabled: false,
    ...behaviorPreset('default'),
  }
}

function metricToSpec(row: MetricRow): Record<string, unknown> {
  if (row.type === 'Resource') {
    return { type: 'Resource', resource: { name: row.resource, target: { type: 'Utilization', averageUtilization: Number(row.utilization.trim()) } } }
  }
  if (row.type === 'Pods') {
    return { type: 'Pods', pods: { metric: { name: row.metric.trim() }, target: { type: 'AverageValue', averageValue: row.targetValue.trim() } } }
  }
  const labels = row.labels.filter((label) => label.key.trim())
  const selector = labels.length > 0 ? { selector: { matchLabels: Object.fromEntries(labels.map((label) => [label.key.trim(), label.value])) } } : {}
  const target = row.targetType === 'Value'
    ? { type: 'Value', value: row.targetValue.trim() }
    : { type: 'AverageValue', averageValue: row.targetValue.trim() }
  return { type: 'External', external: { metric: { name: row.metric.trim(), ...selector }, target } }
}

function behaviorSideToSpec(value: BehaviorSide): Record<string, unknown> {
  const out: Record<string, unknown> = { stabilizationWindowSeconds: Number(value.stabilization.trim()) || 0, selectPolicy: value.selectPolicy }
  if (value.selectPolicy !== 'Disabled' && value.policies.length > 0) {
    out.policies = value.policies.map((policy) => ({ type: policy.type, value: Number(policy.value.trim()), periodSeconds: Number(policy.periodSeconds.trim()) }))
  }
  return out
}

/** 表单 → HPA 清单。更新时克隆 live 对象覆写建模字段（其余字段已在预填时拦截）。 */
export function buildHpa(form: HpaForm, target: any, namespace: string, existing?: any): Record<string, unknown> {
  const spec: Record<string, unknown> = {
    scaleTargetRef: { apiVersion: target?.apiVersion ?? 'apps/v1', kind: target?.kind ?? 'Deployment', name: target?.metadata?.name },
    minReplicas: Number(form.minReplicas.trim()),
    maxReplicas: Number(form.maxReplicas.trim()),
    metrics: form.metrics.map(metricToSpec),
  }
  if (form.behaviorEnabled) {
    spec.behavior = { scaleUp: behaviorSideToSpec(form.scaleUp), scaleDown: behaviorSideToSpec(form.scaleDown) }
  }
  if (existing) {
    const next = liveCopy(existing, form.name.trim(), namespace, 'autoscaling/v2', 'HorizontalPodAutoscaler')
    next.spec = spec
    return next
  }
  return { apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: { name: form.name.trim(), namespace }, spec }
}

function metricFromSpec(spec: any): MetricRow | undefined {
  if (spec?.type === 'Resource') {
    const resource = spec.resource
    if ((resource?.name !== 'cpu' && resource?.name !== 'memory') || resource?.target?.type !== 'Utilization') return undefined
    if (Object.keys(resource).some((key) => key !== 'name' && key !== 'target')) return undefined
    if (Object.keys(resource.target).some((key) => key !== 'type' && key !== 'averageUtilization')) return undefined
    return { type: 'Resource', resource: resource.name, utilization: String(resource.target.averageUtilization) }
  }
  if (spec?.type === 'Pods') {
    const pods = spec.pods
    if (typeof pods?.metric?.name !== 'string' || pods?.target?.type !== 'AverageValue') return undefined
    if (pods.metric.selector || Object.keys(pods).some((key) => key !== 'metric' && key !== 'target')) return undefined
    return { type: 'Pods', metric: pods.metric.name, targetValue: String(pods.target.averageValue) }
  }
  if (spec?.type === 'External') {
    const external = spec.external
    if (typeof external?.metric?.name !== 'string') return undefined
    if (external.metric.selector?.matchExpressions) return undefined
    const targetType = external.target?.type
    if (targetType !== 'Value' && targetType !== 'AverageValue') return undefined
    const labels = Object.entries(external.metric.selector?.matchLabels ?? {}).map(([key, value]) => ({ key, value: String(value) }))
    return { type: 'External', metric: external.metric.name, targetType, targetValue: String(targetType === 'Value' ? external.target.value : external.target.averageValue), labels }
  }
  return undefined
}

function behaviorSideFromSpec(spec: any, fallback: BehaviorSide): BehaviorSide | undefined {
  if (spec === undefined) return fallback
  const selectPolicy = spec.selectPolicy ?? 'Max'
  if (selectPolicy !== 'Max' && selectPolicy !== 'Min' && selectPolicy !== 'Disabled') return undefined
  const policies: BehaviorPolicyRow[] = []
  for (const policy of spec.policies ?? []) {
    if ((policy?.type !== 'Percent' && policy?.type !== 'Pods') || !Number.isInteger(policy?.value) || !Number.isInteger(policy?.periodSeconds)) return undefined
    policies.push({ type: policy.type, value: String(policy.value), periodSeconds: String(policy.periodSeconds) })
  }
  return { stabilization: String(spec.stabilizationWindowSeconds ?? fallback.stabilization), policies, selectPolicy }
}

/** HPA → 表单。Object/ContainerResource 指标等表达不了的形态返回 undefined。 */
export function formFromHpa(hpa: any): HpaForm | undefined {
  const spec = hpa?.spec
  if (!spec || !Number.isInteger(spec.maxReplicas)) return undefined
  if (Object.keys(spec).some((key) => !['scaleTargetRef', 'minReplicas', 'maxReplicas', 'metrics', 'behavior'].includes(key))) return undefined
  const metrics: MetricRow[] = []
  for (const metric of spec.metrics ?? []) {
    const row = metricFromSpec(metric)
    if (!row) return undefined
    metrics.push(row)
  }
  if (metrics.length === 0) return undefined
  const defaults = behaviorPreset('default')
  const scaleUp = behaviorSideFromSpec(spec.behavior?.scaleUp, defaults.scaleUp)
  const scaleDown = behaviorSideFromSpec(spec.behavior?.scaleDown, defaults.scaleDown)
  if (!scaleUp || !scaleDown) return undefined
  return {
    name: hpa.metadata?.name ?? '',
    minReplicas: String(spec.minReplicas ?? 1),
    maxReplicas: String(spec.maxReplicas),
    metrics,
    behaviorEnabled: Boolean(spec.behavior),
    scaleUp,
    scaleDown,
  }
}

function behaviorIssue(value: BehaviorSide, label: string): string | undefined {
  if (!isInt(value.stabilization, 0, 3600)) return `${label} stabilization window must be 0 to 3600 seconds.`
  if (value.selectPolicy === 'Disabled') return undefined
  if (value.policies.length === 0) return `Add at least one ${label} policy.`
  for (const policy of value.policies) {
    if (!isInt(policy.value, 1)) return `${label} policy values must be whole numbers of at least 1.`
    if (!isInt(policy.periodSeconds, 1, 1800)) return `${label} policy periods must be 1 to 1800 seconds.`
  }
  return undefined
}

export function hpaIssue(form: HpaForm, hpas: any[], existing: any, unsupported: boolean, promServed: boolean): string | undefined {
  const common = commonIssue(form, hpas, existing, 'HorizontalPodAutoscaler')
  if (common) return common
  if (unsupported) return 'The existing HorizontalPodAutoscaler uses features this form cannot express. Edit its YAML instead.'
  if (form.metrics.length === 0) return 'Add at least one metric.'
  for (const row of form.metrics) {
    if (row.type === 'Resource') {
      if (!isInt(row.utilization, 1, 100)) return 'Utilization targets must be whole percentages between 1 and 100.'
    } else {
      if (!row.metric.trim()) return 'Enter a metric name for every Prometheus metric.'
      if (!isQuantity(row.targetValue)) return 'Metric targets must be positive quantities such as 100, 500m or 1024000m.'
      if (!promServed) return 'Prometheus metrics need the ack-alibaba-cloud-metrics-adapter component. Install it or use resource metrics.'
    }
  }
  if (form.behaviorEnabled) {
    return behaviorIssue(form.scaleUp, 'Scale-up') ?? behaviorIssue(form.scaleDown, 'Scale-down')
  }
  return undefined
}

// ── CronHPA（autoscaling.alibabacloud.com/v1beta1）──────────────────

export type CronMode = 'daily' | 'weekly' | 'hourly' | 'custom'

export interface CronJobRow {
  name: string
  mode: CronMode
  /** daily/weekly 的触发时刻 HH:MM。 */
  time: string
  /** weekly 的星期（0=SUN … 6=SAT）。 */
  weekday: string
  /** hourly 的小时内分钟。 */
  minute: string
  /** custom 的 6 字段 cron（含秒）。 */
  schedule: string
  targetSize: string
  runOnce: boolean
}

export interface CronForm {
  name: string
  jobs: CronJobRow[]
  excludeEnabled: boolean
  excludeDates: string[]
}

export const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']

export function defaultCronForm(workloadName: string): CronForm {
  return {
    name: `${workloadName}-cronhpa`,
    jobs: [{ name: 'scale-up', mode: 'daily', time: '09:00', weekday: '1', minute: '0', schedule: '0 0 9 * * *', targetSize: '5', runOnce: false }],
    excludeEnabled: false,
    excludeDates: [],
  }
}

/** 任务行 → 6 字段 cron（秒 分 时 日 月 周）。 */
export function cronFromJob(row: CronJobRow): string {
  if (row.mode === 'custom') return row.schedule.trim()
  const [hour, minute] = row.time.split(':')
  if (row.mode === 'hourly') return `0 ${Number(row.minute.trim()) || 0} * * * *`
  if (row.mode === 'weekly') return `0 ${Number(minute)} ${Number(hour)} * * ${row.weekday}`
  return `0 ${Number(minute)} ${Number(hour)} * * *`
}

/** 6 字段 cron → 任务行的引导模式（认不出的落 custom 自由编辑）。 */
export function jobFromSchedule(schedule: string): Pick<CronJobRow, 'mode' | 'time' | 'weekday' | 'minute' | 'schedule'> {
  const fallback = { mode: 'custom' as CronMode, time: '09:00', weekday: '1', minute: '0', schedule }
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 6 || fields[0] !== '0') return fallback
  const [, minute, hour, dom, month, dow] = fields
  if (!/^\d+$/.test(minute) || Number(minute) > 59) return fallback
  const pad = (value: string) => value.padStart(2, '0')
  if (dom === '*' && month === '*' && /^\d+$/.test(hour) && Number(hour) <= 23) {
    const time = `${pad(hour)}:${pad(minute)}`
    if (dow === '*') return { ...fallback, mode: 'daily', time }
    if (/^[0-6]$/.test(dow)) return { ...fallback, mode: 'weekly', time, weekday: dow }
    return fallback
  }
  if (hour === '*' && dom === '*' && month === '*' && dow === '*') return { ...fallback, mode: 'hourly', minute }
  return fallback
}

const isCronFields = (value: string, count: number): boolean => {
  const fields = value.trim().split(/\s+/)
  return fields.length === count && fields.every((field) => /^[\d*/,\-?A-Za-z]+$/.test(field))
}

/** 表单 → CronHPA 清单。compatHpa 存在时 scaleTargetRef 指向 HPA（官方兼容方案）。 */
export function buildCronHpa(form: CronForm, target: any, namespace: string, existing?: any, compatHpa?: any): Record<string, unknown> {
  const scaleTargetRef = compatHpa
    ? { apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', name: compatHpa.metadata?.name }
    : { apiVersion: target?.apiVersion ?? 'apps/v1', kind: target?.kind ?? 'Deployment', name: target?.metadata?.name }
  const spec: Record<string, unknown> = {
    scaleTargetRef,
    jobs: form.jobs.map((job) => ({ name: job.name.trim(), schedule: cronFromJob(job), targetSize: Number(job.targetSize.trim()), runOnce: job.runOnce })),
  }
  if (form.excludeEnabled && form.excludeDates.length > 0) spec.excludeDates = form.excludeDates.map((date) => date.trim())
  if (existing) {
    const next = liveCopy(existing, form.name.trim(), namespace, 'autoscaling.alibabacloud.com/v1beta1', 'CronHorizontalPodAutoscaler')
    next.spec = spec
    return next
  }
  return { apiVersion: 'autoscaling.alibabacloud.com/v1beta1', kind: 'CronHorizontalPodAutoscaler', metadata: { name: form.name.trim(), namespace }, spec }
}

/** CronHPA → 表单。jobs 之外的未知 spec 字段返回 undefined。 */
export function formFromCronHpa(cron: any): CronForm | undefined {
  const spec = cron?.spec
  if (!spec || !Array.isArray(spec.jobs) || spec.jobs.length === 0) return undefined
  if (Object.keys(spec).some((key) => !['scaleTargetRef', 'jobs', 'excludeDates'].includes(key))) return undefined
  const jobs: CronJobRow[] = []
  for (const job of spec.jobs) {
    if (typeof job?.name !== 'string' || typeof job?.schedule !== 'string' || !Number.isInteger(job?.targetSize)) return undefined
    if (job.runOnce !== undefined && typeof job.runOnce !== 'boolean') return undefined
    jobs.push({ name: job.name, ...jobFromSchedule(job.schedule), targetSize: String(job.targetSize), runOnce: job.runOnce === true })
  }
  const excludeDates = spec.excludeDates ?? []
  if (!Array.isArray(excludeDates) || excludeDates.some((date: unknown) => typeof date !== 'string')) return undefined
  return { name: cron.metadata?.name ?? '', jobs, excludeEnabled: excludeDates.length > 0, excludeDates }
}

export function cronIssue(form: CronForm, cronhpas: any[], existing: any, unsupported: boolean): string | undefined {
  const common = commonIssue(form, cronhpas, existing, 'CronHorizontalPodAutoscaler')
  if (common) return common
  if (unsupported) return 'The existing CronHorizontalPodAutoscaler uses features this form cannot express. Edit its YAML instead.'
  if (form.jobs.length === 0) return 'Add at least one scheduled job.'
  const names = new Set<string>()
  for (const job of form.jobs) {
    const name = job.name.trim()
    if (!name) return 'Enter a name for every scheduled job.'
    if (names.has(name)) return 'Scheduled job names must be unique.'
    names.add(name)
    if (!isInt(job.targetSize, 0)) return 'Target replicas must be whole numbers of 0 or more.'
    if (job.mode === 'custom') {
      if (!isCronFields(job.schedule, 6)) return 'Cron expressions need 6 fields: seconds minutes hours day month weekday.'
    } else if (job.mode === 'hourly') {
      if (!isInt(job.minute, 0, 59)) return 'Minutes must be whole numbers between 0 and 59.'
    } else if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(job.time)) {
      return 'Enter a valid time of day such as 09:00.'
    }
  }
  if (form.excludeEnabled) {
    for (const date of form.excludeDates) {
      if (!isCronFields(date, 6)) return 'Exclude dates need 6 cron fields such as "* * * 15 11 *".'
    }
  }
  return undefined
}

// ── AHPA（autoscaling.alibabacloud.com/v1beta1）─────────────────────

export interface AhpaMetricRow { resource: 'cpu' | 'memory'; utilization: string }
export interface AhpaBoundRow { cron: string; minReplicas: string; maxReplicas: string }

export interface AhpaForm {
  name: string
  minReplicas: string
  maxReplicas: string
  scaleStrategy: 'observer' | 'auto' | 'proactive' | 'reactive'
  metrics: AhpaMetricRow[]
  stabilization: string
  quantile: string
  scaleUpForward: string
  boundsEnabled: boolean
  bounds: AhpaBoundRow[]
}

export function defaultAhpaForm(workloadName: string): AhpaForm {
  return {
    name: `${workloadName}-ahpa`,
    minReplicas: '1',
    maxReplicas: '10',
    scaleStrategy: 'observer',
    metrics: [{ resource: 'cpu', utilization: '40' }],
    stabilization: '300',
    quantile: '99',
    scaleUpForward: '180',
    boundsEnabled: false,
    bounds: [],
  }
}

/** 表单 → AHPA 清单。instanceBounds 只在启用且有行时写入。 */
export function buildAhpa(form: AhpaForm, target: any, namespace: string, existing?: any): Record<string, unknown> {
  const spec: Record<string, unknown> = {
    scaleStrategy: form.scaleStrategy,
    scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: target?.metadata?.name },
    minReplicas: Number(form.minReplicas.trim()),
    maxReplicas: Number(form.maxReplicas.trim()),
    stabilizationWindowSeconds: Number(form.stabilization.trim()) || 0,
    metrics: form.metrics.map((row) => ({ type: 'Resource', resource: { name: row.resource, target: { type: 'Utilization', averageUtilization: Number(row.utilization.trim()) } } })),
    prediction: { quantile: Number(form.quantile.trim()), scaleUpForward: Number(form.scaleUpForward.trim()) },
  }
  if (form.boundsEnabled && form.bounds.length > 0) {
    spec.instanceBounds = [{
      bounds: form.bounds.map((row) => ({ cron: row.cron.trim(), minReplicas: Number(row.minReplicas.trim()), maxReplicas: Number(row.maxReplicas.trim()) })),
    }]
  }
  if (existing) {
    const next = liveCopy(existing, form.name.trim(), namespace, 'autoscaling.alibabacloud.com/v1beta1', 'AdvancedHorizontalPodAutoscaler')
    next.spec = spec
    return next
  }
  return { apiVersion: 'autoscaling.alibabacloud.com/v1beta1', kind: 'AdvancedHorizontalPodAutoscaler', metadata: { name: form.name.trim(), namespace }, spec }
}

/** AHPA → 表单。Prom/GPU 指标、带 startTime/endTime 的边界等返回 undefined。 */
export function formFromAhpa(ahpa: any): AhpaForm | undefined {
  const spec = ahpa?.spec
  if (!spec || !Number.isInteger(spec.maxReplicas)) return undefined
  const known = ['scaleStrategy', 'scaleTargetRef', 'minReplicas', 'maxReplicas', 'stabilizationWindowSeconds', 'metrics', 'prediction', 'instanceBounds']
  if (Object.keys(spec).some((key) => !known.includes(key))) return undefined
  const strategy = spec.scaleStrategy ?? 'observer'
  if (!['observer', 'auto', 'proactive', 'reactive'].includes(strategy)) return undefined
  const metrics: AhpaMetricRow[] = []
  for (const metric of spec.metrics ?? []) {
    if (metric?.type !== 'Resource') return undefined
    const resource = metric.resource
    if ((resource?.name !== 'cpu' && resource?.name !== 'memory') || resource?.target?.type !== 'Utilization') return undefined
    metrics.push({ resource: resource.name, utilization: String(resource.target.averageUtilization) })
  }
  if (metrics.length === 0) return undefined
  const prediction = spec.prediction
  if (!prediction || !Number.isInteger(prediction.quantile) || !Number.isInteger(prediction.scaleUpForward)) return undefined
  if (Object.keys(prediction).some((key) => key !== 'quantile' && key !== 'scaleUpForward')) return undefined
  const bounds: AhpaBoundRow[] = []
  if (spec.instanceBounds !== undefined) {
    if (!Array.isArray(spec.instanceBounds) || spec.instanceBounds.length !== 1) return undefined
    const group = spec.instanceBounds[0]
    if (!group || Object.keys(group).some((key) => key !== 'bounds') || !Array.isArray(group.bounds)) return undefined
    for (const bound of group.bounds) {
      if (typeof bound?.cron !== 'string' || !Number.isInteger(bound?.minReplicas) || !Number.isInteger(bound?.maxReplicas)) return undefined
      bounds.push({ cron: bound.cron, minReplicas: String(bound.minReplicas), maxReplicas: String(bound.maxReplicas) })
    }
  }
  return {
    name: ahpa.metadata?.name ?? '',
    minReplicas: String(spec.minReplicas ?? 1),
    maxReplicas: String(spec.maxReplicas),
    scaleStrategy: strategy,
    metrics,
    stabilization: String(spec.stabilizationWindowSeconds ?? 300),
    quantile: String(prediction.quantile),
    scaleUpForward: String(prediction.scaleUpForward),
    boundsEnabled: bounds.length > 0,
    bounds,
  }
}

export function ahpaIssue(form: AhpaForm, ahpas: any[], existing: any, unsupported: boolean): string | undefined {
  const common = commonIssue(form, ahpas, existing, 'AdvancedHorizontalPodAutoscaler')
  if (common) return common
  if (unsupported) return 'The existing AdvancedHorizontalPodAutoscaler uses features this form cannot express. Edit its YAML instead.'
  if (form.metrics.length === 0) return 'Add at least one metric.'
  for (const row of form.metrics) {
    if (!isInt(row.utilization, 1, 100)) return 'Utilization targets must be whole percentages between 1 and 100.'
  }
  if (!isInt(form.stabilization, 0, 3600)) return 'The scale-down cooldown must be 0 to 3600 seconds.'
  if (!isInt(form.quantile, 0, 100)) return 'The prediction quantile must be between 0 and 100.'
  if (!isInt(form.scaleUpForward, 0, 3600)) return 'The cold-start time must be 0 to 3600 seconds.'
  if (form.boundsEnabled) {
    for (const row of form.bounds) {
      if (!isCronFields(row.cron, 5)) return 'Bounds cron expressions need 5 fields: minutes hours day month weekday.'
      if (!isInt(row.minReplicas, 1) || !isInt(row.maxReplicas, 1)) return 'Bounds replicas must be whole numbers of at least 1.'
      if (Number(row.maxReplicas.trim()) < Number(row.minReplicas.trim())) return 'Bounds maximum replicas must be greater than or equal to the minimum.'
    }
  }
  return undefined
}