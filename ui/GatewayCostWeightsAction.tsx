// ACK 成本权重快速调整入口（gateway/cost/ack_weights_api.go）：
//   GET /api/clusters/<c>/cost-weights → {adapter, cpu, memory, source}
//   PUT 同路径 {cpu, memory} —— patch adapter 的 --cost-weights arg，触发滚动重启。
// 入口可见性只依赖 adapter 已安装（GET 的 adapter 标志），与注入是否成功无关——
// Prometheus 尚未配好时也能先把权重设到位。组件自带网关+超管门控（复用
// useNodeLabelAdmin），独立 Radar 与普通用户渲染为空。
// 交互为单滑块：左 CPU 右内存，两权重之和恒等于 1；拖动只改本地草稿，
// 点 Apply 才 PUT，成功后失效全部成本缓存让新权重立即生效。
// 入口挂在成本视图标签行右端（CostViewTabs 注入，两分支共用），
// 带边框按钮样式保证可发现性。
import { useEffect, useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, SlidersHorizontal, X } from 'lucide-react'
import { DialogPortal } from '@skyhook-io/k8s-ui'
import { useNodeLabelAdmin } from './useNodeLabelAdmin'

export interface CostWeightsRecommendation {
  cpuLevel: number
  memoryLevel: number
  cpu: number
  memory: number
  nodes: number
  pods: number
  cpuRequest: number
  cpuCapacity: number
  memoryRequest: number
  memoryCapacity: number
  virtualNodes: number
}

export interface CostWeightsView {
  adapter: boolean
  cpu: number
  memory: number
  source: string
  recommend?: CostWeightsRecommendation
}

// 与 nodeLabels.ts 同一 fetch 契约：网关管理 API 在源点根路径，
// 不在任何集群的 base path 之下。
export async function fetchCostWeights(cluster: string): Promise<CostWeightsView> {
  const res = await fetch(`/api/clusters/${encodeURIComponent(cluster)}/cost-weights`, { credentials: 'same-origin' })
  if (!res.ok) throw new Error((await res.text()).trim() || `cost weights: ${res.status}`)
  return (await res.json()) as CostWeightsView
}

export async function putCostWeights(cluster: string, cpu: number, memory: number): Promise<void> {
  const res = await fetch(`/api/clusters/${encodeURIComponent(cluster)}/cost-weights`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cpu, memory }),
  })
  if (!res.ok) throw new Error((await res.text()).trim() || `save failed: ${res.status}`)
}

// 水位不足 1% 时保留两位小数：集群请求量小时 Math.round 会把真实水位
// 显示成 0%，让推荐值看起来无据可依。
function watermarkPct(level: number): string {
  const x = level * 100
  return `${x >= 1 ? Math.round(x) : Number(x.toFixed(2))}%`
}

function trimNum(v: number): string {
  return String(Number(v.toFixed(2)))
}

function gi(bytes: number): string {
  return String(Number((bytes / 1024 ** 3).toFixed(1)))
}

// 权重读取来源的展示文案（detectACKCostWeightsSource 的三个取值）。
export function weightsSourceLabel(source: string): string {
  switch (source) {
    case 'args': return 'adapter args'
    case 'helm': return 'Helm values'
    default: return 'component default'
  }
}

// 写入后要失效的成本查询前缀（invalidateQueries 按前缀匹配，
// workload/application 前缀同时覆盖各自的 trend 变体）。
const costQueryPrefixes = [
  ['opencost-summary'],
  ['opencost-nodes'],
  ['opencost-trend'],
  ['opencost-workloads'],
  ['opencost-workload'],
  ['opencost-application'],
]

export function GatewayCostWeightsAction() {
  const admin = useNodeLabelAdmin()
  if (!admin) return null
  return <CostWeightsButton cluster={admin.cluster} />
}

function CostWeightsButton({ cluster }: { cluster: string }) {
  const [open, setOpen] = useState(false)
  const { data } = useQuery({
    queryKey: ['gateway-cost-weights', cluster],
    queryFn: () => fetchCostWeights(cluster),
    retry: false,
  })
  // adapter 未安装（或探测失败）时不显示入口——没有可写的对象。
  if (!data?.adapter) return null
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 rounded-md border border-theme-border px-2.5 py-1 text-xs font-medium text-theme-text-secondary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary"
      >
        <SlidersHorizontal className="w-3.5 h-3.5" />
        Cost weights
      </button>
      {open && <CostWeightsDialog cluster={cluster} onClose={() => setOpen(false)} />}
    </>
  )
}

