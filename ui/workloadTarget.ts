// 网关工作负载动作的统一目标解析：动作真正操作的是"持有 Pod 模板的底层负载"。
// Deployment / StatefulSet 直接作为目标；workloadRef 形态的 Rollout 解析到它
// 引用的 Deployment（Rollout 本体不改写，编辑/灰度/Service/Ingress 都落在
// Deployment 上，Rolling Update 则编辑该 Rollout 自身的 canary steps）；
// 内联模板的 Rollout（原地转换产物）直接作为目标，编辑/灰度/Service/Ingress
// 作用于 Rollout 自身（模板/标签与 Deployment 同构，合并层保留 canary 配置）。
import { manualScaleBlockedReason, replicaScalers } from '@skyhook-io/k8s-ui/utils/replica-scalers'
import type { ResourceRef } from '@radar-web/types'
import { useAPIResources } from '@radar-web/api/apiResources'
import { useResources } from '@radar-web/api/client'
import { refMatches } from './autoscalingForm'

const ACK_AUTOSCALING_GROUP = 'autoscaling.alibabacloud.com'
export const CHECKING_REPLICA_SCALERS = 'Checking autoscaling controllers…'

/** workloadRef 形态 Rollout 引用的 Deployment；其它对象返回 undefined。 */
export function rolloutWorkloadRef(data: any): { name: string } | undefined {
  if (data?.kind !== 'Rollout' || data?.apiVersion !== 'argoproj.io/v1alpha1') return undefined
  const ref = data?.spec?.workloadRef
  if (ref?.kind !== 'Deployment' || typeof ref?.name !== 'string' || !ref.name) return undefined
  if (ref.apiVersion && ref.apiVersion !== 'apps/v1') return undefined
  return { name: ref.name }
}

export interface WorkloadTarget {
  /** 要操作的底层负载；解析中或解析不到为 undefined（调用方隐藏入口）。 */
  target: any
  /** 当前对象是 workloadRef Rollout 且 target 为其引用的 Deployment 时为 true。 */
  viaRollout: boolean
}

/**
 * 解析动作目标。非 Rollout 原样返回；内联 Rollout 原样返回（自身即目标）；
 * workloadRef Rollout 从命名空间的 Deployment 列表取被引用对象（列表查询仅在
 * 存在 workloadRef 时启用）。
 */
export function useWorkloadTarget(data: any, namespace: string): WorkloadTarget {
  const ref = rolloutWorkloadRef(data)
  const deployments = useResources<any>('deployments', namespace, 'apps', { enabled: Boolean(ref) })
  if (data?.kind !== 'Rollout' || data?.apiVersion !== 'argoproj.io/v1alpha1') return { target: data, viaRollout: false }
  if (!ref) return { target: data, viaRollout: false }
  const target = (deployments.data ?? []).find((d: any) => d?.metadata?.name === ref.name && d?.apiVersion === 'apps/v1' && d?.kind === 'Deployment')
  return { target, viaRollout: true }
}

/** 复用上游 HPA/KEDA 关系，并从当前命名空间补齐指向同一工作负载的 ACK 伸缩器。 */
export function useReplicaScaling(target: any, namespace: string, relationships?: ResourceRef[], enabled = true) {
  const active = enabled && Boolean(namespace && target?.kind && target?.metadata?.name)
  const discovery = useAPIResources()
  const served = (group: string, name: string) => active && Boolean(discovery.data?.some((r) => r.group === group && r.name === name))
  const cronServed = served(ACK_AUTOSCALING_GROUP, 'cronhorizontalpodautoscalers')
  const ahpaServed = served(ACK_AUTOSCALING_GROUP, 'advancedhorizontalpodautoscalers')
  const hpas = useResources<any>('horizontalpodautoscalers', namespace, 'autoscaling', { enabled: active })
  const crons = useResources<any>('cronhorizontalpodautoscalers', namespace, ACK_AUTOSCALING_GROUP, { enabled: cronServed })
  const ahpas = useResources<any>('advancedhorizontalpodautoscalers', namespace, ACK_AUTOSCALING_GROUP, { enabled: ahpaServed })
  const refs = new Map<string, ResourceRef>()
  const add = (ref: ResourceRef) => refs.set(`${ref.kind.toLowerCase()}/${ref.namespace || namespace}/${ref.name}`, ref)
  for (const ref of replicaScalers(relationships) ?? []) add(ref)
  const addMatches = (items: any[] | undefined, kind: string, group: string) => {
    for (const item of items ?? []) {
      const name = item?.metadata?.name
      const itemNamespace = item?.metadata?.namespace ?? namespace
      if (name && itemNamespace === namespace && !item.metadata.deletionTimestamp && refMatches(item.spec?.scaleTargetRef, target)) {
        add({ kind, group, name, namespace: itemNamespace })
      }
    }
  }
  if (active) {
    addMatches(hpas.data, 'HorizontalPodAutoscaler', 'autoscaling')
    // CronHPA 指向 HPA 时，实际写工作负载副本数的是上面的 HPA。
    if (cronServed) addMatches(crons.data, 'CronHorizontalPodAutoscaler', ACK_AUTOSCALING_GROUP)
    if (ahpaServed) addMatches(ahpas.data, 'AdvancedHorizontalPodAutoscaler', ACK_AUTOSCALING_GROUP)
  }
  const checking = active && Boolean(discovery.isPending || hpas.isPending || (cronServed && crons.isPending) || (ahpaServed && ahpas.isPending))
  const scalers = refs.size ? [...refs.values()] : undefined
  return { scalers, checking, reason: scalers ? manualScaleBlockedReason(scalers) : checking ? CHECKING_REPLICA_SCALERS : undefined }
}