// 原地转换编排：把 Deployment 换成同名 Rollout 且 Pod 零重启、流量不中断。
// 顺序（每步幂等，部分失败后从对话框重试可续跑）：
//   1. 引用型场景先把被引用 Deployment 扩回全量就绪（可能已被 progressively
//      缩容），保证稍后删除引用型 Rollout 时流量不断；
//   2. 给 Deployment 加 orphan GC finalizer 后删除——服务端删除通道见到该
//      finalizer 会保留 orphan 传播（pkg/k8score/deletion_policy.go），RS/Pod
//      全部保留继续服务；删除失败则回滚 finalizer；
//   2.5 轮询等 Deployment 彻底消失（orphan finalizer 由 GC 异步清理，DELETE
//      接受≠对象已删）——RS 被 orphan 后 Argo 才会认领，否则另建 RS 重启 Pod；
//   1.6 给现存活跃 RS 补 rollouts-pod-template-hash=H 并稍等 informer 收录。
//      Argo 的 RS informer 只缓存带该标签的 RS（cmd/rollouts-controller 的
//      exists 选择器），Deployment 建的 RS 只有 pod-template-hash，进不了缓存
//      就永远不被认领、必然另建 RS 重启 Pod。H 由步骤 1.5 的探针取得；放在
//      破坏性删除之前，补标签失败时 Deployment 仍完好可安全中止；
//   3. 创建同名 Rollout（模板克隆自 live 对象）；searchRsByHash(H) 精确命中
//      补过标签的旧 RS → 复用现有 Pod；重试撞上 AlreadyExists 时退化为 apply；
//   4. 删除引用型 Rollout（其 Pod 退出，转换后的 Pod 接管）。
// 步骤 1.5：hash 只依赖 template，与对象名无关。先建一个 replicas=0 的探针
// Rollout 让 Argo 算出 H（不产生 Pod），读到 H 即删探针；放在破坏性删除之前，
// 探针失败时 Deployment 仍完好可安全中止。提供 listReplicaSets 才启用 1.5/2.6
// （零重启路径）；不提供则退化为仅 orphan+同名建（不保证零重启）。
// API 函数全部注入，便于组件测试用替身驱动真实编排。radar 零修改。
import yaml from 'yaml'