function CostWeightsDialog({ cluster, onClose }: { cluster: string; onClose: () => void }) {
  const queryClient = useQueryClient()
  const titleId = useId()
  const { data, isLoading, error } = useQuery({
    queryKey: ['gateway-cost-weights', cluster],
    queryFn: () => fetchCostWeights(cluster),
  })

  // 草稿在权重首次到达时播种一次；此后拖动不受 refetch 影响。
  const [pct, setPct] = useState<number | null>(null)
  useEffect(() => {
    if (data && pct === null) setPct(Math.round(data.cpu * 100))
  }, [data, pct])

  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState('')
  const currentPct = data ? Math.round(data.cpu * 100) : null
  const shown = pct ?? currentPct ?? 100
  const dirty = pct !== null && currentPct !== null && pct !== currentPct
  const rec = data?.recommend

  const apply = async () => {
    if (pct === null) return
    setBusy(true)
    setSaveError('')
    try {
      await putCostWeights(cluster, pct / 100, (100 - pct) / 100)
      queryClient.invalidateQueries({ queryKey: ['gateway-cost-weights', cluster] })
      for (const queryKey of costQueryPrefixes) queryClient.invalidateQueries({ queryKey })
      onClose()
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogPortal open onClose={onClose} className="flex max-h-[80vh] w-full max-w-md flex-col" ariaLabelledBy={titleId}>
      <div className="flex shrink-0 items-start gap-3 border-b border-theme-border p-4">
        <div className="min-w-0 flex-1">
          <h3 id={titleId} className="text-lg font-semibold text-theme-text-primary">Cost weights</h3>
          <p className="mt-0.5 text-xs text-theme-text-tertiary">
            How node cost is split between CPU and memory requests.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="rounded-lg p-1.5 text-theme-text-tertiary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {error && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            Can't read the current weights. The cluster may be unreachable — try again shortly.
          </p>
        )}
        {isLoading && !data && (
          <p className="flex items-center gap-2 text-sm text-theme-text-secondary">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
          </p>
        )}
        {data && (
          <>
            <p className="text-xs text-theme-text-tertiary">
              Current: CPU {Math.round(data.cpu * 100)}% · Memory {Math.round(data.memory * 100)}%
              {' '}({weightsSourceLabel(data.source)})
            </p>
            <div>
              <div className="mb-1 flex items-center justify-between text-xs font-medium text-theme-text-secondary">
                <span>CPU</span>
                <span>Memory</span>
              </div>
              {/* 原生 range：浏览器自绘拇指与轨道，无自定义填充层对齐问题。 */}
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={shown}
                onChange={e => setPct(Number(e.target.value))}
                aria-label="CPU weight percentage"
                className="w-full accent-indigo-500"
              />
              <div className="mt-1 flex items-center justify-between text-sm font-semibold tabular-nums text-theme-text-primary">
                <span>{shown}%</span>
                <span>{100 - shown}%</span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {[
                { label: 'CPU only', value: 100 },
                { label: 'Balanced', value: 50 },
                { label: 'Memory only', value: 0 },
              ].map(preset => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => setPct(preset.value)}
                  className={
                    'rounded-md border px-2.5 py-1 text-xs transition-colors ' +
                    (shown === preset.value
                      ? 'border-indigo-500/50 bg-indigo-500/10 text-indigo-500'
                      : 'border-theme-border text-theme-text-secondary hover:text-theme-text-primary')
                  }
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-theme-text-tertiary">
              Applying patches the cost adapter and restarts it; cost figures refresh within a minute.
              A later Helm upgrade from the ACK console restores its own weights.
            </p>
            {rec && (
              <div className="space-y-1.5 rounded-lg border border-theme-border bg-theme-surface/50 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-theme-text-secondary">Recommended split</span>
                  <button
                    type="button"
                    onClick={() => setPct(Math.round(rec.cpu * 100))}
                    className="rounded-md border border-theme-border px-2 py-0.5 text-xs text-theme-text-secondary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary"
                  >
                    Use recommended
                  </button>
                </div>
                <p className="text-sm font-semibold tabular-nums text-theme-text-primary">
                  {`CPU ${Math.round(rec.cpu * 100)}% · Memory ${Math.round(rec.memory * 100)}%`}
                </p>
                <p className="text-xs text-theme-text-tertiary">
                  {`Scheduling watermark: CPU ${watermarkPct(rec.cpuLevel)} · Memory ${watermarkPct(rec.memoryLevel)} · ${rec.nodes} Nodes / ${rec.pods} Pods`}
                </p>
                <p className="text-xs text-theme-text-tertiary">
                  {`Requests ÷ capacity: CPU ${trimNum(rec.cpuRequest)} / ${trimNum(rec.cpuCapacity)} cores · Memory ${gi(rec.memoryRequest)} / ${gi(rec.memoryCapacity)} Gi`}
                </p>
                {rec.virtualNodes > 0 && (
                  <p className="text-xs text-theme-text-tertiary">
                    {`Capacity excludes ${rec.virtualNodes} virtual node${rec.virtualNodes === 1 ? '' : 's'}`}
                  </p>
                )}
                <p className="text-xs text-theme-text-tertiary">
                  Weights follow each resource's share of the cluster scheduling watermark (requests ÷ capacity), per the ACK cost model documentation.
                </p>
              </div>
            )}
          </>
        )}
        {saveError && <p className="text-xs text-red-600 dark:text-red-400">{saveError}</p>}
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-theme-border p-4">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg px-4 py-2 text-sm font-medium text-theme-text-secondary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !data || !dirty}
          onClick={apply}
          className="flex items-center gap-1.5 rounded-lg bg-skyhook-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-skyhook-500 disabled:opacity-50"
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Apply
        </button>
      </div>
    </DialogPortal>
  )
}