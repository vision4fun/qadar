// Rollout → Deployment 反向原地转换（convertToInPlace 的镜像）。
// 顺序（每步幂等，部分失败后从对话框重试可续跑）：
//   1. 探针取 Deployment 的 pod-template-hash D：hash 只依赖 template，与对象名
//      无关。先建一个 replicas=0 的探针 Deployment 让控制器算出 D（不产生 Pod），
//      读到 D 即删探针；放在破坏性删除之前，探针失败时 Rollout 仍完好可安全中止。
//      探针与最终清单的模板都带上活跃 RS 模板里的 hash 标签（pod-template-hash
//      与/或 rollouts-pod-template-hash）：这些标签被注入 RS 模板且 RS selector
//      含它（immutable，模板标签必须继续满足 selector，剥不掉），认领又要求
//      模板深相等（hash 标签除外）——只能让 Deployment 模板反过来带上它们
//      （Pod 本就带这些标签，零影响）；
//   2. 给现存活跃 RS 补 pod-template-hash=D（列表 item 可能缺 GVK，PUT 前补齐）。
//      Argo 建的 RS 只带 rollouts-pod-template-hash，Deployment 控制器按
//      pod-template-hash 找 newRS（FindNewReplicaSet 先查 hash），不补标签就会
//      另建 RS 重启 Pod。同样放在破坏性删除之前，失败可安全中止；
//   3. 给 Rollout 加 orphan GC finalizer 后删除——服务端删除通道见到该 finalizer
//      会保留 orphan 传播（pkg/k8score/deletion_policy.go，对 CRD 同样生效），
//      RS/Pod 全部保留继续服务；删除失败则回滚 finalizer；
//   3.5 轮询等 Rollout 彻底消失（orphan finalizer 由 GC 异步清理，DELETE 接受≠
//      对象已删）——RS 仍带指向 terminating Rollout 的 ownerReference 时
//      Deployment 控制器不会认领，会另建 RS 导致 Pod 重建；
//   4. 创建同名 Deployment（模板克隆自 live 对象，strategy 换原生 RollingUpdate）；
//      补过标签的旧 RS 经 hash 精确命中被认领 → 复用现有 Pod；重试撞上
//      AlreadyExists 时退化为 apply。
// Deployment 控制器的 RS informer 无标签过滤（与 Argo 不同），认领只看
// selector 匹配 + hash/模板，故无需探针之外的额外收录等待。
// API 函数全部注入，便于组件测试用替身驱动真实编排。radar 零修改。
import yaml from 'yaml'

export interface RevertDeps {
  update: (args: { kind: string; namespace: string; name: string; yaml: string }) => Promise<any>
  remove: (args: { kind: string; group?: string; namespace: string; name: string; uid?: string }) => Promise<any>
  apply: (args: { yaml: string; mode: 'apply' | 'create'; dryRun?: boolean; reviewedResourceVersions?: Record<number, string>; reviewedContext?: string }) => Promise<any[]>
  listRollouts: (namespace: string) => Promise<any[]>
  /** 提供后启用零重启路径：探针取 hash + 给旧 RS 补 pod-template-hash。 */
  listReplicaSets?: (namespace: string) => Promise<any[]>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const isNotFound = (error: unknown) => /not found|404/i.test(String((error as any)?.message ?? error))
const alreadyExists = (error: unknown) => /already exists/i.test(String((error as any)?.message ?? error))

// 键序无关的深相等（API 返回的 RS 模板与清单模板键序可能不同）。
const deepEqual = (a: any, b: any): boolean => {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]))
  }
  return false
}

const READY_TIMEOUT_MS = 120000
const READY_POLL_MS = 2000

// RS 模板里可能携带的 hash 标签：Deployment 建的 RS 带 pod-template-hash，
// Argo 建的带 rollouts-pod-template-hash；正向转换认领的 Deployment 旧 RS
// 则保留前者。两者都可能进 RS selector（immutable），比较时排除、对齐时复制。
const HASH_LABELS = ['pod-template-hash', 'rollouts-pod-template-hash']

/**
 * 反向转换清单：live Rollout 克隆为同名 Deployment。模板/选择器/标签原样保留
 * （补过 pod-template-hash 的旧 RS 被认领，Pod 零重启），strategy 换成原生
 * RollingUpdate（25% surge / 25% unavailable）——canary steps、pause 与
 * trafficRouting 随之丢弃；paused/workloadRef 等 Rollout 特有字段剥掉。
 */
