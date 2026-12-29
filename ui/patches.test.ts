// @vitest-environment jsdom
// 补丁锚点漂移守卫：对真实上游源码按声明顺序复刻 vite-plugin-gateway 的
// 应用规则（每条锚点命中数必须恰为 1），不跑完整构建即可发现上游漂移。
// 用法: cd radar/web && npx vitest run --config ../../ui/vitest.config.gateway.ts
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CapacityOverviewResponse } from '@skyhook-io/k8s-ui'
import type { DashboardResponse } from '@radar-web/api/client'
import { CostTrendChart } from '@radar-web/components/cost/CostTrendChart'
import { HomeTop } from '@radar-web/components/home/HomeTop'
import { TrafficWizard } from '@radar-web/components/traffic/TrafficWizard'
import { coverageIsLowerBound } from '../radar/web/src/components/capacity/format'
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { NodeRenderer } from '../radar/packages/k8s-ui/src/components/resources/renderers/NodeRenderer'
import type { NodeAllocatedResources } from '../radar/packages/k8s-ui/src/types/core'
import { gatewayPatches, hideCommunityPatches, brandPatches, type SourcePatch } from './patches'

const radarRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../radar')

// 与插件一致：按文件分组、按声明顺序逐条替换，命中数 != 1 即失败。
function applyPatches(patches: SourcePatch[]) {
  const byFile = new Map<string, SourcePatch[]>()
  for (const p of patches) {
    const list = byFile.get(p.file) ?? []
    list.push(p)
    byFile.set(p.file, list)
  }
  for (const [file, list] of byFile) {
    let code = fs.readFileSync(path.resolve(radarRoot, file), 'utf8')
    for (const { find, replace } of list) {
      const hits = code.split(find).length - 1
      expect(hits, `锚点在 ${file} 命中 ${hits} 次（应为 1）：\n${find.slice(0, 120)}`).toBe(1)
      code = code.replace(find, () => replace)
    }
  }
}

describe('补丁锚点与上游源码对齐', () => {
  it('gatewayPatches 全部命中', () => {
    applyPatches(gatewayPatches)
  })

  it('hideCommunityPatches 全部命中', () => {
    applyPatches(hideCommunityPatches)
  })

  it('brandPatches 全部命中', () => {
    applyPatches(brandPatches)
  })

  it('三组叠加（build.sh 默认形态）全部命中', () => {
    applyPatches([...gatewayPatches, ...brandPatches, ...hideCommunityPatches])
  })
})

describe('Terway 实时流量安装指引', () => {
  it('显示 Terway、ACK 文档和重新检测入口，而不是 Radar 安装向导', () => {
    const docsUrl = 'https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/implement-network-observability-by-using-ack-terway-and-cilium-hubble'
    const markup = renderToStaticMarkup(createElement(TrafficWizard, {
      state: 'wizard',
      setState: vi.fn(),
      sourcesLoading: false,
      onRefetch: vi.fn(),
      sourcesData: {
        cluster: { platform: 'generic', cni: 'terway', dataplaneV2: false },
        active: '',
        detected: [],
        notDetected: ['hubble'],
        recommended: { name: 'ack-terway-hubble', reason: 'Install ack-terway-hubble in ACK', docsUrl },
      },
    }))
    expect(markup).toContain('CNI: Terway')
    expect(markup).toContain(`href="${docsUrl}" target="_blank"`)
    expect(markup).toContain('View documentation')
    expect(markup).toContain('installed the ACK app')
    expect(markup).not.toContain('View install instructions')
    expect(markup).not.toContain('with Helm')
  })
})

describe('已分配节点的容量覆盖', () => {
  it('区分范围受限与已分配范围内的采集缺失', () => {
    const scoped = { scope: 'all_authorized_namespaces', status: 'available', impactFields: [] } as const
    const observed = { ...scoped, impactFields: [] }
    expect(coverageIsLowerBound(observed)).toBe(true)
    expect(coverageIsLowerBound({ ...observed, reasonCode: 'assigned_nodes_only' })).toBe(false)
    expect(coverageIsLowerBound({ ...observed, status: 'partial', reasonCode: 'assigned_nodes_only' })).toBe(true)
  })
})

