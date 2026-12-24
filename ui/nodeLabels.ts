// 节点标签管理的共享契约（gateway/nodes/gateway_node_labels.go）：
//   GET /api/clusters/<c>/node-labels → {nodes: NodeLabelRow[]}（含全量 labels）
//   PUT 同路径 {node, labels: {key: value | null}} —— merge patch：字符串设置、null 删除。
// namespace 归属标签（键就叫 namespace）只是其中一个 label，服务端对它的值
// 额外做 DNS-1123 校验；其余键值走标准 Kubernetes label 校验。
import { NODE_NAMESPACE_LABEL } from './nodeLabelColumn'

export { NODE_NAMESPACE_LABEL }

export interface NodeLabelRow {
  name: string
  namespace: string
  labels?: Record<string, string>
  ready: boolean
  cordoned: boolean
  instanceType?: string
}

/** merge patch 载荷：字符串设置键值，null 删除键。 */
export type LabelPatch = Record<string, string | null>

/** 单节点编辑器的草稿行：整行删除即代表移除该 label。 */
export interface LabelDraftRow {
  key: string
  value: string
}

/** 批量编辑器的草稿行：remove=true 时删除键（value 忽略），否则设置。 */
export interface BulkLabelRow {
  key: string
  value: string
  remove: boolean
}

// 与 GatewayClustersSettings 同一 fetch 契约：网关管理 API 在源点根路径，
// 不在任何集群的 base path 之下。
export async function fetchNodeLabelRows(cluster: string): Promise<NodeLabelRow[]> {
  const res = await fetch(`/api/clusters/${encodeURIComponent(cluster)}/node-labels`, { credentials: 'same-origin' })
  if (!res.ok) throw new Error((await res.text()).trim() || `node labels: ${res.status}`)
  const data = (await res.json()) as { nodes?: NodeLabelRow[] }
  if (!Array.isArray(data.nodes)) throw new Error('node labels: unexpected response shape')
  return data.nodes
}

// 仅作 datalist 建议——命名空间列表拉取失败不阻塞打标。
export async function fetchClusterNamespaces(cluster: string): Promise<string[]> {
  const res = await fetch(`/api/clusters/${encodeURIComponent(cluster)}/namespaces`, { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`namespaces: ${res.status}`)
  const data = (await res.json()) as { namespaces?: string[] }
  return Array.isArray(data.namespaces) ? data.namespaces : []
}

export async function putNodeLabels(cluster: string, node: string, labels: LabelPatch): Promise<void> {
  const res = await fetch(`/api/clusters/${encodeURIComponent(cluster)}/node-labels`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ node, labels }),
  })
  if (!res.ok) throw new Error((await res.text()).trim() || `save failed: ${res.status}`)
}

/**
 * 单节点编辑器：草稿行 vs 当前 labels → 最小 merge patch。
 * 新增/改值的键 set，草稿里消失的键 null；空键行忽略（校验层另行拦截）。
 */
export function diffLabelPatch(initial: Record<string, string>, rows: LabelDraftRow[]): LabelPatch {
  const patch: LabelPatch = {}
  const seen = new Set<string>()
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    seen.add(key)
    const value = row.value.trim()
    if (!(key in initial) || initial[key] !== value) patch[key] = value
  }
  for (const key of Object.keys(initial)) {
    if (!seen.has(key)) patch[key] = null
  }
  return patch
}

/** 批量编辑器：所有选中节点套用同一份 patch（remove → null，否则 set）。 */
export function bulkLabelPatch(rows: BulkLabelRow[]): LabelPatch {
  const patch: LabelPatch = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    patch[key] = row.remove ? null : row.value.trim()
  }
  return patch
}

/** 客户端轻校验（服务端做全量校验）：空键 / 重复键。返回 '' 表示通过。 */
export function draftRowsIssue(rows: { key: string }[]): string {
  const seen = new Set<string>()
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) return 'Every label needs a key.'
    if (seen.has(key)) return `Duplicate label key: ${key}`
    seen.add(key)
  }
  return ''
}