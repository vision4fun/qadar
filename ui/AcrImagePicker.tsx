// ACR 镜像级联选择器：输入框 + 命名空间 → 仓库 → tag 三列级联面板
// （ACK 控制台级联选择同款交互），每级随选随取（实时，无后端缓存）：
//   /api/acr/namespaces → 当前用户可浏览的 ACR 命名空间（超管见全部）
//   /api/acr/repos      → 所选命名空间下的仓库
//   /api/acr/tags       → 所选仓库的最新 tag（推送时间降序）
// 聚焦输入框展开面板：面板恒为三栏（命名空间 / 仓库 / tag），未选级
// 的列显示引导空态而非隐藏；若输入框已有完整引用则自动回填选中路径
// 并高亮（ACK 控制台同款）。点 tag 即经 onChange 回传完整引用
// registry/namespace/repo:tag 并收起面板。输入框同时接受全自定义镜像
// 引用（手填与面板选择共存），右侧 × 清空。
// 面板经 portal 以 fixed 定位挂在 body 下（z-130，弹窗内浮层惯例）：
// 弹窗滚动容器会裁剪 absolute 子元素，浮层必须脱离裁剪并按输入框
// 实时 rect 定位，下方空间不足时自动翻到上方。
// 两个镜像填写入口共用：引导式 Deployment 表单（DeploymentFormBody）与
// 上游 Set image 弹窗（patches.ts 将每容器输入框替换为本组件）。
// 独立 Radar（无 /c/<name> 前缀）、未配置 ACR 或无可建议命名空间时
// 只保留普通输入框，不展开面板。
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, X } from 'lucide-react'
import { clsx } from 'clsx'

interface AcrNamespacesResponse {
  configured: boolean
  registry?: string
  namespaces?: string[]
}

// 网关形态下路由器 basename 即 /c/<name>；从路径推导当前集群，
// 与 GatewayClusterSwitcher 同一约定，避免依赖宿主侧模块。
export function gatewayClusterFromPath(): string {
  const m = /^\/c\/([^/]+)(\/|$)/.exec(window.location.pathname)
  return m ? decodeURIComponent(m[1]) : ''
}

const INPUT = 'w-full rounded-md border bg-theme-field px-2.5 py-2 pr-8 font-mono text-xs text-theme-text-primary outline-none focus:ring-1 disabled:opacity-50'

async function fetchJSON<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json() as Promise<T>
}

// 从完整引用反解三级路径，供展开面板时回填选中行与高亮 tag。
function parseImageRef(value: string, registry: string): { namespace: string; repo: string; tag: string } | null {
  if (!registry || !value.startsWith(registry + '/')) return null
  const rest = value.slice(registry.length + 1)
  const slash = rest.lastIndexOf('/')
  if (slash <= 0) return null
  const repoTag = rest.slice(slash + 1)
  const colon = repoTag.lastIndexOf(':')
  if (colon <= 0) return null
  return { namespace: rest.slice(0, slash), repo: repoTag.slice(0, colon), tag: repoTag.slice(colon + 1) }
}

// 级联面板的一列：选项纵向列表，可展开列右侧带 chevron；选中项高亮。
function Column({ label, options, selected, loading, error, emptyText, expandable = false, onPick }: {
  label: string
  options: string[]
  selected: string
  loading: boolean
  error: boolean
  emptyText: string
  expandable?: boolean
  onPick: (option: string) => void
}) {
  return (
    <ul aria-label={label} className="min-h-0 min-w-0 flex-1 overflow-y-auto border-r border-theme-border py-1 last:border-r-0">
      {loading && <li className="px-2.5 py-1.5 text-xs text-theme-text-tertiary">Loading…</li>}
      {!loading && error && (
        <li className="px-2.5 py-1.5 text-xs text-red-600 dark:text-red-400">Failed to load from ACR — re-select to retry.</li>
      )}
      {!loading && !error && options.length === 0 && (
        <li className="px-2.5 py-1.5 text-xs text-theme-text-tertiary">{emptyText}</li>
      )}
      {!loading && !error && options.map((option) => (
        <li key={option}>
          <button
            type="button"
            onClick={() => onPick(option)}
            className={clsx(
              'flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs',
              option === selected
                ? 'bg-skyhook-500/15 font-medium text-theme-text-primary'
                : 'text-theme-text-secondary hover:bg-theme-hover',
            )}
          >
            <span className="min-w-0 truncate font-mono">{option}</span>
            {expandable && <ChevronRight className="h-3 w-3 shrink-0 text-theme-text-tertiary" />}
          </button>
        </li>
      ))}
    </ul>
  )
}