const home = vi.hoisted(() => ({
  overview: vi.fn(),
  adminMe: vi.fn(),
  capabilities: vi.fn(),
}))
const costTrend = vi.hoisted(() => vi.fn())
vi.mock('@radar-web/api/client', async importOriginal => ({
  ...await importOriginal<typeof import('@radar-web/api/client')>(),
  useCapacityOverview: home.overview,
  useOpenCostTrend: costTrend,
}))
vi.mock('@radar-web/contexts/CapabilitiesContext', async importOriginal => ({
  ...await importOriginal<typeof import('@radar-web/contexts/CapabilitiesContext')>(),
  useCapabilitiesContext: home.capabilities,
}))
vi.mock('@radar-web/components/workspace/useWorkspaceNavigate', () => ({ useWorkspaceNavigate: () => vi.fn() }))
vi.mock('./GatewayClustersSettings', () => ({ useGatewayAdminMe: home.adminMe }))

const PatchedTrend = CostTrendChart as ComponentType<{ ackOverview?: boolean }>
const ackTrend = (range: '6h' | '24h', hours: number) => {
  const step = hours * 3600
  const start = 86400
  return {
    available: true, source: 'ack', currency: 'CNY', range, step: `${hours}h`,
    windowStart: start, windowEnd: start + 2 * step,
    bucketStarts: { [start + step]: start, [start + 2 * step]: start + step },
    series: [{ namespace: 'shop', dataPoints: [{ timestamp: start + step, value: 2 }, { timestamp: start + 2 * step, value: 3 }] }],
  }
}

