// 「按域名」分组纯函数测试 + 补丁后源码形态守卫。
// 单测覆盖分组键与默认级别播种；形态守卫复刻插件应用规则后断言关键接缝存在，
// 与 patches.test.ts 的命中数守卫互补（命中数=1 只保证锚点对齐，不保证语义）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { TopologyNode } from '@radar-web/types'
import { hostGroupKey, hostDefaultLevels } from './hostGrouping'
import { gatewayPatches } from './patches'

const radarRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../radar')

function node(id: string, kind: string, data: Record<string, unknown> = {}): TopologyNode {
  return { id, kind, name: id.split('/').pop()!, status: 'healthy', data }
}

const ing = (ns: string, name: string, hostname?: string) =>
  node(`ingress/${ns}/${name}`, 'Ingress', hostname === undefined ? {} : { hostname })

describe('hostGroupKey', () => {
  it('Ingress 按首条 rule 的 host 归组', () => {
    expect(hostGroupKey(ing('default', 'nginx-ingress', 'hubble.163.com'))).toBe('hubble.163.com')
  })

  it('无 hostname 的 Ingress 不分组', () => {
    expect(hostGroupKey(ing('default', 'no-host'))).toBeNull()
    expect(hostGroupKey(ing('default', 'empty-host', ''))).toBeNull()
  })

  it('非 Ingress 一律不分组（即使 data 带 hostname/hosts）', () => {
    expect(hostGroupKey(node('internet', 'Internet'))).toBeNull()
    expect(hostGroupKey(node('service/default/svc', 'Service', { hostname: 'x.example.com' }))).toBeNull()
    expect(hostGroupKey(node('virtualservice/default/vs', 'VirtualService', { hosts: ['x.example.com'] }))).toBeNull()
  })
})

describe('hostDefaultLevels', () => {
  it('同域名跨 namespace 的 Ingress 收敛为一个展开的紧凑竖排组', () => {
    const levels = hostDefaultLevels([
      ing('default', 'nginx1-canary', 'hubble.163.com'),
      ing('gray', 'nginx-canary-new', 'hubble.163.com'),
      ing('default', 'nginx-ingress', 'hubble.163.com'),
    ])
    expect(levels.size).toBe(1)
    expect(levels.get('group-host-hubble.163.com')).toBe('topology')
  })

  it('不同域名各自一组；无 host 的 Ingress 与非 Ingress 不产生组', () => {
    const levels = hostDefaultLevels([
      ing('default', 'a', 'a.example.com'),
      ing('default', 'b', 'b.example.com'),
      ing('default', 'no-host'),
      node('service/default/svc', 'Service'),
      node('internet', 'Internet'),
    ])
    expect([...levels.entries()]).toEqual([
      ['group-host-a.example.com', 'topology'],
      ['group-host-b.example.com', 'topology'],
    ])
  })

  it('无可分组 Ingress 返回空 map（调用方据此不标记已播种）', () => {
    expect(hostDefaultLevels([node('internet', 'Internet'), ing('default', 'no-host')]).size).toBe(0)
  })
})

describe('补丁后的「按域名」接缝形态', () => {
  const patched = (() => {
    const byFile = new Map<string, string>()
    for (const p of gatewayPatches) {
      const abs = path.resolve(radarRoot, p.file)
      const code = byFile.get(abs) ?? fs.readFileSync(abs, 'utf8')
      byFile.set(abs, code.replace(p.find, () => p.replace))
    }
    return byFile
  })()
  const read = (file: string) => patched.get(path.resolve(radarRoot, file))!

  it('GroupingMode 联合类型含 host，菜单出现 By Domain', () => {
    expect(read('packages/k8s-ui/src/types/core.ts')).toContain("| 'label' | 'host'")
    expect(read('packages/k8s-ui/src/components/topology/TopologyControls.tsx')).toContain("{ value: 'host', label: 'By Domain' }")
  })

  it('layout.ts 两处分组键与 cardGrid 字幕都接上 hostGroupKey/canarySummary', () => {
    const layout = read('packages/k8s-ui/src/components/topology/layout.ts')
    expect(layout).toContain("import { hostGroupKey } from '@gw/hostGrouping'")
    expect(layout).toContain("if (groupingMode === 'host') {\n    return hostGroupKey(node)\n  }")
    expect(layout).toContain("} else if (groupingMode === 'host') {\n      groupKey = hostGroupKey(node)\n    }")
    expect(layout).toContain("subtitle = (d.canarySummary as string) || (d.hostname as string) || ''")
  })

  it('host 组展开时紧凑竖排：贴边内边距 + 10 间距 + 宽度贴卡片', () => {
    const layout = read('packages/k8s-ui/src/components/topology/layout.ts')
    expect(layout).toContain('const HOST_GROUP_PADDING = {\n  top: 78,\n  left: 12,\n  bottom: 12,\n  right: 12,\n}')
    expect(layout).toContain("'elk.spacing.nodeNode': groupingMode === 'host' ? '10' : '40',")
    expect(layout).toContain("'elk.padding': groupingMode === 'host'")
    expect(layout).toContain('? Math.max(240, ...groupChildren.map(c => c.width)) + HOST_GROUP_PADDING.left + HOST_GROUP_PADDING.right')
    // 非 host 分组保持上游间距/内边距/最小宽不变
    expect(layout).toContain(": Math.max(500, groupKey.length * 16 + 200)")
    expect(layout).toContain(": '40',")
  })

  it('host 组固定形态：永不折叠、无级别切换按钮', () => {
    const layout = read('packages/k8s-ui/src/components/topology/layout.ts')
    // 放置与边重定向共用谓词豁免 host
    expect(layout).toContain("if (groupId.startsWith('group-host-')) return false")
    // 渲染分支的 displayLevel 恒为 topology
    expect(layout).toContain("const displayLevel: GroupDisplayLevel = group.groupId.startsWith('group-host-')\n        ? 'topology'")
    const group = read('packages/k8s-ui/src/components/topology/GroupNode.tsx')
    expect(group).toContain("{type !== 'host' && <div className=\"shrink-0 ml-2\">{levelControls}</div>}")
    const graph = read('packages/k8s-ui/src/components/topology/TopologyGraph.tsx')
    expect(graph).toContain("{groupingMode !== 'none' && groupingMode !== 'host' && (")
  })

  it('host 模式保留单 Internet 节点，且全折叠时不隐藏边', () => {
    expect(read('packages/k8s-ui/src/components/topology/internet-groups.ts'))
      .toContain("if (groupMode === 'none' || groupMode === 'host') return { nodes, edges }")
    const graph = read('packages/k8s-ui/src/components/topology/TopologyGraph.tsx')
    expect(graph).toContain("if (!hasAnyExpandedGroup && groupingMode !== 'none' && groupingMode !== 'host') {")
    // 默认级别播种与三处重置（拓扑清空 / namespace 切换 / 离开 host 模式）
    expect(graph).toContain('const levels = hostDefaultLevels(workingNodes)')
    expect(graph.match(/hasAppliedHostDefaultRef\.current = false/g)?.length).toBe(3)
  })

  it('GroupNode 识别 host 类型：Globe 图标 + app 组配色', () => {
    const group = read('packages/k8s-ui/src/components/topology/GroupNode.tsx')
    expect(group).toContain("type: 'namespace' | 'app' | 'label' | 'host'")
    expect(group).toContain("case 'host':\n        return Globe")
    expect(group.match(/case 'host':/g)?.length).toBe(5)
  })
})