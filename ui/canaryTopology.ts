// 拓扑图灰度标识：服务端拓扑节点的 Data 不携带 Ingress annotations，
// 由宿主侧读取 Ingress 列表，把灰度注解（ALB / nginx 两套前缀）join 到
// 拓扑节点与边上——灰度 Ingress 节点显示 Canary 徽标 + 字幕后缀（灰度方式），
// 其 routes-to 出边带上策略标签（Resources / Network Flow 两种视图共用）。
// 注入接缝在 App.tsx 的 topologyWithAudit（见 patches.ts），渲染在
// packages/k8s-ui 的 K8sResourceNode（徽标/字幕）与 TopologyGraph（边标签）。
import { useResources } from '@radar-web/api/client'
import type { Topology } from '@radar-web/types'

// ALB Ingress 与 nginx Ingress 的 canary 注解语义同构，两套前缀都识别。
const CANARY_PREFIXES = ['alb.ingress.kubernetes.io/', 'nginx.ingress.kubernetes.io/']

export interface CanaryIngress {
  metadata?: { name?: string; namespace?: string; annotations?: Record<string, string> }
}

export interface CanaryInfo {
  /** 字幕后缀摘要，如 Weight 50% / Header location:hz / Cookie gray */
  summary: string
  /** 徽标悬浮明细行（同时作为边标签的 hover title） */
  details: string[]
  /** routes-to 边标签，如 Canary 50% / Canary Header / Canary Cookie */
  edgeLabel: string
}

// 解析一条 Ingress 的灰度注解；非灰度（canary 非 "true"）返回 null。
// 摘要按生效优先级 Header > Cookie > Weight 取主策略，明细列出全部注解。
export function parseCanary(annotations: Record<string, string> | undefined): CanaryInfo | null {
  if (!annotations) return null
  const prefix = CANARY_PREFIXES.find(p => annotations[`${p}canary`] === 'true')
  if (!prefix) return null
  const header = annotations[`${prefix}canary-by-header`] || ''
  const headerValue = annotations[`${prefix}canary-by-header-value`] || ''
  const cookie = annotations[`${prefix}canary-by-cookie`] || ''
  const order = annotations[`${prefix}order`] || ''
  const weightRaw = (annotations[`${prefix}canary-weight`] || '').trim()
  const weight = /^\d+$/.test(weightRaw) ? Number(weightRaw) : undefined

  const details: string[] = []
  if (header) details.push(headerValue ? `Header: ${header} = ${headerValue}` : `Header: ${header}`)
  if (cookie) details.push(`Cookie: ${cookie}`)
  if (weight !== undefined) {
    details.push(`Weight: ${weight}%`)
    // weight 为 0 时灰度转发被移除（ALB / nginx 同义），提示避免误读为放量。
    if (weight === 0) details.push('Weight 0% sends no traffic to the canary')
  }
  if (order) details.push(`Order: ${order}`)

  if (header) {
    return {
      summary: headerValue ? `Header ${header}:${headerValue}` : `Header ${header}`,
      details,
      edgeLabel: 'Canary Header',
    }
  }
  if (cookie) {
    return { summary: `Cookie ${cookie}`, details, edgeLabel: 'Canary Cookie' }
  }
  if (weight !== undefined) {
    return { summary: `Weight ${weight}%`, details, edgeLabel: `Canary ${weight}%` }
  }
  // canary=true 却没配任何策略：标识仍在，明细提示配置缺失。
  details.push('No canary policy set')
  return { summary: 'Canary', details, edgeLabel: 'Canary' }
}

// 把灰度信息 join 到拓扑上：节点 data 注入 canarySummary/canaryDetails，
// 灰度 Ingress 的 routes-to 出边补 label/labelTitle（已有 label 的边不覆盖）。
// 无灰度 Ingress 时原样返回，避免无谓的节点/边重建。
export function withCanaryTopology(topology: Topology, ingresses: CanaryIngress[] | undefined): Topology {
  if (!ingresses?.length) return topology
  const byId = new Map<string, CanaryInfo>()
  for (const ing of ingresses) {
    const name = ing.metadata?.name
    const ns = ing.metadata?.namespace
    if (!name || !ns) continue
    const info = parseCanary(ing.metadata?.annotations)
    if (info) byId.set(`ingress/${ns}/${name}`, info)
  }
  if (byId.size === 0) return topology
  return {
    ...topology,
    nodes: topology.nodes.map(node => {
      const info = node.kind === 'Ingress' ? byId.get(node.id) : undefined
      if (!info) return node
      return { ...node, data: { ...node.data, canarySummary: info.summary, canaryDetails: info.details } }
    }),
    edges: topology.edges.map(edge => {
      const info = edge.type === 'routes-to' ? byId.get(edge.source) : undefined
      if (!info || edge.label) return edge
      return { ...edge, label: info.edgeLabel, labelTitle: info.details.join('\n') }
    }),
  }
}

// 拓扑屏打开时按当前命名空间选择拉取 Ingress 全量列表（annotations 不在
// summary 投影的保证范围内，走全量）；其余视图不发起请求。
export function useCanaryIngresses(namespaces: string[], enabled: boolean) {
  return useResources<CanaryIngress>('Ingress', namespaces, 'networking.k8s.io', { enabled })
}