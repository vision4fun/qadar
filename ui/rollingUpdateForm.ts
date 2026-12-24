// 分批滚动更新（Argo Rollouts）的表单 ↔ 清单纯函数层。
// 主形态为原地转换：把 live Deployment 克隆为同名 Rollout（模板/选择器原样，
// pod-template-hash 一致 → 认领现有 RS、Pod 零重启），strategy 换成 canary
// steps——每批 setWeight 后跟一个 pause，manual pause（{}）等人确认，timed
// pause（{duration: Ns}）到时自动放行；批次在下次变更时生效。
// 兼容形态：workloadRef 引用型 Rollout 的 steps 编辑（buildRollout 更新路径）。
// 审查/提交通道复用 CreateResourceDialog。
import { validateRFC1123Subdomain } from '@skyhook-io/k8s-ui/utils/validators'

export interface RollingUpdateForm {
  name: string
  /** 每批新版本占比（整数字符串），须严格递增，最后一批可达 100。 */
  batches: string[]
  pauseMode: 'manual' | 'timed'
  pauseSeconds: string
}

export const DEFAULT_BATCHES = ['20', '50', '80']
export const DEFAULT_PAUSE_SECONDS = '60'

/** 表单 → canary steps。pause 对象每批新建，避免 yaml 序列化出锚点别名。 */
export function stepsFromForm(form: RollingUpdateForm): Record<string, unknown>[] {
  return form.batches.flatMap((weight) => [
    { setWeight: Number(weight.trim()) },
    { pause: form.pauseMode === 'timed' ? { duration: `${Number(form.pauseSeconds.trim())}s` } : {} },
  ])
}

/**
 * canary steps → 表单。只认严格的 setWeight/pause 交替序列，且所有 pause 同为
 * manual 或同为 timed；分析步骤、混合 pause 等表达不了的形态返回 undefined，
 * 由对话框劝退到 YAML 编辑，而不是生成一份会丢语义的清单。
 */
export function formFromSteps(steps: unknown): Pick<RollingUpdateForm, 'batches' | 'pauseMode' | 'pauseSeconds'> | undefined {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length % 2 !== 0) return undefined
  const batches: string[] = []
  let pauseMode: 'manual' | 'timed' | undefined
  let pauseSeconds = DEFAULT_PAUSE_SECONDS
  for (let i = 0; i < steps.length; i += 2) {
    const weight = steps[i]
    const pause = steps[i + 1]
    if (!weight || typeof weight !== 'object') return undefined
    const weightKeys = Object.keys(weight)
    const setWeight = (weight as Record<string, unknown>).setWeight
    if (weightKeys.length !== 1 || weightKeys[0] !== 'setWeight' || typeof setWeight !== 'number' || !Number.isInteger(setWeight)) return undefined
    if (!pause || typeof pause !== 'object') return undefined
    const pauseKeys = Object.keys(pause)
    const pauseBody = (pause as Record<string, unknown>).pause
    if (pauseKeys.length !== 1 || pauseKeys[0] !== 'pause' || !pauseBody || typeof pauseBody !== 'object') return undefined
    const bodyKeys = Object.keys(pauseBody)
    if (bodyKeys.length === 0) {
      if (pauseMode === 'timed') return undefined
      pauseMode = 'manual'
    } else if (bodyKeys.length === 1 && bodyKeys[0] === 'duration' && /^\d+s$/.test(String((pauseBody as Record<string, unknown>).duration))) {
      if (pauseMode === 'manual') return undefined
      pauseMode = 'timed'
      pauseSeconds = String(parseInt(String((pauseBody as Record<string, unknown>).duration), 10))
    } else {
      return undefined
    }
    batches.push(String(setWeight))
  }
  return { batches, pauseMode: pauseMode ?? 'manual', pauseSeconds }
}

/** workloadRef 指向该 Deployment 的 Rollout 即本次要编辑的对象。 */
export function findWorkloadRollout(rollouts: any[], workloadName: string): any {
  return (rollouts ?? []).find((rollout: any) => {
    const ref = rollout?.spec?.workloadRef
    return ref?.kind === 'Deployment' && ref?.name === workloadName && (!ref?.apiVersion || ref.apiVersion === 'apps/v1')
  })
}

export function rollingUpdateIssue(form: RollingUpdateForm, rollouts: any[], existing: any, stepsUnsupported: boolean): string | undefined {
  const name = form.name.trim()
  if (!name) return 'Enter a name for the Rollout.'
  const nameCheck = validateRFC1123Subdomain(name)
  if (!nameCheck.valid) return nameCheck.error
  if (stepsUnsupported) return 'The existing canary steps use features this form cannot express. Edit the YAML of the Rollout instead.'
  if (existing && !existing.spec?.strategy?.canary) return 'This Rollout does not use a canary strategy. Edit its YAML instead.'
  if (form.batches.length === 0) return 'Add at least one batch.'
  let previous = 0
  for (const batch of form.batches) {
    const weight = batch.trim()
    if (!/^\d+$/.test(weight) || Number(weight) < 1 || Number(weight) > 100) return 'Batch weights must be whole numbers between 1 and 100.'
    if (Number(weight) <= previous) return 'Batch weights must increase from batch to batch.'
    previous = Number(weight)
  }
  if (form.pauseMode === 'timed') {
    const seconds = form.pauseSeconds.trim()
    if (!/^\d+$/.test(seconds) || Number(seconds) < 1) return 'Enter a pause of at least 1 second.'
  }
  // 新名字不能撞上命名空间里其它 Rollout（本次 apply 更新的除外）。
  const updated = existing?.metadata?.name
  if ((rollouts ?? []).some((rollout: any) => rollout?.metadata?.name === name && rollout?.metadata?.name !== updated)) {
    return 'This name is already used by another Rollout.'
  }
  return undefined
}