export interface ConvertDeps {
  update: (args: { kind: string; namespace: string; name: string; yaml: string }) => Promise<any>
  remove: (args: { kind: string; group?: string; namespace: string; name: string; uid?: string }) => Promise<any>
  apply: (args: { yaml: string; mode: 'apply' | 'create'; dryRun?: boolean; reviewedResourceVersions?: Record<number, string>; reviewedContext?: string }) => Promise<any[]>
  listDeployments: (namespace: string) => Promise<any[]>
  /** 提供后启用零重启路径：探针取 hash + 给旧 RS 补 rollouts-pod-template-hash。 */
  listReplicaSets?: (namespace: string) => Promise<any[]>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const isNotFound = (error: unknown) => /not found|404/i.test(String((error as any)?.message ?? error))
const alreadyExists = (error: unknown) => /already exists/i.test(String((error as any)?.message ?? error))
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const READY_TIMEOUT_MS = 120000
const READY_POLL_MS = 2000

export async function convertToInPlace(opts: {
  /** 打开对话框时的 live Deployment 快照（转换基准）。 */
  deployment: any
  /** 要一并删除的 workloadRef 引用型 Rollout（可选）。 */
  referencing?: any
  /** 审查通过的 Rollout 清单 YAML。 */
  manifest: string
  reviewedResourceVersions?: Record<number, string>
  reviewedContext?: string
}, deps: ConvertDeps): Promise<any[]> {
  const { deployment, referencing, manifest } = opts
  const namespace = deployment?.metadata?.namespace
  const name = deployment?.metadata?.name
  const desired = referencing?.spec?.replicas ?? deployment?.spec?.replicas ?? 1
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let live = deployment

  // 1) 引用型场景：被引用 Deployment 未全量就绪时先扩回并等待，
  //    否则删除引用型 Rollout 会中断流量。
  if (referencing && (Number(live?.spec?.replicas ?? 0) < desired || Number(live?.status?.readyReplicas ?? 0) < desired)) {
    const scaled: any = structuredClone(live)
    scaled.apiVersion = scaled.apiVersion || 'apps/v1'
    scaled.kind = scaled.kind || 'Deployment'
    scaled.spec = scaled.spec ?? {}
    scaled.spec.replicas = desired
    delete scaled.status
    live = (await deps.update({ kind: 'deployments', namespace, name, yaml: yaml.stringify(scaled) })) ?? scaled
    const deadline = now() + READY_TIMEOUT_MS
    for (;;) {
      const found = (await deps.listDeployments(namespace)).find((d: any) => d?.metadata?.name === name)
      if (Number(found?.status?.readyReplicas ?? 0) >= desired) { live = found; break }
      if (now() >= deadline) throw new Error('The Deployment did not become fully ready in time; nothing was converted. Try again.')
      await sleep(READY_POLL_MS)
    }
  }

  // 1.5) 探针取 Argo 的 pod-template hash H（只依赖 template）。replicas=0 不产生
  //      Pod；放在破坏性删除之前，失败可安全中止。读到 H 后立即删探针。
  let rsHash: string | undefined
  const probeName = `${name}-hashprobe`
  if (deps.listReplicaSets) {
    const parsed: any = yaml.parse(manifest)
    const probe = {
      apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
      metadata: { name: probeName, namespace },
      spec: { replicas: 0, selector: parsed?.spec?.selector, strategy: { canary: {} }, template: parsed?.spec?.template },
    }
    try {
      await deps.apply({ yaml: yaml.stringify(probe), mode: 'create' })
    } catch (error) {
      if (!alreadyExists(error)) throw error
    }
    const deadline = now() + READY_TIMEOUT_MS
    for (;;) {
      const rs = (await deps.listReplicaSets(namespace)).find((r: any) =>
        String(r?.metadata?.name ?? '').startsWith(`${probeName}-`) && r?.metadata?.labels?.['rollouts-pod-template-hash'])
      if (rs) { rsHash = rs.metadata.labels['rollouts-pod-template-hash']; break }
      if (now() >= deadline) {
        await deps.remove({ kind: 'rollouts', group: 'argoproj.io', namespace, name: probeName }).catch(() => {})
        throw new Error('Could not determine the Rollout pod-template hash; nothing was converted. Try again.')
      }
      await sleep(READY_POLL_MS)
    }
    await deps.remove({ kind: 'rollouts', group: 'argoproj.io', namespace, name: probeName }).catch(() => {})
  }

  // 1.6) 给现存活跃 RS 补 rollouts-pod-template-hash=H，让它进入 Argo 过滤后的
  //      RS informer；稍等 informer 收录。放在破坏性删除之前：补标签失败时
  //      Deployment 仍完好可安全中止，不会留下「已删未建」空窗。列表 item 可能
  //      不带 apiVersion/kind，PUT 前补齐 GVK。已带 H 的跳过（重试幂等）。
  if (deps.listReplicaSets && rsHash) {
    const active = (await deps.listReplicaSets(namespace)).filter((r: any) =>
      Number(r?.spec?.replicas ?? 0) > 0
      && String(r?.metadata?.name ?? '').startsWith(`${name}-`)
      && !String(r?.metadata?.name ?? '').startsWith(`${probeName}-`))
    let changed = false
    for (const rs of active) {
      if (rs?.metadata?.labels?.['rollouts-pod-template-hash'] === rsHash) continue
      const patched: any = structuredClone(rs)
      delete patched.status
      patched.apiVersion = patched.apiVersion || 'apps/v1'
      patched.kind = patched.kind || 'ReplicaSet'
      patched.metadata = { ...patched.metadata, labels: { ...patched.metadata?.labels, 'rollouts-pod-template-hash': rsHash } }
      await deps.update({ kind: 'replicasets', namespace, name: patched.metadata.name, yaml: yaml.stringify(patched) })
      changed = true
    }
    if (changed) await sleep(READY_POLL_MS)
  }

  // 2) orphan finalizer + 删除 Deployment：RS/Pod 保留继续服务。
  let orphanAdded = false
  try {
    const withFinalizer: any = structuredClone(live)
    withFinalizer.apiVersion = withFinalizer.apiVersion || 'apps/v1'
    withFinalizer.kind = withFinalizer.kind || 'Deployment'
    delete withFinalizer.status
    const finalizers: string[] = withFinalizer.metadata?.finalizers ?? []
    if (!finalizers.includes('orphan')) {
      withFinalizer.metadata = { ...withFinalizer.metadata, finalizers: [...finalizers, 'orphan'] }
      live = (await deps.update({ kind: 'deployments', namespace, name, yaml: yaml.stringify(withFinalizer) })) ?? withFinalizer
      orphanAdded = true
    }
    await deps.remove({ kind: 'deployments', group: 'apps', namespace, name, uid: live?.metadata?.uid })
  } catch (error) {
    if (!isNotFound(error)) {
      if (orphanAdded) {
        // 删除失败回滚 finalizer，避免影响后续正常删除的传播行为。
        const rollback: any = structuredClone(live)
        rollback.apiVersion = rollback.apiVersion || 'apps/v1'
        rollback.kind = rollback.kind || 'Deployment'
        delete rollback.status
        rollback.metadata = { ...rollback.metadata, finalizers: (rollback.metadata?.finalizers ?? []).filter((f: string) => f !== 'orphan') }
        await deps.update({ kind: 'deployments', namespace, name, yaml: yaml.stringify(rollback) }).catch(() => {})
      }
      throw error
    }
    // 404：Deployment 已不在（重试场景），直接继续创建 Rollout。
  }

  // 2.5) 等 Deployment 彻底消失再建 Rollout。DELETE 被接受时对象仍在
  //      terminating（orphan finalizer 由 GC 异步清理），RS 仍带指向 Deployment
  //      的 ownerReference；Argo 的 ClaimReplicaSets 不认领仍被其它控制器拥有的
  //      RS，会另建 RS 导致 Pod 重建。finalizer 清完、对象删除 ⟹ RS 已被 orphan，
  //      此时建 Rollout 才能经模板深相等认领现有 RS（Pod 零重启）。
  {
    const deadline = now() + READY_TIMEOUT_MS
    for (;;) {
      const stillThere = (await deps.listDeployments(namespace)).some((d: any) => d?.metadata?.name === name)
      if (!stillThere) break
      if (now() >= deadline) throw new Error('The Deployment was deleted but is still terminating; the Rollout was not created. Wait for it to disappear, then retry.')
      await sleep(READY_POLL_MS)
    }
  }

  // 3) 创建同名 Rollout；重试时已存在则退化为 apply。
  let results: any[]
  try {
    results = await deps.apply({ yaml: manifest, mode: 'create', reviewedResourceVersions: opts.reviewedResourceVersions, reviewedContext: opts.reviewedContext })
  } catch (error) {
    if (!alreadyExists(error)) throw error
    results = await deps.apply({ yaml: manifest, mode: 'apply' })
  }

  // 4) 删除引用型 Rollout：其 Pod 退出，转换后的 Pod 接管流量。
  if (referencing?.metadata?.name) {
    try {
      await deps.remove({ kind: 'rollouts', group: 'argoproj.io', namespace, name: referencing.metadata.name, uid: referencing.metadata.uid })
    } catch (error) {
      if (!isNotFound(error)) {
        throw new Error(`Converted to an in-place Rollout, but removing the referencing Rollout "${referencing.metadata.name}" failed: ${messageOf(error)}. Delete it manually or retry.`)
      }
    }
  }
  return results
}