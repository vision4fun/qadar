// 凭据（Opaque Secret）管理面板，全体网关用户可见。
// 分级可见与后端 /api/credentials 一致：值仅超管可见；ops 可增删改但
// 看不到值（编辑时留空即保留原值）；readonly（view）只见凭据名与键名。
// 集群里的 Secret 对象是唯一事实源（无网关镜像表），写入直接落集群，
// 创建 Deployment 表单的 Secret 环境变量引用即取这里的凭据。
// 由 CredentialsAction（Applications 页头部入口）以弹窗承载，
// capabilities 门控在入口组件；radar 仓库零修改。
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Eye, EyeOff, Loader2 } from 'lucide-react'
import { clsx } from 'clsx'
import { ActionConfirmDialog } from '@skyhook-io/k8s-ui'
import { useNamespaces } from '@radar-web/api/client'
import { getBasename } from '@radar-web/api/config'

interface CredentialEntry {
  name: string
  keys: string[]
  data?: Record<string, string>
  creationTimestamp?: string
}

interface CredentialsResponse {
  cluster: string
  namespace: string
  canManage: boolean
  canSeeValues: boolean
  secrets: CredentialEntry[]
}

// 与 GatewayNamespaceQuotas 同一契约：网关管理 API 在 origin 根，
// 不在任何集群 base path 之下 —— 原样 fetch。
async function apiJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', ...init })
  if (!res.ok) throw new Error((await res.text()).trim() || `request failed: ${res.status}`)
  return (await res.json()) as T
}

const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'

const smallButtonClass =
  'shrink-0 rounded-md border border-theme-border px-2.5 py-1 text-xs font-medium text-theme-text-secondary hover:bg-theme-hover disabled:opacity-50'

const primaryButtonClass =
  'shrink-0 rounded-md bg-skyhook-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-skyhook-500 disabled:opacity-50'

// 后端 secretKeyRE 同款：字母/数字/'-'/'_'/'.'。
const KEY_RE = /^[-._a-zA-Z0-9]+$/

interface KvRow { key: string; value: string }

/** 行 → data map：键 trim、值原样（密码可能合法地携带首尾空白）。 */
export function rowsToData(rows: KvRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of rows) if (row.key.trim()) out[row.key.trim()] = row.value
  return out
}

/** 提交前校验：至少一个键、键合法、无重复。返回错误文案或 undefined。 */
export function credentialRowsIssue(name: string, rows: KvRow[], isCreate: boolean): string | undefined {
  if (isCreate && !name.trim()) return 'Enter a credential name.'
  const keys = rows.filter((row) => row.key.trim()).map((row) => row.key.trim())
  if (keys.length === 0) return 'Add at least one key/value entry.'
  for (const key of keys) {
    if (!KEY_RE.test(key)) return `Invalid key "${key}": letters, digits, '-', '_' and '.' only.`
  }
  if (new Set(keys).size !== keys.length) return 'Keys must be unique.'
  return undefined
}