it('ACK 默认 6 小时；切换期间不显示上一档，查询失败后仍能切回', async () => {
  const sixHours = ackTrend('6h', 3)
  const day = ackTrend('24h', 12)
  const refetch = vi.fn()
  let dayReady = false
  costTrend.mockImplementation((range: string) => {
    if (range === '6h') return { data: sixHours }
    if (range === '24h') return dayReady ? { data: day } : { data: sixHours, isPlaceholderData: true, isFetching: true }
    return { data: { available: false, source: 'ack', reason: 'query_error', range: '7d' }, refetch }
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const root = createRoot(container)
  const renderTrend = () => act(async () => root.render(createElement(PatchedTrend, { ackOverview: true })))
  const button = (label: string) => Array.from(container.querySelectorAll('button')).find(b => b.textContent === label)!
  const click = (label: string) => act(async () => button(label).click())
  try {
    await renderTrend()
    expect(costTrend).toHaveBeenLastCalledWith('6h')
    expect(button('6h').getAttribute('aria-pressed')).toBe('true')
    expect(container.textContent).toContain('ACK namespace cost (CNY/hr) · 3h buckets')

    await click('24h')
    expect(costTrend).toHaveBeenLastCalledWith('24h')
    expect(button('24h').getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading cost trend…')
    expect(container.textContent).not.toContain('3h buckets')
    expect(container.querySelector('path[fill="#3b82f633"]')).toBeNull()

    dayReady = true
    await renderTrend()
    expect(container.textContent).toContain('ACK namespace cost (CNY/hr) · 12h buckets')
    expect(container.querySelector('path[fill="#3b82f633"]')?.getAttribute('d')).toMatch(/^M55,[^ ]+ L520,[^ ]+ .*Z M520,[^ ]+ L985,/)
    expect(container.textContent).not.toContain('Historical OpenCost')

    await click('7d')
    expect(costTrend).toHaveBeenLastCalledWith('7d')
    expect(button('7d').getAttribute('aria-pressed')).toBe('true')
    expect(container.textContent).toContain('Could not load the cost trend for this range.')
    await click('Try again')
    expect(refetch).toHaveBeenCalledOnce()
    await click('6h')
    expect(container.textContent).toContain('3h buckets')
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('仅绘制 ACK 实际返回的桶，不填补缺失的时段', () => {
  const day = ackTrend('24h', 12)
  day.series[0].dataPoints.shift()
  delete day.bucketStarts[day.windowStart + 12 * 3600]
  costTrend.mockReturnValue({ data: day })
  const html = renderToStaticMarkup(createElement(CostTrendChart))
  expect(html).toMatch(/d="M520,[^ ]+ L985,[^"]+" fill="#3b82f633"/)
  expect(html).not.toMatch(/d="M55,[^"]+" fill="#3b82f633"/)
})

it('非 ACK 成本趋势保留 24 小时默认值和原有空态', () => {
  costTrend.mockReturnValue({ data: { available: false, source: 'prometheus', reason: 'no_metrics', range: '24h' } })
  expect(renderToStaticMarkup(createElement(CostTrendChart))).toBe('')
  expect(costTrend).toHaveBeenLastCalledWith('24h')
})

describe('普通用户首页的已分配节点容量', () => {
  const dashboard: DashboardResponse = {
    cluster: { name: 'test-cluster', platform: '', version: '', connected: true },
    health: { healthy: 3, warning: 0, error: 0, warningEvents: 0 },
    resourceCounts: { nodes: { total: 2, ready: 2, notReady: 0, cordoned: 0 } } as DashboardResponse['resourceCounts'],
    problems: [], recentChanges: [], metrics: null, metricsServerAvailable: false,
    trafficSummary: null, certificateHealth: null, networkPolicyCoverage: null, audit: null, gitopsControllers: null, nodeVersionSkew: null,
  }
  const quantities = (resources: Record<string, string>, certainty: 'exact' | 'lower_bound' | 'unknown' = 'exact') => ({
    resources, certainty, asOf: '2026-12-01T00:00:00Z', sources: [], granularity: 'aggregate' as const,
  })
  const allocatable = quantities({ cpu: '16', memory: '64Gi' })
  const scheduledRequests = quantities({ cpu: '6', memory: '14Gi' })
  const overview = (clusterScheduling: CapacityOverviewResponse['summary']['clusterScheduling'], nodeCount = 2, reasonCode = 'assigned_nodes_only') => ({
    coverage: { nodes: { reasonCode } }, summary: { clusterScheduling, nodeCount }, groups: [],
  })
  const render = (data = dashboard, capacityEnabled = true) => renderToStaticMarkup(createElement(HomeTop, {
    data, namespaces: ['team-a'], freshness: null, capacityEnabled, onNavigateToKind: vi.fn(), onNavigateToView: vi.fn(),
  }))

  beforeEach(() => {
    vi.clearAllMocks()
    home.capabilities.mockReturnValue({ multiClusterGateway: true })
    home.adminMe.mockReturnValue({ username: 'viewer@example.com', admin: false })
    home.overview.mockReturnValue({ data: overview({ allocatable, scheduledRequests }), isError: false, isPending: false })
  })

  it('不依赖节点池，展示整机请求、供给和两个详情入口', () => {
    const html = render()
    expect(html).toContain('Assigned node capacity')
    expect(html).toContain('All nodes ready')
    expect(html).toContain('>6</span> <span>CPU cores</span>')
    expect(html).toContain('>16</span> <span>CPU cores</span>')
    expect(html).toContain('>14</span> <span>GiB</span>')
    expect(html).toContain('>64</span> <span>GiB</span>')
    expect(html).toContain('regardless of the namespace filter.')
    expect(html).toContain('View assigned nodes')
    expect(html).toContain('View capacity')
    expect(html).toContain('Workloads')
    expect(html).not.toContain('Node pools need a newer Radar')
    expect(html).not.toContain('No in-use data from metrics-server')
  })

  it('有归属范围的容量数据时，不依赖身份查询先完成', () => {
    home.adminMe.mockReturnValue(undefined)
    expect(render()).toContain('Assigned node capacity')
  })

  it('采集部分成功时请求量向下取整，未读到的资源不补零', () => {
    home.overview.mockReturnValue({ data: overview({ allocatable, scheduledRequests: quantities({ cpu: '0.1009' }, 'lower_bound') }) })
    const html = render()
    expect(html).toContain('>At least</span> <span>0.1</span> <span>CPU cores</span>')
    expect(html).toContain('>Unknown</span>')
    expect(html).not.toContain('>0.101</span>')
    expect(html).not.toContain('>0</span> <span>GiB</span>')
  })

  it('采集失败保留可分配量；只有精确观测的空请求才显示零', () => {
    home.overview.mockReturnValue({ data: overview({ allocatable, scheduledRequests: quantities({}, 'unknown') }) })
    const unknown = render()
    expect(unknown.match(/>Unknown<\/span>/g)).toHaveLength(2)
    expect(unknown).toContain('>16</span> <span>CPU cores</span>')
    home.overview.mockReturnValue({ data: overview({ allocatable, scheduledRequests: quantities({}) }) })
    expect(render()).toContain('>0</span> <span>CPU cores</span>')
  })

  it('区别无归属节点、加载中和加载失败，不复用失效的容量值', () => {
    home.overview.mockReturnValue({ data: overview(undefined, 0) })
    const empty = render({ ...dashboard, resourceCounts: { ...dashboard.resourceCounts, nodes: { total: 0, ready: 0, notReady: 0, cordoned: 0 } } })
    expect(empty).toContain('No assigned nodes.')
    expect(empty).not.toContain('<table')
    expect(render()).toContain('Reading assigned node capacity…')
    home.overview.mockReturnValue({ isPending: true })
    expect(render()).toContain('Reading assigned node capacity…')
    home.overview.mockReturnValue({ data: overview({ allocatable, scheduledRequests }), isError: true })
    expect(render()).toContain('Could not load assigned node capacity.')
    expect(render()).not.toContain('>16</span> <span>CPU cores</span>')
  })

  it('不把未确认范围的数据当作已分配节点容量', () => {
    home.overview.mockReturnValue({ data: overview({ allocatable, scheduledRequests }, 2, 'cluster') })
    const html = render()
    expect(html).toContain('Could not load assigned node capacity.')
    expect(html).not.toContain('>16</span> <span>CPU cores</span>')
  })

  it('超管保留原节点池；关闭容量功能时不显示新入口', () => {
    home.adminMe.mockReturnValue({ username: 'root@example.com', admin: true })
    home.overview.mockReturnValue({ data: overview({ allocatable, scheduledRequests }, 2, 'cluster') })
    const admin = render({ ...dashboard, nodePools: { pools: [], poolCount: 0, podsAllocatable: 0, unhealthy: 0 } })
    expect(admin).toContain('All nodes')
    expect(admin).not.toContain('Assigned node capacity')
    expect(admin).not.toContain('View assigned nodes')
    home.adminMe.mockReturnValue({ username: 'viewer@example.com', admin: false })
    expect(render(dashboard, false)).not.toContain('View capacity')
    expect(home.overview).toHaveBeenLastCalledWith({ enabled: false })
  })
})

describe('已分配节点的加速器请求', () => {
  const supply = { cpu: '8', memory: '32Gi', 'nvidia.com/gpu': '4' }
  const node = { metadata: { name: 'worker' }, spec: {}, status: { capacity: supply, allocatable: supply } }
  const requests = { cpu: '3', memory: '8Gi', 'nvidia.com/gpu': '1' }
  const response = { node: 'worker', nodeUid: 'uid', generatedAt: '2026-12-07T00:00:00Z', assignedNode: true,
    podCoverage: { status: 'complete', scope: { type: 'all_namespaces' }, gaps: [] } } as const
  const render = (allocated: NodeAllocatedResources) => renderToStaticMarkup(createElement(NodeRenderer, { data: node, allocated }))

  it('完整汇总保留真实数量和余量，不补写 Pod 数', () => {
    const html = render({ ...response, podCoverage: { ...response.podCoverage, gaps: [] }, certainty: 'exact', requests })
    expect(html).toContain('nvidia.com/gpu: 1 of 4 requested')
    expect(html).toContain('3 uncommitted')
    expect(html).toContain('from scheduled Pod requests')
    expect(html).not.toContain('from Pod requests · 0 Pods')
  })

  it('部分采集仅标为下界，不画整机比例或计算余量', () => {
    const html = render({ ...response, podCoverage: { ...response.podCoverage, status: 'partial', gaps: [] }, certainty: 'lower_bound', requests })
    expect(html).toContain('Scheduled requests are a lower bound, not a whole-node total.')
    expect(html).not.toContain('nvidia.com/gpu: at least')
    expect(html).not.toContain('uncommitted')
    expect(html).not.toContain('up to 3 more')
  })
})

describe('hideCommunityPatches 生效后的源码形态', () => {
  const patched = (() => {
    const byFile = new Map<string, string>()
    for (const p of hideCommunityPatches) {
      const abs = path.resolve(radarRoot, p.file)
      const code = byFile.get(abs) ?? fs.readFileSync(abs, 'utf8')
      byFile.set(abs, code.replace(p.find, () => p.replace))
    }
    return byFile
  })()

  it('App.tsx 不再渲染社区/推广入口', () => {
    const app = patched.get(path.resolve(radarRoot, 'web/src/App.tsx'))!
    expect(app).toContain('whatsNew={undefined}')
    expect(app).toContain('communityUrl={undefined}')
    expect(app).not.toContain('<GitHubStarButton />')
    expect(app).not.toContain('onOpenCommunity={() => openExternal(COMMUNITY_SLACK_URL)}')
    // 渲染入口移除，但组件定义保留（tsc 跑在补丁前的纯净源码上）
    expect(app).toContain('function GitHubStarButton()')
  })

  it('DiagnosticsOverlay.tsx 不再渲染 Report Bug 按钮', () => {
    const diag = patched.get(path.resolve(radarRoot, 'web/src/components/ui/DiagnosticsOverlay.tsx'))!
    expect(diag).not.toContain('Report Bug')
    // Copy as Markdown / Copy Raw JSON 保留
    expect(diag).toContain('Copy as Markdown')
    expect(diag).toContain('Copy Raw JSON')
  })

  it('权限弹窗保留受限资源列表，但不渲染 How to get access 外链', () => {
    const dialog = patched.get(path.resolve(radarRoot, 'web/src/components/settings/MyPermissionsDialog.tsx'))!
    expect(dialog).not.toContain('How to get access')
    expect(dialog).not.toContain('https://radarhq.io/docs/cloud/rbac')
    expect(dialog).toContain('Restricted resources')
    expect(dialog).toContain('forbidden.map')
  })
})

describe('SetImageDialog 补丁后的 ACR 级联选择形态', () => {
  it('import + 每容器两行布局与级联 combobox 接线', () => {
    const file = 'packages/k8s-ui/src/components/shared/SetImageDialog.tsx'
    let code = fs.readFileSync(path.resolve(radarRoot, file), 'utf8')
    for (const p of gatewayPatches.filter(p => p.file === file)) {
      code = code.replace(p.find, () => p.replace)
    }
    expect(code).toContain("import { AcrImagePicker } from '@gw/AcrImagePicker'")
    // 原 clsx 仅供旧 input 使用，替换后不得遗留未用 import
    expect(code).not.toContain("import { clsx } from 'clsx'")
    // 三列表头与三列行布局移除：Current image 与 New image 分两行
    expect(code).not.toContain('sm:grid-cols-[minmax(100px,0.6fr)')
    expect(code).toContain('>Current image</span>')
    expect(code).toContain('>New image</span>')
    // 级联 combobox 独占整行，选中/手填均写该容器草稿；提交中不取数
    expect(code).toContain('value={drafts[key] ?? container.image}')
    expect(code).toContain('onChange={(image) => onChange(container, image)}')
    expect(code).toContain('enabled={!disabled}')
    expect(code.split('<AcrImagePicker').length - 1).toBe(1)
    // 旧 datalist 接线已移除
    expect(code).not.toContain('gw-acr-set-image')
  })
})

describe('brandPatches 生效后的品牌区形态', () => {
  it('PrimaryNavRail 换用 Qadar 标识', () => {
    let code = fs.readFileSync(path.resolve(radarRoot, 'web/src/components/nav/PrimaryNavRail.tsx'), 'utf8')
    for (const { find, replace } of brandPatches) {
      code = code.replace(find, () => replace)
    }
    expect(code).toContain('import qadarLogo from "@gw/qadar-logo.svg";')
    expect(code).toContain('const radarLogoUrl = qadarLogo;')
    expect(code).toContain('Qadar\n          </span>')
    expect(code).toContain('Based on Radar\n          </span>')
    expect(code).toContain('aria-label="Qadar — go to home"')
    // 品牌区不再残留旧副标（其余上游组件不在本补丁组范围）
    expect(code).not.toContain('by Skyhook')
  })

  it('浅色页底换用冰蓝 token 与渐变装饰层，深色保持平底', () => {
    let main = fs.readFileSync(path.resolve(radarRoot, 'web/src/main.tsx'), 'utf8')
    for (const { find, replace } of brandPatches) {
      main = main.replace(find, () => replace)
    }
    // theme css 必须在 index.css 之后引入，cascade 覆盖顺序才成立
    expect(main.indexOf("import '@gw/qadar-theme.css'")).toBeGreaterThan(main.indexOf("import './index.css'"))
    const css = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'qadar-theme.css'), 'utf8')
    expect(css).toContain('--bg-base: light-dark(#EEF4FC, #050B14);')
    expect(css).toContain('--canvas-decoration: light-dark(var(--qadar-canvas-light), none);')
    expect(css).toContain('radial-gradient(42% 55% at 85% 8%')
    // 拓扑边标签去白底：作用域类名须与 TopologyGraph 补丁一致
    expect(css).toContain('.topology-react-flow .react-flow__edge-textbg')
    let graph = fs.readFileSync(path.resolve(radarRoot, 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx'), 'utf8')
    for (const p of gatewayPatches.filter(p => p.file.endsWith('TopologyGraph.tsx'))) {
      graph = graph.replace(p.find, () => p.replace)
    }
    expect(graph).toContain('className="topology-react-flow"')
  })
})