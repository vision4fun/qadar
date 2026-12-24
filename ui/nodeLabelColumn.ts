// Nodes 表格默认列：把节点归属标签 namespace 的值作为同名展示
// （可排序、可按列头筛选）。由 ui/patches.ts 注入上游
// ResourcesView 的列设置加载接缝——借用现成的自定义 label 列轨道
// （渲染/排序/筛选全走 extraColumnsByKey），用户可在列选择器里移除。
// 纯函数独立成文件便于单测；radar 仓库零修改。

export const NODE_NAMESPACE_LABEL = 'namespace'
export const NODE_NAMESPACE_COLUMN_KEY = `label:${NODE_NAMESPACE_LABEL}`
// 硬切换前的带前缀旧键：仅用于清理用户本地存量的旧列定义。
const LEGACY_NODE_NAMESPACE_LABEL = 'radar.qadar.io/namespace'

// 与上游 utils/custom-columns 的 CustomColumnDef 结构一致（结构化兼容，
// 避免从 k8s-ui 内部路径引类型）。
export interface LabelColumnDef {
  source: 'label' | 'annotation'
  path: string
}

export const NODE_NAMESPACE_COLUMN_DEF: LabelColumnDef = {
  source: 'label',
  path: NODE_NAMESPACE_LABEL,
}

/**
 * 在列设置加载时把 namespace 归属列种子进自定义列集合：
 * - 仅核心 Node（nodes 且无 group）生效，其余 kind 原样返回；
 * - 用户已手动添加过同 key 列时不重复；
 * - offeredKeys 是上游存的「曾展示过的列 key」记录（saved.known）：
 *   里面出现过该 key 说明用户见过并主动移除了它，尊重其选择不再种子。
 */
export function seedNodeNamespaceColumn(
  savedCustom: LabelColumnDef[],
  kindName: string,
  group: string | undefined,
  offeredKeys: unknown,
): LabelColumnDef[] {
  if (kindName.toLowerCase() !== 'nodes' || group) return savedCustom
  // 硬切换：旧前缀键的存量列顺手清掉，避免留一列永远为空的旧列。
  const cleaned = savedCustom.filter(c => !(c.source === 'label' && c.path === LEGACY_NODE_NAMESPACE_LABEL))
  if (cleaned.some(c => c.source === 'label' && c.path === NODE_NAMESPACE_LABEL)) return cleaned
  const offered = Array.isArray(offeredKeys) ? offeredKeys : []
  if (offered.includes(NODE_NAMESPACE_COLUMN_KEY)) return cleaned
  return [...cleaned, NODE_NAMESPACE_COLUMN_DEF]
}