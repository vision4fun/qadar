// 节点标签管理入口的共用门控：网关形态 + 超管 + 路由 basename 里的集群名。
// 三要素任一不满足返回 null（调用方渲染为空），独立 Radar 与普通用户零变化。
// multiClusterGateway 由网关 /api/capabilities 运行时注入，上游 Capabilities
// 类型未声明（与 GatewayApplyRequests 同源），此处收窄到所用字段。
import { useCapabilitiesContext } from '@radar-web/contexts/CapabilitiesContext'
import { getBasename } from '@radar-web/api/config'
import { useGatewayAdminMe } from './GatewayClustersSettings'

export function useNodeLabelAdmin(): { cluster: string } | null {
  const capabilities = useCapabilitiesContext() as { multiClusterGateway?: boolean }
  const gateway = Boolean(capabilities?.multiClusterGateway)
  const me = useGatewayAdminMe(gateway)
  if (!gateway || me?.admin !== true) return null
  const cluster = getBasename().match(/^\/c\/([^/]+)/)?.[1]
  return cluster ? { cluster } : null
}