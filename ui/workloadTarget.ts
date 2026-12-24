// 网关工作负载动作的统一目标解析：动作真正操作的是"持有 Pod 模板的底层负载"。
// Deployment / StatefulSet 直接作为目标；workloadRef 形态的 Rollout 解析到它
// 引用的 Deployment（Rollout 本体不改写，编辑/灰度/Service/Ingress 都落在
// Deployment 上，Rolling Update 则编辑该 Rollout 自身的 canary steps）；
// 内联模板的 Rollout（原地转换产物）直接作为目标，编辑/灰度/Service/Ingress
// 作用于 Rollout 自身（模板/标签与 Deployment 同构，合并层保留 canary 配置）。
import { useResources } from '@radar-web/api/client'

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