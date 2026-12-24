// 拓扑「按域名」分组：同一 hostname（首条 rule 的 host）的 Ingress 归入一个
// 固定形态的组合容器：紧凑竖排的真实节点卡片（topology 级别），每张卡片
// 保留独立点击/详情抽屉；不可折叠、无级别切换按钮（组头三按钮与全局
// 级别按钮组在 host 模式隐藏，layout.ts 谓词豁免 host 组）。
// 其余资源类型不参与分组，保持原样。注入接缝见 patches.ts：
//   - layout.ts：getGroupKey / 分组键内联分支 / cardGrid 字幕 / host 紧凑间距 / 永不折叠
//   - TopologyGraph.tsx：进入 host 模式时播种默认级别、边隐藏门豁免、全局级别按钮隐藏
//   - internet-groups.ts：host 模式保留单个 Internet 节点（不按组拆分）
//   - TopologyControls.tsx / GroupNode.tsx / types/core.ts：菜单、外观（无级别按钮）、类型
import type { TopologyNode } from '@radar-web/types'
import type { GroupDisplayLevel } from '@skyhook-io/k8s-ui/components/topology/layout'

// 仅 Ingress 按域名归组；hostname 为空（无 rule 的 Ingress）不分组。
// 服务端 data.hostname 只取首条 rule 的 host，与节点卡片字幕显示一致。
export function hostGroupKey(node: TopologyNode): string | null {
  if (node.kind !== 'Ingress') return null
  return (node.data.hostname as string) || null
}

// 进入 By Domain 的默认展示级别：每个域名一个展开的紧凑竖排卡片容器
// （topology 级别，成员是真实节点 → 逐卡点击各自开抽屉；间距由 layout.ts
// 的 host 紧凑分支收紧）。显式播种也挡住大集群 smart-default 把组折成 chip；
// 布局谓词另豁免 host 组，保证任何路径都折不动。
// 组 id 遵循上游 `group-${groupingMode}-${groupKey}` 约定；无可分组 Ingress 时
// 返回空 map，调用方保持现状（不标记已播种，等数据到达后再试）。
export function hostDefaultLevels(nodes: TopologyNode[]): Map<string, GroupDisplayLevel> {
  const levels = new Map<string, GroupDisplayLevel>()
  for (const node of nodes) {
    const key = hostGroupKey(node)
    if (key) levels.set(`group-host-${key}`, 'topology')
  }
  return levels
}