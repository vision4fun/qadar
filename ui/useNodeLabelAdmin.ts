// 节点标签管理入口的共用门控：网关形态 + 超管 + 路由 basename 里的集群名。
// 三要素任一不满足返回 null（调用方渲染为空），独立 Radar 与普通用户零变化。
// multiClusterGateway 由网关 /api/capabilities 运行时注入，上游 Capabilities
// 类型未声明（与 GatewayApplyRequests 同源），此处收窄到所用字段。
import { queryOptions, useQueries, useQuery } from '@tanstack/react-query'
import { apiFetch, useCapabilities } from '@radar-web/api/client'
import { connectionHeaders, useCurrentConnectionId } from '@radar-web/api/connectionBinding'
import { apiUrl, getApiBase, getBasename } from '@radar-web/api/config'
import { useGatewayAdminMeQuery } from './GatewayClustersSettings'

export function useNodeLabelAdmin(): { cluster: string } | null {
  const cluster = getBasename().match(/^\/c\/([^/]+)$/)?.[1]
  const { data, isError } = useCapabilities()
  const capabilities = data as { multiClusterGateway?: boolean } | undefined
  const gateway = !isError && capabilities?.multiClusterGateway === true
  const { data: me, isError: adminCheckFailed } = useGatewayAdminMeQuery(Boolean(cluster && gateway))
  return cluster && gateway && !adminCheckFailed && me?.admin === true ? { cluster } : null
}

export function useGatewayClusterNodeWritesRestricted() {
  const admin = useNodeLabelAdmin()
  return /^\/c\/[^/]+$/.test(getBasename()) && !admin
}

interface ProjectNodeActions {
  superAdmin?: boolean
  cordon?: boolean
  uncordon?: boolean
  drain?: boolean
  labels?: boolean
  taints?: boolean
}

export interface ProjectNodeTarget {
  name: string
  uid: string
}

function useProjectNodeContext() {
  const apiBase = getApiBase()
  const connection = useCurrentConnectionId(apiBase)
  const { data: capabilities, isError } = useCapabilities()
  const gateway = /^\/c\/[^/]+$/.test(getBasename())
  const enabled = (capabilities as { multiClusterGateway?: boolean } | undefined)?.multiClusterGateway === true
  return { apiBase, connection, gateway, ready: gateway && enabled && !isError && Boolean(connection) }
}

function projectNodeQuery({ name, uid }: ProjectNodeTarget, { apiBase, connection, ready }: ReturnType<typeof useProjectNodeContext>) {
  return queryOptions({
    queryKey: ['gateway-project-node-actions', apiBase, connection, name, uid],
    enabled: ready && !!name && !!uid,
    retry: false,
    staleTime: 15_000,
    refetchInterval: 30_000,
    queryFn: async ({ signal }): Promise<ProjectNodeActions | null> => {
      const response = await apiFetch(apiUrl(`/nodes/${encodeURIComponent(name)}/project-capabilities`, apiBase), {
        signal, headers: { 'X-Radar-Node-UID': uid, ...connectionHeaders(connection) },
      })
      if (!response.ok) return null
      return response.json()
    },
  })
}

export function useGatewayProjectNodeActions(name: string, uid: string) {
  const context = useProjectNodeContext()
  const query = useQuery(projectNodeQuery({ name, uid }, context))
  const actions = context.ready && !query.isError ? query.data : undefined
  return { projectRestricted: context.gateway && actions?.superAdmin !== true, actions, connection: context.connection }
}

export function useProjectNodeMetadataActions(targets: ProjectNodeTarget[]) {
  const context = useProjectNodeContext()
  const queries = useQueries({ queries: targets.map(target => projectNodeQuery(target, context)) })
  const allows = (action: 'labels' | 'taints') => context.ready && queries.length > 0 && queries.every(query =>
    query.isSuccess && query.data?.[action] === true)
  return { ...context, labels: allows('labels'), taints: allows('taints') }
}

export function isCoreNode(kind?: string, group?: string) {
  return !group && (kind?.toLowerCase() === 'nodes' || kind?.toLowerCase() === 'node')
}