export function AcrImagePicker({ value, onChange, enabled = true, disabled = false, invalid = false, ariaLabel = 'Image', placeholder = '', className = '', inputClassName }: {
  value: string
  onChange: (image: string) => void
  enabled?: boolean
  disabled?: boolean
  invalid?: boolean
  ariaLabel?: string
  placeholder?: string
  className?: string
  /** 整体覆盖输入框样式（引导式表单复用 FIELD）；缺省为弹窗紧凑 mono 风格。 */
  inputClassName?: string
}) {
  const cluster = gatewayClusterFromPath()
  const active = enabled && cluster !== ''
  const [open, setOpen] = useState(false)
  const [namespace, setNamespace] = useState('')
  const [repo, setRepo] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; width: number; top?: number; bottom?: number; maxHeight: number } | null>(null)

  // 独立 key：SettingsDialog 常驻 tabpanel 间不得与其他组件串缓存。
  // staleTime 0 + refetchOnMount always：每次打开表单都实时重取。
  const nsQuery = useQuery({
    queryKey: ['gateway-acr-namespaces', cluster],
    queryFn: () => fetchJSON<AcrNamespacesResponse>(`/api/acr/namespaces?cluster=${encodeURIComponent(cluster)}`),
    enabled: active,
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
  })
  const reposQuery = useQuery({
    queryKey: ['gateway-acr-repos', cluster, namespace],
    queryFn: async () => {
      const body = await fetchJSON<{ repos?: string[] }>(
        `/api/acr/repos?cluster=${encodeURIComponent(cluster)}&namespace=${encodeURIComponent(namespace)}`)
      return body.repos ?? []
    },
    enabled: active && namespace !== '',
    staleTime: 0,
    retry: false,
  })
  const tagsQuery = useQuery({
    queryKey: ['gateway-acr-tags', cluster, namespace, repo],
    queryFn: async () => {
      const body = await fetchJSON<{ tags?: string[] }>(
        `/api/acr/tags?cluster=${encodeURIComponent(cluster)}&namespace=${encodeURIComponent(namespace)}&repo=${encodeURIComponent(repo)}`)
      return body.tags ?? []
    },
    enabled: active && namespace !== '' && repo !== '',
    staleTime: 0,
    retry: false,
  })

  // 焦点外点击 / Esc 收起面板（portal 面板在 root 外，须一并豁免）。
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const registry = nsQuery.data?.registry ?? ''
  const namespaces = nsQuery.data?.configured ? nsQuery.data.namespaces ?? [] : []
  // 未配置、取数失败或无可建议命名空间：静默降级为普通输入框。
  const hasSuggestions = active && registry !== '' && namespaces.length > 0
  const current = parseImageRef(value, registry)
  const currentTag = current && current.namespace === namespace && current.repo === repo ? current.tag : ''

  // 展开时若尚未选级且输入框已是完整引用：回填路径（仓库/tag 随选随取）。
  useEffect(() => {
    if (!open || namespace !== '') return
    const parsed = parseImageRef(value, registry)
    if (parsed) {
      setNamespace(parsed.namespace)
      setRepo(parsed.repo)
    }
  }, [open, registry, value, namespace])

  // 浮层定位：跟随输入框 rect（弹窗_body 滚动/窗口 resize 时重算），
  // 下方放不下翻到上方，maxHeight 取可用空间与 256px 的较小值。
  useLayoutEffect(() => {
    if (!open || !hasSuggestions) {
      setPos(null)
      return
    }
    const compute = () => {
      const rect = inputRef.current?.getBoundingClientRect()
      if (!rect) return
      const below = window.innerHeight - rect.bottom - 8
      const above = rect.top - 8
      const useBelow = below >= 160 || below >= above
      const maxHeight = Math.max(96, Math.min(256, useBelow ? below : above))
      setPos(useBelow
        ? { left: rect.left, width: rect.width, top: rect.bottom + 4, maxHeight }
        : { left: rect.left, width: rect.width, bottom: window.innerHeight - rect.top + 4, maxHeight })
    }
    compute()
    window.addEventListener('scroll', compute, true)
    window.addEventListener('resize', compute)
    return () => {
      window.removeEventListener('scroll', compute, true)
      window.removeEventListener('resize', compute)
    }
  }, [open, hasSuggestions])

  return (
    <div ref={rootRef} className={clsx('relative', className)}>
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => { if (active) setOpen(true) }}
        onClick={() => { if (active) setOpen(true) }}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        aria-expanded={hasSuggestions ? open : undefined}
        spellCheck={false}
        autoComplete="off"
        placeholder={placeholder}
        className={inputClassName ?? clsx(
          INPUT,
          invalid
            ? 'border-red-500/60 focus:border-red-500 focus:ring-red-500'
            : 'border-theme-border focus:border-skyhook-500 focus:ring-skyhook-500',
        )}
      />
      {value !== '' && !disabled && (
        <button
          type="button"
          aria-label="Clear image"
          onClick={() => { onChange(''); setOpen(false) }}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-theme-text-tertiary hover:text-theme-text-primary"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
      {open && hasSuggestions && pos && createPortal(
        <div
          ref={panelRef}
          style={{ position: 'fixed', left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight, zIndex: 130 }}
          className="flex min-w-0 overflow-hidden rounded-md border border-theme-border bg-theme-base shadow-lg"
        >
          <Column
            label="ACR namespace"
            options={namespaces}
            selected={namespace}
            loading={nsQuery.isLoading}
            error={nsQuery.isError}
            emptyText="No namespaces"
            expandable
            onPick={(ns) => {
              // 重点击已选项 = 重试该列下钻取数（error 态不自动重取）。
              if (ns === namespace) {
                if (reposQuery.isError) void reposQuery.refetch()
                return
              }
              setNamespace(ns)
              setRepo('')
            }}
          />
          {/* 恒三栏：未选级的列显示引导空态，不随选择增删列。 */}
          <Column
            label="ACR repository"
            options={namespace !== '' ? reposQuery.data ?? [] : []}
            selected={repo}
            loading={namespace !== '' && reposQuery.isLoading}
            error={namespace !== '' && reposQuery.isError}
            emptyText={namespace !== '' ? 'No repositories' : 'Select a namespace first'}
            expandable
            onPick={(name) => {
              if (name === repo) {
                if (tagsQuery.isError) void tagsQuery.refetch()
                return
              }
              setRepo(name)
            }}
          />
          <Column
            label="ACR tag"
            options={repo !== '' ? tagsQuery.data ?? [] : []}
            selected={currentTag}
            loading={repo !== '' && tagsQuery.isLoading}
            error={repo !== '' && tagsQuery.isError}
            emptyText={repo !== '' ? 'No tags' : 'Select a repository first'}
            onPick={(tag) => {
              onChange(`${registry}/${namespace}/${repo}:${tag}`)
              setOpen(false)
            }}
          />
        </div>,
        document.body,
      )}
    </div>
  )
}