export function GatewayCredentialsPanel({ active, initialNamespace = '' }: {
  active: boolean
  /** 应用页当前选中的命名空间（单选过滤时），与创建 Deployment 表单同一契约：预选但仍可切换。 */
  initialNamespace?: string
}) {
  // 路由器 basename 即本实例的 /c/<name> 前缀。
  const cluster = getBasename().replace(/^\/c\//, '')
  const { data: namespaces, isLoading: nsLoading } = useNamespaces()
  const [picked, setPicked] = useState('')
  const visible = namespaces ?? []
  const preferred = initialNamespace && visible.some((ns) => ns.name === initialNamespace) ? initialNamespace : ''
  const namespace = picked || preferred || visible[0]?.name || ''
  const queryClient = useQueryClient()
  const { data, isLoading, error } = useQuery({
    // 独立 key：凭据管理弹窗与创建表单的 keys-only 查询不得串缓存。
    queryKey: ['gateway-credentials', cluster, namespace],
    queryFn: () => apiJSON<CredentialsResponse>(
      `/api/credentials?cluster=${encodeURIComponent(cluster)}&namespace=${encodeURIComponent(namespace)}`,
    ),
    enabled: active && cluster !== '' && namespace !== '',
  })
  const canManage = data?.canManage === true
  const canSeeValues = data?.canSeeValues === true
  const secrets = data?.secrets ?? []
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<CredentialEntry | null>(null)
  const [confirmDelete, setConfirmDelete] = useState('')
  const [busyDelete, setBusyDelete] = useState('')
  const [listError, setListError] = useState('')

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['gateway-credentials', cluster] })
    // 创建表单的 Secret 引用建议同步刷新。
    void queryClient.invalidateQueries({ queryKey: ['gateway-credential-secrets', cluster] })
  }

  const remove = async (name: string) => {
    setBusyDelete(name)
    setListError('')
    try {
      await apiJSON(`/api/credentials/${encodeURIComponent(name)}?cluster=${encodeURIComponent(cluster)}&namespace=${encodeURIComponent(namespace)}`, { method: 'DELETE' })
      setConfirmDelete('')
      invalidate()
    } catch (e) {
      setListError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyDelete('')
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="block min-w-44">
          <span className="text-xs font-medium text-theme-text-secondary">Namespace</span>
          <select className={clsx(inputClass, 'mt-1')} value={namespace} onChange={(e) => { setPicked(e.target.value); setConfirmDelete(''); setListError('') }} aria-label="Credential namespace">
            {visible.map((ns) => <option key={ns.name} value={ns.name}>{ns.name}</option>)}
          </select>
        </label>
        {canManage && (
          <button type="button" className={primaryButtonClass} onClick={() => setCreating(true)}>Create credential</button>
        )}
      </div>
      <p className="text-xs text-theme-text-tertiary">
        {canManage
          ? 'Credentials are Opaque Secrets in this namespace. Reference them when creating a Deployment to inject environment variables; values never appear in the workload manifest.'
          : 'You can see credential names and the environment keys they inject. Values are visible to super admins only.'}
      </p>
      {nsLoading && <p className="flex items-center gap-2 text-xs text-theme-text-tertiary"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading namespaces…</p>}
      {!nsLoading && visible.length === 0 && <p className="text-xs text-theme-text-tertiary">No namespaces are visible to your identity in this cluster.</p>}
      {isLoading && namespace && <p className="flex items-center gap-2 text-xs text-theme-text-tertiary"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading credentials…</p>}
      {error && <p className="text-xs text-amber-700 dark:text-amber-300">{error instanceof Error ? error.message : String(error)}</p>}
      {listError && <p className="text-xs text-red-600 dark:text-red-400">{listError}</p>}
      {data && secrets.length === 0 && <p className="text-xs text-theme-text-tertiary">No credentials in this namespace yet.</p>}
      {secrets.length > 0 && (
        <ul className="space-y-1.5">
          {secrets.map((entry) => (
            <CredentialRow
              key={entry.name}
              entry={entry}
              canManage={canManage}
              canSeeValues={canSeeValues}
              confirming={confirmDelete === entry.name}
              busy={busyDelete === entry.name}
              onEdit={() => setEditing(entry)}
              onAskDelete={() => setConfirmDelete(entry.name)}
              onCancelDelete={() => setConfirmDelete('')}
              onDelete={() => remove(entry.name)}
            />
          ))}
        </ul>
      )}
      {(creating || editing) && (
        <CredentialDialog
          cluster={cluster}
          namespace={namespace}
          entry={editing}
          canSeeValues={canSeeValues}
          onClose={() => { setCreating(false); setEditing(null) }}
          onSaved={invalidate}
        />
      )}
    </div>
  )
}

