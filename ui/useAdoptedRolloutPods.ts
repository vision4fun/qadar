import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { parse } from 'yaml'
import { getPodStatus } from '@skyhook-io/k8s-ui/components/resources/resource-utils'
import type { WorkloadPodInfo, WorkloadRevision } from '@skyhook-io/k8s-ui'
import type { ResourceListResponse } from '@skyhook-io/k8s-ui/types/resource-coverage'
import { fetchJSON } from '@radar-web/api/client'
import { getApiBase } from '@radar-web/api/config'
import { useCurrentConnectionId } from '@radar-web/api/connectionBinding'

const rolloutHash = 'rollouts-pod-template-hash'
const deploymentHash = 'pod-template-hash'
const revisionAnnotation = 'rollout.argoproj.io/revision'
const listLimit = 5_000
const refreshInterval = 30_000

type Identity = { namespace: string; name: string; uid: string }
type OwnerRef = { apiVersion: string; kind: string; name: string; uid: string; controller?: boolean }
type ResourceRow = {
  metadata?: Partial<Identity> & {
    labels?: Record<string, string>
    annotations?: Record<string, string>
    ownerReferences?: OwnerRef[]
  }
}
type ReplicaSetRow = ResourceRow & { spec?: { replicas?: number }; status?: { replicas?: number } }
type PodRow = ResourceRow & {
  spec?: { containers?: { name: string }[] }
  status?: {
    phase?: string
    conditions?: { type: string; status: string }[]
    containerStatuses?: { restartCount?: number }[]
    initContainerStatuses?: { restartCount?: number }[]
  }
}
type RevisionKey = Pick<WorkloadRevision, 'number' | 'podHash'>

function legacyRevisions(revisions: WorkloadRevision[]): RevisionKey[] {
  return revisions.flatMap(({ number, podHash, template }, index) => {
    // 原生 UI 按 hash 分组。一个 hash 或版本号对应多行时，不猜挂在哪一行。
    if (!podHash || !template || revisions.some((other, i) =>
      i !== index && (other.number === number || other.podHash === podHash))) return []
    try {
      // 修订的 template 是 ReplicaSet 的 Pod 模板，不是 ReplicaSet 自身的标签。
      const labels = parse(template)?.metadata?.labels
      return labels?.[deploymentHash] && !Object.hasOwn(labels, rolloutHash) ? [{ number, podHash }] : []
    } catch {
      return []
    }
  })
}

function controllerOf(row: ResourceRow, kind: string, group: string): OwnerRef | undefined {
  const owner = row.metadata?.ownerReferences?.find(ref => ref.controller === true)
  if (!owner || owner.kind !== kind || !owner.uid || !owner.name) return
  const [ownerGroup, version, extra] = (owner.apiVersion ?? '').split('/')
  if (ownerGroup === group && version && extra === undefined) return owner
}

async function listInNamespace<T>(kind: 'replicasets' | 'pods', namespace: string, apiBase: string, signal: AbortSignal) {
  const params = new URLSearchParams({ namespaces: namespace, include: 'summary', maxItems: String(listLimit) })
  if (kind === 'replicasets') params.set('group', 'apps')
  const result = await fetchJSON<ResourceListResponse<T>>(`/resources/${kind}?${params}`, signal, apiBase)
  const coverage = result?.coverage
  if (coverage?.status !== 'complete' || coverage.read?.type !== 'namespaces' ||
      !coverage.read.namespaces?.names?.includes(namespace) ||
      !Array.isArray(result.items) || result.items.length > listLimit) return undefined
  return result.items
}

async function readAdoptedPods(rollout: Identity, revisions: RevisionKey[], apiBase: string, signal: AbortSignal): Promise<WorkloadPodInfo[]> {
  const replicaSets = await listInNamespace<ReplicaSetRow>('replicasets', rollout.namespace, apiBase, signal)
  if (!replicaSets) return []

  // 先确认 RS 的控制器是当前 Rollout，再按版本注解和 Argo hash 对应现有的版本行。
  const byRevision = new Map<number, { name: string; uid: string; hash: string; scaledDown: boolean } | null>()
  for (const rs of replicaSets) {
    const meta = rs.metadata
    if (!meta?.name || !meta.uid || meta.namespace !== rollout.namespace) continue
    const owner = controllerOf(rs, 'Rollout', 'argoproj.io')
    if (!owner || owner.uid !== rollout.uid || owner.name !== rollout.name) continue
    const hash = meta.labels?.[rolloutHash]
    const revision = revisions.find(rev => rev.podHash === hash && String(rev.number) === meta.annotations?.[revisionAnnotation])
    if (!hash || !revision) continue
    const scaledDown = rs.spec?.replicas === 0 && rs.status?.replicas === 0
    byRevision.set(revision.number, byRevision.has(revision.number) ? null : { name: meta.name, uid: meta.uid, hash, scaledDown })
  }
  const owned = new Map([...byRevision.values()].flatMap(rs => rs && !rs.scaledDown ? [[rs.uid, rs] as const] : []))
  if (!owned.size) return []

  const pods = await listInNamespace<PodRow>('pods', rollout.namespace, apiBase, signal)
  if (!pods) return []
  const result: WorkloadPodInfo[] = []
  for (const pod of pods) {
    const meta = pod.metadata
    if (!meta?.name || !meta.uid || meta.namespace !== rollout.namespace || Object.hasOwn(meta.labels ?? {}, rolloutHash)) continue
    const owner = controllerOf(pod, 'ReplicaSet', 'apps')
    if (!owner) continue
    const rs = owned.get(owner.uid)
    if (!rs || rs.name !== owner.name) continue

    const status = pod.status
    const health = getPodStatus(pod).level
    result.push({
      name: meta.name,
      ready: status?.conditions?.some(condition => condition.type === 'Ready' && condition.status === 'True') ?? false,
      containers: pod.spec?.containers?.map(container => container.name) ?? [],
      phase: status?.phase,
      healthLevel: health === 'alert' ? 'degraded' : health,
      restartCount: [...(status?.initContainerStatuses ?? []), ...(status?.containerStatuses ?? [])]
        .reduce((total, container) => total + (container.restartCount ?? 0), 0),
      revisionIdentity: rs.hash,
    })
  }
  return result.sort((a, b) => a.name.localeCompare(b.name))
}

export function useAdoptedRolloutPods(
  rollout: Identity,
  revisions: WorkloadRevision[] | undefined,
  nativePods: WorkloadPodInfo[] | undefined,
  enabled: boolean,
  username: string | undefined,
) {
  const apiBase = getApiBase()
  const connection = useCurrentConnectionId(apiBase)
  const candidates = useMemo(() => revisions && enabled ? legacyRevisions(revisions) : [], [enabled, revisions])
  const active = Boolean(rollout.namespace && rollout.name && rollout.uid && candidates.length)
  const extra = useQuery({
    queryKey: ['gateway-adopted-rollout-pods', apiBase, connection, username, rollout.namespace, rollout.name, rollout.uid, candidates],
    queryFn: ({ signal }) => readAdoptedPods(rollout, candidates, apiBase, signal),
    enabled: active,
    staleTime: refreshInterval,
    refetchInterval: query => query.state.error ? false : refreshInterval,
    retry: false,
  })
  if (!active || !extra.isSuccess || !extra.data.length) return nativePods

  // REST 原生 Pod 列表没有 UID；同一命名空间同名只保留原生结果。
  const seen = new Set(nativePods?.map(pod => pod.name))
  return [...(nativePods ?? []), ...extra.data.filter(pod => {
    if (seen.has(pod.name)) return false
    seen.add(pod.name)
    return true
  })]
}