export function buildConvertedDeployment(rollout: any, namespace: string): Record<string, unknown> {
  const out: any = structuredClone(rollout ?? {})
  out.apiVersion = 'apps/v1'
  out.kind = 'Deployment'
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
  delete spec.workloadRef
  spec.replicas = spec.replicas ?? 1
  spec.strategy = { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } }
  out.spec = spec
  delete out.status
  return out
}

export async function convertToDeployment(opts: {
  /** 打开对话框时的 live Rollout 快照（转换基准，内联模板型）。 */
  rollout: any
  /** 审查通过的 Deployment 清单 YAML。 */
  manifest: string
  reviewedResourceVersions?: Record<number, string>
  reviewedContext?: string
}, deps: RevertDeps): Promise<any[]> {
  const { rollout, manifest } = opts
  const namespace = rollout?.metadata?.namespace
  const name = rollout?.metadata?.name
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let live = rollout

  // 1) 探针取 Deployment 的 pod-template-hash D（只依赖 template）。replicas=0
  //    不产生 Pod；放在破坏性删除之前，失败可安全中止。读到 D 后立即删探针
  //    （无 finalizer，Background 级联清掉其 0 副本 RS）。
  //    模板对齐：hash 标签被注入 RS 模板，且 RS selector 可能含它（immutable，
  //    模板标签剥不掉）；认领要求模板深相等（hash 标签除外），故探针与最终
  //    清单的模板都反向带上活跃 RS 模板里的 hash 标签（Pod 本就带它们，零影响）。
  let rsHash: string | undefined
  let effectiveManifest = manifest
  const probeName = `${name}-hashprobe`
  if (deps.listReplicaSets) {
    const active = (await deps.listReplicaSets(namespace)).filter((r: any) =>
      Number(r?.spec?.replicas ?? 0) > 0
      && String(r?.metadata?.name ?? '').startsWith(`${name}-`)
      && !String(r?.metadata?.name ?? '').startsWith(`${probeName}-`))
    const parsed: any = yaml.parse(manifest)
    if (active.length === 1) {
      // RS 模板与清单模板除 hash 标签外必须一致，否则认领不了，安全中止。
      const rsTpl: any = active[0]?.spec?.template ?? {}
      const stripHash = (labels: Record<string, string>) => Object.fromEntries(Object.entries(labels ?? {}).filter(([k]) => !HASH_LABELS.includes(k)))
      const rsLabels = stripHash(rsTpl?.metadata?.labels)
      const manifestLabels = stripHash(parsed?.spec?.template?.metadata?.labels)
      const rsSpec = { ...rsTpl, metadata: { ...rsTpl.metadata, labels: rsLabels } }
      const manifestSpec = { ...(parsed?.spec?.template ?? {}), metadata: { ...(parsed?.spec?.template?.metadata ?? {}), labels: manifestLabels } }
      if (!deepEqual(rsSpec, manifestSpec)) {
        throw new Error('The running ReplicaSet template differs from the Rollout template; nothing was converted. Finish the rollout, then retry.')
      }
      const hashLabels = Object.fromEntries(Object.entries(rsTpl?.metadata?.labels ?? {}).filter(([k]) => HASH_LABELS.includes(k)))
      parsed.spec.template.metadata = { ...(parsed.spec.template.metadata ?? {}), labels: { ...(parsed?.spec?.template?.metadata?.labels ?? {}), ...hashLabels } }
      effectiveManifest = yaml.stringify(parsed)
    }
    const probe = {
      apiVersion: 'apps/v1', kind: 'Deployment',
      metadata: { name: probeName, namespace },
      spec: { replicas: 0, selector: parsed?.spec?.selector, template: parsed?.spec?.template },
    }
    try {
      await deps.apply({ yaml: yaml.stringify(probe), mode: 'create' })
    } catch (error) {
      if (!alreadyExists(error)) throw error
    }
    const deadline = now() + READY_TIMEOUT_MS
    for (;;) {
      const rs = (await deps.listReplicaSets(namespace)).find((r: any) =>
        String(r?.metadata?.name ?? '').startsWith(`${probeName}-`) && r?.metadata?.labels?.['pod-template-hash'])
      if (rs) { rsHash = rs.metadata.labels['pod-template-hash']; break }
      if (now() >= deadline) {
        await deps.remove({ kind: 'deployments', group: 'apps', namespace, name: probeName }).catch(() => {})
        throw new Error('Could not determine the Deployment pod-template hash; nothing was converted. Try again.')
      }
      await sleep(READY_POLL_MS)
    }
    await deps.remove({ kind: 'deployments', group: 'apps', namespace, name: probeName }).catch(() => {})
  }

  // 2) 给现存活跃 RS 补 pod-template-hash=D，让 Deployment 控制器按 hash 精确
  //    命中且模板深相等（步骤 1 已对齐）而认领，否则另建 RS 重启 Pod。放在
  //    破坏性删除之前：补标签失败时 Rollout 仍完好可安全中止，不会留下
  //    「已删未建」空窗。列表 item 可能不带 apiVersion/kind，PUT 前补齐 GVK。
  //    已带 D 的跳过（重试幂等）。
  if (deps.listReplicaSets && rsHash) {
    const active = (await deps.listReplicaSets(namespace)).filter((r: any) =>
      Number(r?.spec?.replicas ?? 0) > 0
      && String(r?.metadata?.name ?? '').startsWith(`${name}-`)
      && !String(r?.metadata?.name ?? '').startsWith(`${probeName}-`))
    let changed = false
    for (const rs of active) {
      if (rs?.metadata?.labels?.['pod-template-hash'] === rsHash) continue
      const patched: any = structuredClone(rs)
      delete patched.status
      patched.apiVersion = patched.apiVersion || 'apps/v1'
      patched.kind = patched.kind || 'ReplicaSet'
      patched.metadata = { ...patched.metadata, labels: { ...patched.metadata?.labels, 'pod-template-hash': rsHash } }
      await deps.update({ kind: 'replicasets', namespace, name: patched.metadata.name, yaml: yaml.stringify(patched) })
      changed = true
    }
    if (changed) await sleep(READY_POLL_MS)
  }

  // 3) orphan finalizer + 删除 Rollout：RS/Pod 保留继续服务。
  let orphanAdded = false
  try {
    const withFinalizer: any = structuredClone(live)
    withFinalizer.apiVersion = withFinalizer.apiVersion || 'argoproj.io/v1alpha1'
    withFinalizer.kind = withFinalizer.kind || 'Rollout'
    delete withFinalizer.status
    const finalizers: string[] = withFinalizer.metadata?.finalizers ?? []
    if (!finalizers.includes('orphan')) {
      withFinalizer.metadata = { ...withFinalizer.metadata, finalizers: [...finalizers, 'orphan'] }
      live = (await deps.update({ kind: 'rollouts', namespace, name, yaml: yaml.stringify(withFinalizer) })) ?? withFinalizer
      orphanAdded = true
    }
    await deps.remove({ kind: 'rollouts', group: 'argoproj.io', namespace, name, uid: live?.metadata?.uid })
  } catch (error) {
    if (!isNotFound(error)) {
      if (orphanAdded) {
        // 删除失败回滚 finalizer，避免影响后续正常删除的传播行为。
        const rollback: any = structuredClone(live)
        rollback.apiVersion = rollback.apiVersion || 'argoproj.io/v1alpha1'
        rollback.kind = rollback.kind || 'Rollout'
        delete rollback.status
        rollback.metadata = { ...rollback.metadata, finalizers: (rollback.metadata?.finalizers ?? []).filter((f: string) => f !== 'orphan') }
        await deps.update({ kind: 'rollouts', namespace, name, yaml: yaml.stringify(rollback) }).catch(() => {})
      }
      throw error
    }
    // 404：Rollout 已不在（重试场景），直接继续创建 Deployment。
  }

  // 3.5) 等 Rollout 彻底消失再建 Deployment。DELETE 被接受时对象仍在
  //      terminating（orphan finalizer 由 GC 异步清理），RS 仍带指向 Rollout
  //      的 ownerReference；Deployment 控制器不认领仍被其它控制器拥有的 RS，
  //      会另建 RS 导致 Pod 重建。finalizer 清完、对象删除 ⟹ RS 已被 orphan，
  //      此时建 Deployment 才能经 hash 认领现有 RS（Pod 零重启）。
  {
    const deadline = now() + READY_TIMEOUT_MS
    for (;;) {
      const stillThere = (await deps.listRollouts(namespace)).some((r: any) => r?.metadata?.name === name)
      if (!stillThere) break
      if (now() >= deadline) throw new Error('The Rollout was deleted but is still terminating; the Deployment was not created. Wait for it to disappear, then retry.')
      await sleep(READY_POLL_MS)
    }
  }

  // 4) 创建同名 Deployment（模板已对齐活跃 RS）；重试时已存在则退化为 apply。
  let results: any[]
  try {
    results = await deps.apply({ yaml: effectiveManifest, mode: 'create', reviewedResourceVersions: opts.reviewedResourceVersions, reviewedContext: opts.reviewedContext })
  } catch (error) {
    if (!alreadyExists(error)) throw error
    results = await deps.apply({ yaml: effectiveManifest, mode: 'apply' })
  }
  return results
}