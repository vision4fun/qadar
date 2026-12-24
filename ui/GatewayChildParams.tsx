// 子集群启动参数（白名单纳管，childparams.go 目录）。两处复用：
//   1. GatewayChildParams —— 多集群页每集群卡片展开的编辑面板，
//      GET/PUT /api/clusters/<name>/child-params，保存且值变化时原端口重启；
//   2. ChildParamFields —— 纳管表单的一步配置字段，目录来自
//      GET /api/child-params/catalog，随 POST /api/clusters 一并提交。
// 只有目录中主动声明的参数可配置；空值 = 使用目录默认值。
import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'

export interface ChildParamSpec {
  key: string
  // 值域："image" = 镜像引用（默认），"bool" = 布尔开关（只存 "true"，清空 = 默认）。
  kind?: string
  label: string
  description: string
  default: string
}

interface ChildParamView extends ChildParamSpec {
  value: string
  effective: string
}

// 网关管理 API 在源站根路径（不带 /c/<name> 前缀），同 GatewayClustersSettings。
async function fetchChildParamCatalog(): Promise<ChildParamSpec[]> {
  const res = await fetch('/api/child-params/catalog', { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`child params catalog: ${res.status}`)
  const data = (await res.json()) as { params?: ChildParamSpec[] }
  if (!Array.isArray(data.params)) throw new Error('child params catalog: unexpected response shape')
  return data.params
}

async function fetchChildParams(cluster: string): Promise<ChildParamView[]> {
  const res = await fetch(`/api/clusters/${encodeURIComponent(cluster)}/child-params`, { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`child params: ${res.status}`)
  const data = (await res.json()) as { params?: ChildParamView[] }
  if (!Array.isArray(data.params)) throw new Error('child params: unexpected response shape')
  return data.params
}

const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'

// 目录驱动的参数字段组：编辑面板与纳管表单共用同一渲染，
// 新增纳管参数只需在服务端目录声明一条。草稿只存覆盖值（"" = 用默认）。
export function ChildParamFields({ specs, drafts, onChange }: {
  specs: ChildParamSpec[]
  drafts: Record<string, string>
  onChange: (key: string, value: string) => void
}) {
  return (
    <>
      {specs.map(p => (
        <div key={p.key} className="rounded-md border border-theme-border bg-theme-surface p-3">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-medium text-theme-text-primary">{p.label}</span>
            <span className="font-mono text-[11px] text-theme-text-tertiary">--{p.key}</span>
          </div>
          <p className="mt-0.5 text-[11px] text-theme-text-tertiary">{p.description}</p>
          {p.kind === 'bool' ? (
            <>
              <label className="mt-2 flex items-center gap-1.5 text-xs text-theme-text-secondary">
                <input
                  type="checkbox"
                  checked={(drafts[p.key] ?? '') === 'true'}
                  onChange={e => onChange(p.key, e.target.checked ? 'true' : '')}
                  aria-label={p.label}
                />
                Enable
              </label>
              <p className="mt-1 text-[11px] text-theme-text-tertiary">
                Default: <span className="font-mono">off</span>
                {' '}· Unchecked uses the default
              </p>
            </>
          ) : (
            <>
              <div className="mt-2 flex items-center gap-2">
                <input
                  className={inputClass}
                  value={drafts[p.key] ?? ''}
                  onChange={e => onChange(p.key, e.target.value)}
                  placeholder={p.default || 'Radar built-in default'}
                  spellCheck={false}
                  aria-label={p.label}
                />
                <button
                  type="button"
                  disabled={(drafts[p.key] ?? '') === ''}
                  onClick={() => onChange(p.key, '')}
                  className="shrink-0 rounded-md border border-theme-border px-2.5 py-1.5 text-xs text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
                >
                  Use default
                </button>
              </div>
              <p className="mt-1 text-[11px] text-theme-text-tertiary">
                Default: <span className="font-mono">{p.default || 'Radar built-in default'}</span>
                {' '}· Leave empty to use the default
              </p>
            </>
          )}
        </div>
      ))}
    </>
  )
}

/**
 * Per-cluster launch-parameter editor, expanded from a cluster card in
 * GatewayClustersSettings.
 * Saving persists the override set; the gateway restarts the instance on
 * the same port only when the effective launch flags actually change.
 */
export function GatewayChildParams({ cluster }: { cluster: string }) {
  const queryClient = useQueryClient()
  // 独立 key：常驻 tabpanel 间不得与其他组件串缓存。
  const { data: params, isLoading } = useQuery({
    queryKey: ['gateway-childparams', cluster],
    queryFn: () => fetchChildParams(cluster),
    staleTime: 30_000,
    retry: false,
  })

  const [drafts, setDrafts] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!params) return
    const next: Record<string, string> = {}
    for (const p of params) next[p.key] = p.value
    setDrafts(next)
  }, [params])

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const dirty = Boolean(params?.some(p => (drafts[p.key] ?? '') !== p.value))

  const handleSave = async () => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch(`/api/clusters/${encodeURIComponent(cluster)}/child-params`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ params: drafts }),
      })
      if (!res.ok) throw new Error((await res.text()).trim() || `save failed: ${res.status}`)
      setNotice('Saved. The cluster instance is restarting to apply.')
      void queryClient.invalidateQueries({ queryKey: ['gateway-childparams', cluster] })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-2 space-y-2 border-t border-theme-border-subtle pt-2">
      <p className="text-xs text-theme-text-tertiary">
        Whitelisted launch parameters for this cluster's Radar instance. Saving restarts the instance when a value changes.
      </p>
      {isLoading && (
        <p className="flex items-center gap-1.5 text-xs text-theme-text-tertiary">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading
        </p>
      )}
      <ChildParamFields
        specs={params ?? []}
        drafts={drafts}
        onChange={(key, value) => setDrafts(d => ({ ...d, [key]: value }))}
      />
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
      {notice && <p className="text-xs text-emerald-600 dark:text-emerald-400">{notice}</p>}
      <span className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy || !dirty}
          onClick={handleSave}
          className="flex items-center gap-1.5 rounded-md bg-skyhook-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-skyhook-500 disabled:opacity-50"
        >
          {busy && <Loader2 className="h-3 w-3 animate-spin" />}
          Save & restart
        </button>
      </span>
    </div>
  )
}

// 纳管表单的目录查询：展开表单才拉取，白名单声明驱动字段渲染。
export function useChildParamCatalog(enabled: boolean) {
  return useQuery({
    queryKey: ['gateway-childparams-catalog'],
    queryFn: fetchChildParamCatalog,
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}