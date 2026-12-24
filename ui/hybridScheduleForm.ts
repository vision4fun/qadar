// 混合算力调度（ACK ResourcePolicy）的表单 ↔ 清单纯函数层。
// 参考 ACK《为应用配置自定义弹性资源优先级调度》文档：
// https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/configure-priority-based-resource-scheduling
// ResourcePolicy 通过 label selector 匹配 Pod，调度器按 units 顺序尝试调度
// （资源不足或达到 max 才溢出到下一单元），缩容按逆序 BestEffort 执行。
// 工作负载本体零改动；更新时克隆 live 对象只覆写建模字段（units /
// whenTryNextUnits），preemptPolicy 等高级配置原样保留。
import { validateRFC1123Label, validateRFC1123Subdomain } from '@skyhook-io/k8s-ui/utils/validators'

export const RESOURCE_POLICY_GROUP = 'scheduling.alibabacloud.com'
export const NODEPOOL_LABEL = 'alibabacloud.com/nodepool-id'
export const NODEPOOL_NAME_LABEL = 'alibabacloud.com/nodepool-name'

export type UnitResource = 'ecs' | 'eci' | 'acs'
/** ECS 单元的节点圈定方式：节点池 / 自定义标签 / 全部 ECS 节点。ECI/ACS 恒为 any。 */
export type UnitSelection = 'pool' | 'label' | 'any'

export interface HybridUnit {
  resource: UnitResource
  selection: UnitSelection
  poolId: string
  key: string
  value: string
  /** 本单元最多调度的 Pod 数（整数字符串，空 = 不限）。 */
  max: string
}

export const OVERFLOW_POLICIES = ['LackResourceOrExceedMax', 'ExceedMax', 'TimeoutOrExceedMax', 'LackResourceAndNoTerminating'] as const
export type OverflowPolicy = typeof OVERFLOW_POLICIES[number]

export interface HybridScheduleForm {
  name: string
  units: HybridUnit[]
  overflow: OverflowPolicy
  /** TimeoutOrExceedMax 的等待时长（如 30s / 1m / 2h）。 */
  timeout: string
}

export const DEFAULT_TIMEOUT = '1m'
const DURATION = /^\d+(s|m|h)$/

export function emptyUnit(resource: UnitResource = 'ecs'): HybridUnit {
  return { resource, selection: resource === 'ecs' ? 'pool' : 'any', poolId: '', key: '', value: '', max: '' }
}

export interface NodePool { id: string; name: string; count: number }

