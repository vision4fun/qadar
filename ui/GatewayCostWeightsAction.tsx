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

const ackCostV2Docs = 'https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/call-the-cost-v2-api-to-query-cost-data'
const ackPrometheusDocs = 'https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/horizontal-pod-scaling-based-on-prometheus-service-metrics-1#af83f7003a17r'

interface CostPrometheusCheck {
  status: 'not_installed' | 'check_failed' | 'no_cluster_config' | 'unverified' | 'match' | 'mismatch'
  urlMismatch: boolean
  authMismatch: boolean
  requiresManualAuth: boolean
  requiresApproval: boolean
  canSync: boolean
}

export function GatewayCostPrometheusAction({ onSynced }: { onSynced: () => void }) {
  const admin = useNodeLabelAdmin()
  return admin ? <CostPrometheusCheckAction key={admin.cluster} cluster={admin.cluster} onSynced={onSynced} /> : null
}

function CostPrometheusCheckAction({ cluster, onSynced }: { cluster: string; onSynced: () => void }) {
  const queryClient = useQueryClient()
  const queryKey = ['gateway-cost-prometheus', cluster] as const
  const endpoint = `/api/clusters/${encodeURIComponent(cluster)}/cost-prometheus`
  const check = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<CostPrometheusCheck> => {
      const res = await fetch(endpoint, { credentials: 'same-origin', cache: 'no-store', signal })
      if (!res.ok) throw new Error('ACK adapter check failed.')
      return res.json()
    },
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const [confirmation, setConfirmation] = useState(false)
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  const [receipt, setReceipt] = useState('')
  const [failure, setFailure] = useState('')
  const data = check.data
  const status = check.isError ? 'check_failed' : data?.status
  const canSync = status === 'mismatch' && data?.canSync === true

  async function sync() {
    setBusy(true)
    setFailure('')
    try {
      const response = await fetch(endpoint, { method: 'POST', credentials: 'same-origin' })
      if (!response.ok) {
        setFailure(response.status === 409 ? 'The configuration changed or this Helm layout cannot be synchronized safely.' : 'The ACK adapter update could not be confirmed. Check its Helm release before retrying.')
        await check.refetch()
        return
      }
      const result: { synced: boolean; costReady: boolean } = await response.json()
      if (!result.synced) throw new Error()
      setReceipt(result.costReady ? 'Configuration synchronized. ACK Cost V2 responded.' : 'Configuration synchronized. Cost data is not confirmed yet; check again after the adapter rolls out.')
      await queryClient.invalidateQueries({ queryKey, refetchType: 'none' })
      for (const key of costQueryPrefixes) void queryClient.invalidateQueries({ queryKey: key, refetchType: 'none' })
      onSynced()
    } catch {
      setFailure('The ACK adapter update could not be confirmed. Check its Helm release before retrying.')
    } finally {
      setBusy(false)
      setConfirmation(false)
    }
  }

  if (!receipt && !failure && !status) return null
  const needsConsoleSync = status === 'unverified' || (status === 'mismatch' && !canSync)
  const showCostDocs = status === 'not_installed' || status === 'match'
  return (
    <div className="flex max-w-lg flex-col items-center gap-2 rounded-lg border border-theme-border px-4 py-3 text-center text-xs">
      <span className="font-medium text-theme-text-primary">ACK cost adapter</span>
      <div role="status" className="flex flex-col gap-1 text-theme-text-secondary">
        {receipt || <>
          {status === 'not_installed' && <span>To use ACK cost data, install ack-alibaba-cloud-metrics-adapter.</span>}
          {status === 'check_failed' && <span>Could not check whether the adapter is installed. Check the gateway connection and cluster read permissions.</span>}
          {status === 'no_cluster_config' && <span>The adapter is installed. Set the Prometheus URL in the Radar cluster settings before synchronizing.</span>}
          {status === 'match' && <span>The Helm Prometheus settings match this cluster. Follow the guide to check whether Cost V2 is available.</span>}
          {status === 'mismatch' && data && <>
            <span>Synchronize the adapter’s Prometheus settings with this cluster.</span>
            <div className="flex flex-wrap justify-center gap-x-2">
              {data.urlMismatch && <span>Prometheus URL differs.</span>}
              {data.authMismatch && <span>Authorization differs.</span>}
              {data.requiresManualAuth && <span>Configure authentication in the ACK console.</span>}
              {data.requiresApproval && <span>This cluster requires two-person approval; direct synchronization is disabled.</span>}
            </div>
          </>}
          {needsConsoleSync && <span>Open Applications → Helm in the ACK console and update the adapter’s Prometheus settings to match this cluster.</span>}
        </>}
      </div>
      {failure && <span role="alert" className="text-red-600 dark:text-red-400">{failure}</span>}
      {!receipt && (
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
          {canSync ? (
            <button type="button" className="btn-brand px-2.5 py-1.5 font-medium" disabled={busy || check.isFetching} onClick={() => setConfirmation(true)}>
              Sync cluster configuration
            </button>
          ) : (
            <>
              {(showCostDocs || needsConsoleSync) && (
                <a className="font-medium text-accent-text hover:underline" href={showCostDocs ? ackCostV2Docs : ackPrometheusDocs} target="_blank" rel="noopener noreferrer">
                  {status === 'not_installed' ? 'View ACK installation guide' : showCostDocs ? 'View ACK Cost V2 guide' : 'View ACK Prometheus configuration guide'}
                </a>
              )}
              <button type="button" className="text-accent-text hover:underline disabled:cursor-not-allowed disabled:text-theme-text-disabled" disabled={busy || check.isFetching} onClick={() => { void check.refetch() }}>Recheck adapter</button>
            </>
          )}
        </div>
      )}
      {confirmation && (
        <DialogPortal open onClose={() => { if (!busy) setConfirmation(false) }} className="w-full max-w-md p-4" ariaLabelledBy={titleId}>
          <h3 id={titleId} className="text-base font-semibold text-theme-text-primary">Sync cluster configuration</h3>
          <p className="mt-2 text-sm text-theme-text-secondary">Sync the adapter’s Prometheus URL and authentication with this cluster. The adapter may restart, temporarily affecting cost queries and autoscaling.</p>
          <p className="mt-2 text-xs text-theme-text-secondary">If the cluster uses Authorization, the Helm chart stores it in the release record and the adapter’s startup arguments.</p>
          {!canSync && !busy && <p className="mt-2 text-xs text-theme-text-secondary">The configuration changed or this Helm layout cannot be synchronized safely.</p>}
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="rounded-md border border-theme-border px-3 py-1.5 text-xs" disabled={busy} onClick={() => setConfirmation(false)}>Cancel</button>
            <button type="button" className="btn-brand px-3 py-1.5 text-xs font-medium" disabled={busy || check.isFetching || !canSync} onClick={() => { void sync() }}>{busy ? 'Syncing…' : 'Confirm sync'}</button>
          </div>
        </DialogPortal>
      )}
    </div>
  )
}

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