function CredentialRow({ entry, canManage, canSeeValues, confirming, busy, onEdit, onAskDelete, onCancelDelete, onDelete }: {
  entry: CredentialEntry
  canManage: boolean
  canSeeValues: boolean
  confirming: boolean
  busy: boolean
  onEdit: () => void
  onAskDelete: () => void
  onCancelDelete: () => void
  onDelete: () => void
}) {
  const [showValues, setShowValues] = useState(false)
  return (
    <li className="rounded-md border border-theme-border bg-theme-surface px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <span className="block truncate font-mono text-sm font-medium text-theme-text-primary">{entry.name}</span>
          <span className="block text-[11px] text-theme-text-tertiary">
            {entry.keys.length} key(s){entry.creationTimestamp ? ` · created ${entry.creationTimestamp.slice(0, 10)}` : ''}
          </span>
        </div>
        {canSeeValues && entry.data && (
          <button type="button" className={smallButtonClass} onClick={() => setShowValues(!showValues)} aria-label={showValues ? `Hide values of ${entry.name}` : `Show values of ${entry.name}`}>
            <span className="flex items-center gap-1">{showValues ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}{showValues ? 'Hide values' : 'Show values'}</span>
          </button>
        )}
        {canManage && <button type="button" className={smallButtonClass} onClick={onEdit}>Edit</button>}
        {canManage && !confirming && <button type="button" className={smallButtonClass} onClick={onAskDelete}>Delete</button>}
        {canManage && confirming && (
          <>
            <button type="button" className={clsx(smallButtonClass, 'border-red-500 text-red-600 dark:text-red-400')} disabled={busy} onClick={onDelete}>
              {busy ? 'Deleting…' : 'Confirm delete'}
            </button>
            <button type="button" className={smallButtonClass} disabled={busy} onClick={onCancelDelete}>Keep</button>
          </>
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {entry.keys.map((key) => (
          <code key={key} className="rounded bg-theme-elevated px-1.5 py-0.5 text-[11px] text-theme-text-secondary">
            {key}{showValues && entry.data ? `=${entry.data[key] ?? ''}` : ''}
          </code>
        ))}
      </div>
    </li>
  )
}

// 创建 / 编辑共用一个对话框：超管编辑时预填值，提交为全量替换（删行即删键）。
// ops 看不到值：既有键预填空白，留空提交即保留原值（后端合并），填新值则替换。
// 值不 trim —— 密码可能合法地携带首尾空白。
function CredentialDialog({ cluster, namespace, entry, canSeeValues, onClose, onSaved }: {
  cluster: string
  namespace: string
  entry: CredentialEntry | null
  canSeeValues: boolean
  onClose: () => void
  onSaved: () => void
}) {
  const isCreate = entry === null
  const [name, setName] = useState(entry?.name ?? '')
  const [rows, setRows] = useState<KvRow[]>(() => {
    const keys = entry ? [...entry.keys].sort() : []
    return keys.length ? keys.map((key) => ({ key, value: entry?.data?.[key] ?? '' })) : [{ key: '', value: '' }]
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const issue = credentialRowsIssue(name, rows, isCreate)
  const setRow = (index: number, patch: Partial<KvRow>) => setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      const data = rowsToData(rows)
      if (isCreate) {
        await apiJSON('/api/credentials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cluster, namespace, name: name.trim(), data }),
        })
      } else {
        await apiJSON(`/api/credentials/${encodeURIComponent(entry!.name)}?cluster=${encodeURIComponent(cluster)}&namespace=${encodeURIComponent(namespace)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data }),
        })
      }
      onSaved()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ActionConfirmDialog
      open
      onClose={onClose}
      onConfirm={busy || issue ? undefined : submit}
      title={isCreate ? 'Create credential' : 'Edit credential'}
      subject={{ kind: 'Secret', namespace, name: isCreate ? name.trim() || '…' : entry!.name }}
      effect={isCreate
        ? 'Creates an Opaque Secret in this namespace. Workloads reference it to inject environment variables; values never appear in manifests.'
        : canSeeValues
          ? 'Replaces the whole key/value map — removing a row removes the key from the Secret. Running Pods keep their injected values until restarted.'
          : 'Values are hidden from your role: leave a value blank to keep it unchanged. Removing a row deletes the key. Running Pods keep their injected values until restarted.'}
      confirmLabel={isCreate ? 'Create' : 'Save'}
      incompleteReason={busy ? 'Saving…' : issue}
    >
      <div className="space-y-4">
        {isCreate && (
          <label className="block text-xs text-theme-text-secondary">
            Name
            <input
              className={clsx(inputClass, 'mt-1')}
              value={name}
              placeholder="db-creds"
              aria-label="Credential name"
              spellCheck={false}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        )}
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-theme-text-primary">Environment keys</h3>
          {rows.map((row, index) => (
            <div key={index} className="flex items-center gap-2">
              <input
                className={inputClass}
                value={row.key}
                placeholder="Key (e.g. password)"
                aria-label={`Key ${index + 1}`}
                spellCheck={false}
                onChange={(e) => setRow(index, { key: e.target.value })}
              />
              <input
                className={inputClass}
                value={row.value}
                placeholder={!isCreate && !canSeeValues ? 'Blank keeps current value' : 'Value'}
                aria-label={`Value ${index + 1}`}
                spellCheck={false}
                onChange={(e) => setRow(index, { value: e.target.value })}
              />
              <button type="button" className={smallButtonClass} aria-label={`Remove entry ${index + 1}`} onClick={() => setRows(rows.filter((_, i) => i !== index))}>
                Remove
              </button>
            </div>
          ))}
          <button type="button" className={smallButtonClass} onClick={() => setRows([...rows, { key: '', value: '' }])}>Add entry</button>
        </div>
        {error && <p className="text-xs text-red-500">{error}</p>}
      </div>
    </ActionConfirmDialog>
  )
}