/** 预览用的每批新版本 Pod 数（Argo 按占比向上取整，副本少时是近似）。 */
export function batchPodCount(replicas: number, weight: number): number {
  if (!Number.isFinite(replicas) || replicas <= 0 || !Number.isFinite(weight) || weight <= 0) return 0
  return Math.ceil((replicas * weight) / 100)
}

// 应用分组成员标签（pkg/subject 级联第 6–8 层）。接管后 Applications 只列
// Rollout 行（被引用 Deployment 被去重跳过），继承这些标签才能让应用行名与
// 归组保持不变；管理者标签（Argo/Flux/Helm）不复制——Rollout 并非由它们部署。
const APP_GROUPING_LABELS = ['app.kubernetes.io/instance', 'app.kubernetes.io/part-of', 'app.kubernetes.io/name']

/**
 * 新建 Rollout 继承的应用分组标签。裸负载（无成员标签）时用 Deployment 名
 * 合成 app.kubernetes.io/name：否则接管后应用行名会从 nginx 漂成 nginx-rollout。
 */
export function inheritedAppLabels(deployment: any): Record<string, string> | undefined {
  const source = deployment?.metadata?.labels ?? {}
  const labels: Record<string, string> = {}
  for (const key of APP_GROUPING_LABELS) {
    const value = source[key]
    if (typeof value === 'string' && value) labels[key] = value
  }
  if (Object.keys(labels).length === 0 && deployment?.metadata?.name) {
    labels['app.kubernetes.io/name'] = deployment.metadata.name
  }
  return Object.keys(labels).length > 0 ? labels : undefined
}

/**
 * 表单 → Rollout 清单。更新时克隆 live 对象只覆写 steps（trafficRouting 等
 * 其余 canary 配置原样保留），并剥掉 status 与服务端元数据；新建时从
 * Deployment 取 replicas/selector，模板经 workloadRef 引用而不复制。
 * workloadRef.scaleDown=progressively：随批次缩容被引用 Deployment 完成接管，
 * 失败/中止时缩回（Argo 默认 never 会双跑）；更新时治愈缺失该字段的旧对象。
 */
export function buildRollout(form: RollingUpdateForm, deployment: any, namespace: string, existing: any): Record<string, unknown> {
  const steps = stepsFromForm(form)
  if (existing) {
    const next = structuredClone(existing)
    next.metadata = { ...next.metadata, name: form.name.trim(), namespace }
    delete next.metadata.resourceVersion
    delete next.metadata.uid
    delete next.metadata.creationTimestamp
    delete next.metadata.generation
    delete next.metadata.managedFields
    delete next.status
    next.spec = next.spec ?? {}
    next.spec.strategy = next.spec.strategy ?? {}
    next.spec.strategy.canary = { ...(next.spec.strategy.canary ?? {}), steps }
    if (next.spec.replicas === undefined) next.spec.replicas = deployment?.spec?.replicas ?? 1
    // 治愈早期未写 scaleDown 的接管：Argo 默认 never 会让 Deployment 满副本
    // 与 Rollout 双跑；progressively 随批次缩容、失败/中止时缩回。
    if (next.spec.workloadRef?.kind === 'Deployment' && !next.spec.workloadRef.scaleDown) next.spec.workloadRef.scaleDown = 'progressively'
    return next
  }
  const labels = inheritedAppLabels(deployment)
  return {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Rollout',
    metadata: { name: form.name.trim(), namespace, ...(labels ? { labels } : {}) },
    spec: {
      replicas: deployment?.spec?.replicas ?? 1,
      selector: deployment?.spec?.selector ?? { matchLabels: deployment?.spec?.template?.metadata?.labels ?? {} },
      workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: deployment?.metadata?.name, scaleDown: 'progressively' },
      strategy: { canary: { steps } },
    },
  }
}

/**
 * 原地转换清单：live Deployment 克隆为同名 Rollout。模板/选择器/标签原样保留
 * （pod-template-hash 一致，控制器认领现有 RS，Pod 零重启），strategy 换成
 * canary steps；名称锁定为 Deployment 名（忽略 form.name）。存在引用型 Rollout
 * 时继承其余 canary 配置（trafficRouting 等）与期望副本数——被引用 Deployment
 * 可能已被 progressively 缩容，期望值以引用型 Rollout 为准。
 */
export function buildConvertedRollout(deployment: any, form: RollingUpdateForm, namespace: string, referencing?: any): Record<string, unknown> {
  const out: any = structuredClone(deployment ?? {})
  out.apiVersion = 'argoproj.io/v1alpha1'
  out.kind = 'Rollout'
  const meta = out.metadata ?? {}
  meta.namespace = namespace
  for (const key of ['managedFields', 'resourceVersion', 'uid', 'creationTimestamp', 'generation', 'selfLink', 'finalizers']) delete meta[key]
  if (meta.annotations) {
    delete meta.annotations['deployment.kubernetes.io/revision']
    delete meta.annotations['kubectl.kubernetes.io/last-applied-configuration']
    if (Object.keys(meta.annotations).length === 0) delete meta.annotations
  }
  out.metadata = meta
  const spec = out.spec ?? {}
  delete spec.paused
  spec.replicas = referencing?.spec?.replicas ?? spec.replicas ?? 1
  spec.strategy = { canary: { ...(referencing?.spec?.strategy?.canary ?? {}), steps: stepsFromForm(form) } }
  out.spec = spec
  delete out.status
  return out
}