/** 从节点列表发现 ACK 节点池（nodepool-id 标签聚合，名称取 nodepool-name 标签）。 */
export function poolOptions(nodes: any[]): NodePool[] {
  const pools = new Map<string, NodePool>()
  for (const node of nodes ?? []) {
    const id = node?.metadata?.labels?.[NODEPOOL_LABEL]
    if (typeof id !== 'string' || !id) continue
    const name = node?.metadata?.labels?.[NODEPOOL_NAME_LABEL]
    const pool = pools.get(id)
    if (pool) {
      pool.count += 1
      if (typeof name === 'string' && name) pool.name = name
    } else {
      pools.set(id, { id, name: typeof name === 'string' && name ? name : id, count: 1 })
    }
  }
  return [...pools.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

/** selector 全部命中工作负载 Pod 标签的 ResourcePolicy 即本次要编辑的对象。 */
export function findWorkloadPolicy(policies: any[], podLabels: Record<string, string>): any {
  return (policies ?? []).find((policy: any) => {
    const selector = policy?.spec?.selector
    const entries = Object.entries(selector ?? {})
    return entries.length > 0 && entries.every(([k, v]) => podLabels[k] === v)
  })
}

/**
 * ResourcePolicy → 表单。只认 ecs/eci/acs 单元且 nodeSelector 至多一个键
 * （nodepool-id → 节点池模式，其它 → 标签模式）；podLabels/podAnnotations/
 * maxResources、多键 selector、未知溢出策略等表达不了的形态返回 undefined，
 * 由对话框劝退到 YAML 编辑，而不是生成一份会丢语义的清单。
 */
export function formFromPolicy(policy: any): Pick<HybridScheduleForm, 'units' | 'overflow' | 'timeout'> | undefined {
  const spec = policy?.spec
  const rawUnits = spec?.units
  if (!Array.isArray(rawUnits) || rawUnits.length === 0) return undefined
  const units: HybridUnit[] = []
  for (const raw of rawUnits) {
    if (!raw || typeof raw !== 'object') return undefined
    const keys = Object.keys(raw)
    if (keys.some((k) => !['resource', 'nodeSelector', 'max'].includes(k))) return undefined
    const resource = raw.resource
    if (!['ecs', 'eci', 'acs'].includes(resource)) return undefined
    if (raw.max !== undefined && (typeof raw.max !== 'number' || !Number.isInteger(raw.max) || raw.max < 1)) return undefined
    const selectorEntries = Object.entries(raw.nodeSelector ?? {})
    if (selectorEntries.length > 1) return undefined
    const unit = emptyUnit(resource)
    unit.max = raw.max !== undefined ? String(raw.max) : ''
    if (selectorEntries.length === 1) {
      const [key, value] = selectorEntries[0]
      if (typeof value !== 'string') return undefined
      if (key === NODEPOOL_LABEL) {
        unit.selection = 'pool'
        unit.poolId = value
      } else {
        unit.selection = 'label'
        unit.key = key
        unit.value = value
      }
    } else {
      unit.selection = 'any'
    }
    // ECI/ACS 单元带 selector 时表单无处安放，同样劝退。
    if (resource !== 'ecs' && unit.selection !== 'any') return undefined
    units.push(unit)
  }
  const rawOverflow = spec?.whenTryNextUnits
  let overflow: OverflowPolicy = 'LackResourceOrExceedMax'
  let timeout = DEFAULT_TIMEOUT
  if (rawOverflow !== undefined) {
    if (!rawOverflow || typeof rawOverflow !== 'object') return undefined
    const keys = Object.keys(rawOverflow)
    if (keys.some((k) => !['policy', 'timeout'].includes(k))) return undefined
    if (!OVERFLOW_POLICIES.includes(rawOverflow.policy)) return undefined
    overflow = rawOverflow.policy
    if (rawOverflow.timeout !== undefined) {
      if (typeof rawOverflow.timeout !== 'string' || !DURATION.test(rawOverflow.timeout)) return undefined
      timeout = rawOverflow.timeout
    }
  }
  return { units, overflow, timeout }
}

const labelKeyValid = (key: string): boolean => {
  const parts = key.split('/')
  if (parts.length > 2) return false
  const name = parts[parts.length - 1]
  if (!name || !validateRFC1123Label(name).valid) return false
  return parts.length === 1 || validateRFC1123Subdomain(parts[0]).valid
}

export function hybridScheduleIssue(form: HybridScheduleForm, policies: any[], existing: any, unsupported: boolean, podLabels: Record<string, string>): string | undefined {
  const name = form.name.trim()
  if (!name) return 'Enter a name for the ResourcePolicy.'
  const nameCheck = validateRFC1123Subdomain(name)
  if (!nameCheck.valid) return nameCheck.error
  if (unsupported) return 'The existing ResourcePolicy uses features this form cannot express — edit its YAML instead.'
  if (!existing && Object.keys(podLabels ?? {}).length === 0) return 'The workload Pod template has no labels to select.'
  if (form.units.length === 0) return 'Add at least one scheduling unit.'
  for (let i = 0; i < form.units.length; i++) {
    const unit = form.units[i]
    if (unit.resource === 'ecs') {
      if (unit.selection === 'pool' && !unit.poolId.trim()) return `Pick a node pool for unit ${i + 1}.`
      if (unit.selection === 'label') {
        if (!unit.key.trim()) return `Enter a label key for unit ${i + 1}.`
        if (!labelKeyValid(unit.key.trim())) return `Unit ${i + 1} has an invalid label key.`
      }
    }
    const max = unit.max.trim()
    if (max && (!/^\d+$/.test(max) || Number(max) < 1)) return `Unit ${i + 1} max must be a whole number of at least 1.`
  }
  if (form.overflow === 'TimeoutOrExceedMax') {
    const timeout = form.timeout.trim()
    if (!DURATION.test(timeout) || Number(timeout.slice(0, -1)) < 1) return 'Enter a timeout like 30s, 1m or 2h.'
  }
  // 新名字不能撞上命名空间里其它 ResourcePolicy（本次 apply 更新的除外）。
  const updated = existing?.metadata?.name
  if ((policies ?? []).some((policy: any) => policy?.metadata?.name === name && policy?.metadata?.name !== updated)) {
    return 'This name is already used by another ResourcePolicy.'
  }
  return undefined
}

/** 表单 → spec.units。每个单元对象新建，避免 yaml 序列化出锚点别名。 */
export function unitsFromForm(form: HybridScheduleForm): Record<string, unknown>[] {
  return form.units.map((unit) => {
    const out: Record<string, unknown> = { resource: unit.resource }
    if (unit.resource === 'ecs') {
      if (unit.selection === 'pool') out.nodeSelector = { [NODEPOOL_LABEL]: unit.poolId.trim() }
      else if (unit.selection === 'label') out.nodeSelector = { [unit.key.trim()]: unit.value }
    }
    const max = unit.max.trim()
    if (max) out.max = Number(max)
    return out
  })
}

const overflowFromForm = (form: HybridScheduleForm): Record<string, unknown> | undefined => {
  if (form.overflow === 'LackResourceOrExceedMax') return undefined
  return {
    policy: form.overflow,
    ...(form.overflow === 'TimeoutOrExceedMax' ? { timeout: form.timeout.trim() } : {}),
  }
}

/**
 * 表单 → ResourcePolicy 清单。更新时克隆 live 对象只覆写 units 与溢出策略
 * （selector/preemptPolicy 等其余配置原样保留），并剥掉 status 与服务端元数据；
 * 新建时 selector 取工作负载 Pod 模板标签（模板标签跨版本稳定，不含
 * pod-template-hash）。默认溢出策略不写 whenTryNextUnits，保持清单精简。
 */
export function buildResourcePolicy(form: HybridScheduleForm, namespace: string, podLabels: Record<string, string>, existing: any): Record<string, unknown> {
  const units = unitsFromForm(form)
  const overflow = overflowFromForm(form)
  if (existing) {
    const next = structuredClone(existing)
    next.metadata = { ...next.metadata, name: form.name.trim(), namespace }
    for (const key of ['resourceVersion', 'uid', 'creationTimestamp', 'generation', 'managedFields', 'selfLink']) delete next.metadata[key]
    delete next.status
    next.spec = next.spec ?? {}
    next.spec.strategy = 'prefer'
    next.spec.units = units
    if (overflow) next.spec.whenTryNextUnits = overflow
    else delete next.spec.whenTryNextUnits
    return next
  }
  return {
    apiVersion: `${RESOURCE_POLICY_GROUP}/v1alpha1`,
    kind: 'ResourcePolicy',
    metadata: { name: form.name.trim(), namespace },
    spec: {
      selector: { ...podLabels },
      strategy: 'prefer',
      units,
      ...(overflow ? { whenTryNextUnits: overflow } : {}),
    },
  }
}