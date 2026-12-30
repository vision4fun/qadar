import { useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Pencil, Plus, SlidersHorizontal, Trash2 } from 'lucide-react'
import { clsx } from 'clsx'
import { ChildParamFields, GatewayChildParams, useChildParamCatalog } from './GatewayChildParams'

interface GatewayCluster {
  name: string
  url?: string
  ready: boolean
  removing?: boolean
  unavailable?: boolean
  context?: string
  prometheusUrl?: string
  prometheusAuth?: boolean
  prometheusUseGlobalAK?: boolean
  prometheusSingleCluster?: boolean
  prometheusClusterLabel?: string
  production?: boolean
  confirmPolicy?: string
  opsPsaExempt?: boolean
}

// 首启空态的一键授权入口：ROS 预填页只创建 RAM 用户与最小权限策略，
// AK/SK 仍需在 RAM 控制台生成后配置到网关环境变量（与 /clusters 页同款链接）。
const ROS_RAM_SETUP_URL =
  'https://ros.console.aliyun.com/cn-hangzhou/stacks/create?templateType=url&templateUrl=https%3A%2F%2Fraw.githubusercontent.com%2Fvision4fun%2Fqadar%2Frefs%2Fheads%2Fmain%2Fdocs%2Fradar-ram-v2.ros.json&step=1&stackNamePrefix=radar-ram&disableRollback=false'

// The gateway serves its management API at the origin root — outside every
// cluster's base path — so these fetches deliberately bypass apiFetch's
// cluster-scoped apiBase (same contract as GatewayClusterSwitcher).
async function fetchClusters(managed: boolean): Promise<GatewayCluster[]> {
  const res = await fetch(managed ? '/api/clusters?managed=1' : '/api/clusters', { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`gateway clusters: ${res.status}`)
  const data: unknown = await res.json()
  if (!Array.isArray(data)) throw new Error('gateway clusters: unexpected response shape')
  return data as GatewayCluster[]
}

async function addCluster(input: {
  name: string; kubeconfig: string; context: string
  prometheusUrl?: string; prometheusHeader?: string; prometheusUseGlobalAK?: boolean
  prometheusSingleCluster?: boolean; prometheusClusterLabel?: string
  production?: boolean; confirmPolicy?: string
  opsPsaExempt?: boolean
  params?: Record<string, string>
}): Promise<void> {
  const res = await fetch('/api/clusters', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error((await res.text()).trim() || `add failed: ${res.status}`)
}

// PATCH keeps omitted fields; an explicit empty string clears one. The
// stored kubeconfig and header are write-only credentials — never echoed
// back — so they can only be overwritten wholesale, never read or partially
// edited. The kubeconfig is required: an empty value keeps it, never clears.
async function updateCluster(name: string, input: {
  kubeconfig?: string
  prometheusUrl: string; prometheusHeader?: string; prometheusUseGlobalAK?: boolean
  prometheusSingleCluster?: boolean; prometheusClusterLabel?: string
  production?: boolean; confirmPolicy?: string
  opsPsaExempt?: boolean
}): Promise<void> {
  const res = await fetch(`/api/clusters/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error((await res.text()).trim() || `update failed: ${res.status}`)
}

async function removeCluster(name: string): Promise<{ rbacCleanupIncomplete?: boolean }> {
  let res = await fetch(`/api/clusters/${encodeURIComponent(name)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { Prefer: 'respond-async' },
  })
  if (res.status === 202) {
    const receipt = res.headers.get('Location')
    if (!receipt) throw new Error('Removal status unavailable. Refresh the cluster list.')
    do {
      await new Promise(resolve => setTimeout(resolve, 1000))
      res = await fetch(receipt, { credentials: 'same-origin' })
    } while (res.status === 202)
  }
  if (!res.ok) throw new Error((await res.text()).trim() || `remove failed: ${res.status}`)
  return res.json()
}

export interface GatewayAdminMe {
  username: string
  admin: boolean
}

// useGatewayAdminMe answers "is the signed-in user a gateway super admin?"
// from the gateway root API. Non-admins (and standalone Radar, where the
// endpoint 404s) get admin:false so the Multi-Cluster tab stays hidden.
export function useGatewayAdminMeQuery(enabled: boolean) {
  return useQuery({
    queryKey: ['gateway-admin-me'],
    queryFn: async (): Promise<GatewayAdminMe> => {
      const res = await fetch('/api/admins/me', { credentials: 'same-origin' })
      if (!res.ok) return { username: '', admin: false }
      return (await res.json()) as GatewayAdminMe
    },
    enabled,
    staleTime: 60_000,
  })
}

export function useGatewayAdminMe(enabled: boolean) {
  return useGatewayAdminMeQuery(enabled).data
}

const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'

// Auth mode picker shared by the adopt form and the per-cluster edit panel.
type PrometheusAuthMode = 'custom' | 'aliyun' | 'global'

// 独立 AK/SK 仍在浏览器编码；全局模式只提交一个选择，不提交密钥。
function AuthModeSelect({ value, onChange }: { value: PrometheusAuthMode; onChange: (m: PrometheusAuthMode) => void }) {
  return (
    <select
      className={inputClass}
      value={value}
      onChange={e => onChange(e.target.value as PrometheusAuthMode)}
      aria-label="Authentication mode"
    >
      <option value="custom">Custom header</option>
      <option value="aliyun">Aliyun AccessKey (AK/SK)</option>
      <option value="global">Global Aliyun AccessKey</option>
    </select>
  )
}

// Aliyun's Prometheus-compatible endpoints accept standard Basic auth with
// the AccessKey pair as user:password. UTF-8 encode before base64 so non-ASCII
// secrets survive btoa.
function aliyunBasicHeader(ak: string, sk: string): string {
  const bytes = new TextEncoder().encode(`${ak}:${sk}`)
  let bin = ''
  bytes.forEach(b => { bin += String.fromCharCode(b) })
  return 'Basic ' + btoa(bin)
}

// Operator trust assertions about the metrics backend, shared by the adopt
// form and the edit panel. The two are mutually exclusive: single-cluster
// trust ON disables the label input. Both replace automatic identity
// matching, and the gateway clears them when the Prometheus URL or
// credential changes — re-assert after a backend change.
function PrometheusScopeFields({ single, label, onSingleChange, onLabelChange }: {
  single: boolean; label: string
  onSingleChange: (v: boolean) => void; onLabelChange: (v: string) => void
}) {
  return (
    <div className="space-y-2">
      <label className="flex cursor-pointer items-start gap-1.5">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={single}
          onChange={e => onSingleChange(e.target.checked)}
        />
        <span className="min-w-0">
          <span className="block text-xs text-theme-text-secondary">Trust single-cluster backend</span>
          <span className="mt-0.5 block text-[11px] text-theme-text-tertiary">
            Assert this Prometheus backend only stores metrics for this cluster. Replaces automatic identity matching.
          </span>
        </span>
      </label>
      <label className="block">
        <span className="mb-1 block text-xs text-theme-text-secondary">Cluster label (key=value)</span>
        <input
          className={clsx(inputClass, single && 'opacity-50')}
          value={label}
          disabled={single}
          onChange={e => onLabelChange(e.target.value)}
          placeholder="cluster=production"
          spellCheck={false}
        />
      </label>
      <p className="text-[11px] text-theme-text-tertiary">
        Only one of the two applies. Changing the Prometheus URL or credential clears these assertions — re-assert them after a backend change.
      </p>
    </div>
  )
}

// Auto-discovery switch, styled like the upstream settings ConfigToggle.
// ON (the default) hides the whole manual connection form; OFF reveals it.
// `control` slots an inline field (e.g. the confirmation policy select) into
// the row, left of the toggle. DOM order keeps the toggle as the label's
// implicit control (text clicks still flip it); flex order places the slot
// visually before the toggle.
function AutoDiscoverSwitch({ value, onChange, description, label = 'Auto-discover Prometheus', control }: {
  value: boolean; onChange: (v: boolean) => void; description?: string; label?: string
  control?: ReactNode
}) {
  return (
    <label className={clsx('flex cursor-pointer justify-between gap-3 py-1', control ? 'items-center' : 'items-start')}>
      <span className="min-w-0">
        <span className="block text-sm text-theme-text-primary">{label}</span>
        {description && <span className="mt-0.5 block text-xs text-theme-text-tertiary">{description}</span>}
      </span>
      {control && <span className="order-1 ml-auto min-w-0 shrink">{control}</span>}
      <button
        type="button"
        role="switch"
        aria-checked={value}
        aria-label={label}
        onClick={() => onChange(!value)}
        className={clsx(
          'relative w-9 h-5 shrink-0 rounded-full transition-colors',
          control && 'order-2',
          value ? 'bg-skyhook-600' : 'bg-theme-elevated border border-theme-border',
        )}
      >
        <span
          className={clsx(
            'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform shadow-sm',
            value && 'translate-x-4',
          )}
        />
      </button>
    </label>
  )
}

/**
 * Settings → Multi-Cluster: adopt and release clusters on the gateway that
 * fronts this instance (capabilities.multiClusterGateway). Adopting persists
 * the kubeconfig in the gateway's PostgreSQL store and spawns a dedicated
 * Radar child; removing destroys the child and its stored history. The
 * gateway session covers every cluster, so no per-cluster login exists.
 */
export function GatewayClustersSettings({ active }: { active: boolean }) {
  const queryClient = useQueryClient()
  const { data: clusters, isLoading, error } = useQuery({
    queryKey: ['gateway-managed-clusters'],
    queryFn: () => fetchClusters(true),
    refetchInterval: active ? 5_000 : false,
  })

  const [name, setName] = useState('')
  const [kubeconfig, setKubeconfig] = useState('')
  const [context, setContext] = useState('')
  const [promAuto, setPromAuto] = useState(true)
  const [promUrl, setPromUrl] = useState('')
  const [promMode, setPromMode] = useState<PrometheusAuthMode>('custom')
  const [promHeader, setPromHeader] = useState('')
  const [promAK, setPromAK] = useState('')
  const [promSK, setPromSK] = useState('')
  const [adoptSingleCluster, setAdoptSingleCluster] = useState(false)
  const [adoptClusterLabel, setAdoptClusterLabel] = useState('')
  // One-step adoption: production protection and whitelisted launch
  // parameters ride the same POST — the child starts configured, no
  // post-adopt restart. Parameter inputs render from the server catalog.
  const [adoptProduction, setAdoptProduction] = useState(false)
  const [adoptPolicy, setAdoptPolicy] = useState<'confirm' | 'dual'>('confirm')
  // Positive "gate on" view of the backend's fail-closed opsPsaExempt flag:
  // new clusters keep the PodSecurity gate enforced unless opted out.
  const [adoptOpsPsaGate, setAdoptOpsPsaGate] = useState(true)
  const [adoptParams, setAdoptParams] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  // Adopt form stays collapsed until the operator clicks "Adopt cluster";
  // a successful adopt collapses it again (fields reset in handleAdd).
  const [adopting, setAdopting] = useState(false)
  const { data: paramCatalog } = useChildParamCatalog(adopting)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [removeError, setRemoveError] = useState('')
  const [removeWarning, setRemoveWarning] = useState('')

  // Per-cluster connection edit: auto-discovery is the default; a stored URL
  // opens the panel in manual mode. Only the URL prefills — the kubeconfig
  // and Prometheus credential are write-only, so their inputs start empty
  // ("keep"); a pasted kubeconfig replaces the stored one wholesale.
  const [editing, setEditing] = useState<string | null>(null)
  const [editKubeconfig, setEditKubeconfig] = useState('')
  const [editAuto, setEditAuto] = useState(true)
  const [editUrl, setEditUrl] = useState('')
  const [editMode, setEditMode] = useState<PrometheusAuthMode>('custom')
  const [editHeader, setEditHeader] = useState('')
  const [editAK, setEditAK] = useState('')
  const [editSK, setEditSK] = useState('')
  const [editClearAuth, setEditClearAuth] = useState(false)
  const [editSingleCluster, setEditSingleCluster] = useState(false)
  const [editClusterLabel, setEditClusterLabel] = useState('')
  const [editProduction, setEditProduction] = useState(false)
  const [editPolicy, setEditPolicy] = useState<'' | 'confirm' | 'dual'>('')
  const [editOpsPsaGate, setEditOpsPsaGate] = useState(true)
  const [editError, setEditError] = useState('')

  // Per-cluster launch-parameter editor (GatewayChildParams); mutually
  // exclusive with the metrics edit panel and the remove confirmation.
  // (Node label management lives on the Nodes page: the detail action bar
  // beside Cordon and the bulk bar beside Delete.)
  const [paramEditing, setParamEditing] = useState<string | null>(null)

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['gateway-managed-clusters'] })
    void queryClient.invalidateQueries({ queryKey: ['gateway-clusters'] })
  }

  const handleAdd = async () => {
    setFormError('')
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name.trim())) {
      setFormError('Name must be lowercase letters, digits and dashes (it becomes the /c/<name>/ URL).')
      return
    }
    if (!kubeconfig.trim()) {
      setFormError('Paste the kubeconfig for this cluster.')
      return
    }
    const url = promAuto ? '' : promUrl.trim()
    const ak = promAK.trim()
    const sk = promSK.trim()
    if (!promAuto && !url) {
      setFormError('Enter a Prometheus URL, or switch auto-discovery back on.')
      return
    }
    if (!promAuto && promMode === 'aliyun' && (!ak || !sk)) {
      setFormError('Enter both AccessKey ID and AccessKey Secret.')
      return
    }
    // The AK/SK → Basic derivation happens here, in the browser; the API
    // only ever receives the finished header value.
    const useGlobal = !promAuto && promMode === 'global'
    const header = promAuto || useGlobal ? '' : promMode === 'aliyun' ? aliyunBasicHeader(ak, sk) : promHeader.trim()
    // Trust assertions ride along only when set — the default (automatic
    // matching) keeps the minimal POST payload.
    const scope = !promAuto && (adoptSingleCluster || adoptClusterLabel.trim())
      ? { prometheusSingleCluster: adoptSingleCluster, prometheusClusterLabel: adoptSingleCluster ? '' : adoptClusterLabel.trim() }
      : {}
    setBusy(true)
    try {
      await addCluster({
        name: name.trim(), kubeconfig, context: context.trim(),
        prometheusUrl: url, prometheusHeader: header,
        ...(useGlobal ? { prometheusUseGlobalAK: true } : {}),
        ...scope,
        production: adoptProduction,
        confirmPolicy: adoptProduction ? adoptPolicy : '',
        opsPsaExempt: !adoptOpsPsaGate,
        params: adoptParams,
      })
      setName(''); setKubeconfig(''); setContext(''); setPromAuto(true); setPromUrl(''); setPromMode('custom'); setPromHeader(''); setPromAK(''); setPromSK('')
      setAdoptSingleCluster(false); setAdoptClusterLabel('')
      setAdoptProduction(false); setAdoptPolicy('confirm'); setAdoptParams({})
      setAdoptOpsPsaGate(true)
      setAdopting(false)
      refresh()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const startEdit = (c: GatewayCluster) => {
    setEditing(c.name)
    setParamEditing(null)
    setEditKubeconfig('')
    setEditAuto(!c.prometheusUrl)
    setEditUrl(c.prometheusUrl ?? '')
    setEditMode(c.prometheusUseGlobalAK ? 'global' : 'custom')
    setEditHeader('')
    setEditAK('')
    setEditSK('')
    setEditClearAuth(false)
    setEditSingleCluster(!!c.prometheusSingleCluster)
    setEditClusterLabel(c.prometheusClusterLabel ?? '')
    setEditProduction(!!c.production)
    setEditOpsPsaGate(!c.opsPsaExempt)
    // Production always carries protection: legacy records with an empty
    // policy prefill the confirm default, never "direct writes".
    setEditPolicy(c.production ? ((c.confirmPolicy as '' | 'confirm' | 'dual') || 'confirm') : '')
    setEditError('')
    setConfirming(null)
  }

  const handleEditSave = async (clusterName: string) => {
    setEditError('')
    // Paste-to-replace kubeconfig: a non-empty paste rides the PATCH and
    // overwrites the stored credential; empty keeps it (never echoed back).
    const kubeconfig = editKubeconfig.trim()
    const kc = kubeconfig ? { kubeconfig } : {}
    // Write protection rides along only when it actually changed, so a
    // pure Prometheus edit keeps its minimal PATCH payload. Turning
    // production off always clears the policy (the backend does too).
    const current = clusters?.find(x => x.name === clusterName)
    const wantPolicy = editProduction ? editPolicy || 'confirm' : ''
    const protectionChanged = editProduction !== !!current?.production || wantPolicy !== (current?.confirmPolicy ?? '')
    const protection = protectionChanged ? { production: editProduction, confirmPolicy: wantPolicy } : {}
    // The ops PodSecurity gate rides along only when changed (minimal PATCH).
    // The UI holds the positive "gate on" view; the API stores the exemption.
    const wantExempt = !editOpsPsaGate
    const gateChanged = wantExempt !== !!current?.opsPsaExempt
    const gate = gateChanged ? { opsPsaExempt: wantExempt } : {}
    // Trust assertions ride along only when changed, same minimal-PATCH
    // contract as protection. Switching back to auto-discovery never sends
    // them — the backend clears assertions with the URL/credential change.
    const wantSingle = editSingleCluster
    const wantLabel = wantSingle ? '' : editClusterLabel.trim()
    const scopeChanged = wantSingle !== !!current?.prometheusSingleCluster || wantLabel !== (current?.prometheusClusterLabel ?? '')
    const scope = scopeChanged ? { prometheusSingleCluster: wantSingle, prometheusClusterLabel: wantLabel } : {}
    // Switch back on = return to auto-discovery: clear URL and credential.
    if (editAuto) {
      setBusy(true)
      try {
        await updateCluster(clusterName, { prometheusUrl: '', prometheusHeader: '', ...kc, ...protection, ...gate })
        setEditing(null)
        refresh()
      } catch (e) {
        setEditError(e instanceof Error ? e.message : String(e))
      } finally {
        setBusy(false)
      }
      return
    }
    const url = editUrl.trim()
    const ak = editAK.trim()
    const sk = editSK.trim()
    if (!url) {
      setEditError('Enter a Prometheus URL, or switch auto-discovery back on.')
      return
    }
    if (editMode === 'aliyun' && ((ak && !sk) || (!ak && sk))) {
      setEditError('Enter both AccessKey ID and AccessKey Secret, or leave both empty.')
      return
    }
    // Overwrite wholesale or keep: a typed pair/header replaces the stored
    // credential, empty inputs keep it, the checkbox clears it.
    const useGlobal = editMode === 'global'
    const replacement = editMode === 'aliyun' ? (ak && sk ? aliyunBasicHeader(ak, sk) : '') : editHeader.trim()
    const auth = useGlobal
      ? (current?.prometheusUseGlobalAK ? {} : { prometheusUseGlobalAK: true, prometheusHeader: '' })
      : {
          ...(current?.prometheusUseGlobalAK ? { prometheusUseGlobalAK: false } : {}),
          ...(editClearAuth ? { prometheusHeader: '' } : replacement ? { prometheusHeader: replacement } : {}),
        }
    setBusy(true)
    try {
      await updateCluster(clusterName, {
        prometheusUrl: url,
        ...auth,
        ...scope,
        ...kc,
        ...protection,
        ...gate,
      })
      setEditing(null)
      refresh()
    } catch (e) {
      setEditError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const handleRemove = async (clusterName: string) => {
    setRemoveError('')
    setConfirming(null)
    setRemoving(clusterName)
    try {
      const result = await removeCluster(clusterName)
      if (result.rbacCleanupIncomplete) setRemoveWarning(clusterName)
      // 保留有警告的页面，避免自动跳转吞掉提示。用户仍可从页首进入网关管理。
      const current = window.location.pathname.match(/^\/c\/([^/]+)\//)?.[1]
      if (current === clusterName && !result.rbacCleanupIncomplete) {
        const remaining = await fetchClusters(false).catch(() => [] as GatewayCluster[])
        window.location.assign(remaining[0]?.url ?? '/')
      }
    } catch (e) {
      setRemoveError(e instanceof Error ? e.message : String(e))
    } finally {
      refresh()
      setRemoving(null)
    }
  }

  return (
    <div className="space-y-5">
      {/* Managed clusters */}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-theme-text-tertiary">Managed clusters</h4>
          <a href="/clusters" className="text-xs text-accent-text hover:underline">Gateway cluster management</a>
        </div>
        {error && (
          <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
            Can't reach the gateway's cluster list. Sign in again if your session expired.
          </p>
        )}
        {isLoading && !clusters && (
          <p className="mt-2 flex items-center gap-2 text-sm text-theme-text-secondary"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</p>
        )}
        {clusters && clusters.length === 0 && (
          <div className="mt-2 space-y-1">
            <p className="text-sm text-theme-text-secondary">No clusters yet — adopt one below.</p>
            <p className="text-xs text-theme-text-tertiary">
              First time here? Create the RAM user and least-privilege policies for the global Aliyun AccessKey in one click, then generate its AK/SK in the RAM console and set the gateway environment variables.{' '}
              <a href={ROS_RAM_SETUP_URL} target="_blank" rel="noreferrer" className="text-accent-text hover:underline">Create the Radar RAM user via ROS</a>
            </p>
          </div>
        )}
        {removeWarning && (
          <p role="status" className="mt-2 text-xs text-amber-700 dark:text-amber-300">
            {removeWarning}: <span>Unmanaged, but not all in-cluster permissions could be cleaned up.</span>
          </p>
        )}
        {removeError && <p role="alert" className="mt-2 text-xs text-red-600 dark:text-red-400">{removeError}</p>}
        <ul className="mt-2 space-y-1.5">
          {(clusters ?? []).map(c => (
            <li key={c.name} className="rounded-md border border-theme-border bg-theme-elevated px-3 py-2">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    className={clsx('h-2 w-2 shrink-0 rounded-full', c.ready ? 'bg-emerald-500' : 'bg-amber-500')}
                    title={c.removing ? 'cleanup pending' : c.unavailable ? 'unavailable' : c.ready ? 'ready' : 'starting'}
                  />
                  <div className="min-w-0">
                    {c.url ? (
                      <a href={c.url} className="block truncate text-sm font-medium text-theme-text-primary hover:text-accent-text">{c.name}</a>
                    ) : (
                      <span className="block truncate text-sm font-medium text-theme-text-primary">{c.name}</span>
                    )}
                    <span className="block truncate text-[11px] text-theme-text-tertiary">
                      {c.removing ? 'Cleanup pending · retry removal' : c.unavailable ? 'Instance unavailable' : (c.context ? `context: ${c.context}` : c.url)}
                      {!c.unavailable && !c.ready && ' · starting…'}
                      {c.prometheusUrl ? ` · metrics: ${c.prometheusUrl}` : ' · metrics: auto'}
                      {c.prometheusSingleCluster ? ' · single-cluster trust' : c.prometheusClusterLabel ? ` · cluster label: ${c.prometheusClusterLabel}` : ''}
                      {c.production && ` · production cluster${c.confirmPolicy === 'dual' ? ' · dual approval' : ' · self confirmation'}`}
                    </span>
                  </div>
                </div>
                {removing === c.name ? (
                  <span role="status" className="flex shrink-0 items-center gap-2 text-xs text-theme-text-secondary">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> <span>Removing…</span>
                  </span>
                ) : confirming === c.name ? (
                  <span className="flex shrink-0 items-center gap-2 text-xs">
                    <span className="text-theme-text-secondary">{c.removing ? 'Retry cleanup?' : 'Stop instance & delete history?'}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleRemove(c.name)}
                      className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-500 disabled:opacity-50"
                    >{c.removing ? 'Retry removal' : 'Remove'}</button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirming(null)}
                      className="rounded border border-theme-border px-2 py-1 text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
                    >Cancel</button>
                  </span>
                ) : (
                  <span className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      disabled={busy || c.unavailable}
                      onClick={() => startEdit(c)}
                      aria-label={`Edit metrics connection for ${c.name}`}
                      title="Prometheus connection"
                      className="rounded p-1.5 text-theme-text-tertiary hover:bg-theme-surface hover:text-theme-text-primary disabled:opacity-50"
                    ><Pencil className="h-4 w-4" /></button>
                    <button
                      type="button"
                      disabled={busy || c.unavailable}
                      onClick={() => { setParamEditing(paramEditing === c.name ? null : c.name); setEditing(null); setConfirming(null) }}
                      aria-label={`Edit launch parameters for ${c.name}`}
                      title="Launch parameters"
                      className="rounded p-1.5 text-theme-text-tertiary hover:bg-theme-surface hover:text-theme-text-primary disabled:opacity-50"
                    ><SlidersHorizontal className="h-4 w-4" /></button>
                    <button
                      type="button"
                      disabled={busy || removing !== null}
                      onClick={() => { setConfirming(c.name); setRemoveError(''); setEditing(null); setParamEditing(null) }}
                      aria-label={c.removing ? `Retry removal of ${c.name}` : `Remove ${c.name}`}
                      className="rounded p-1.5 text-theme-text-tertiary hover:bg-theme-surface hover:text-red-500 disabled:opacity-50"
                    ><Trash2 className="h-4 w-4" /></button>
                  </span>
                )}
              </div>
              {!c.unavailable && editing === c.name && (
                <div className="mt-2 space-y-2 border-t border-theme-border-subtle pt-2">
                  {/* Write protection comes first: production switch + policy,
                      then the Prometheus connection below the divider. */}
                  <div>
                    <AutoDiscoverSwitch
                      label="Production cluster"
                      value={editProduction}
                      onChange={v => { setEditProduction(v); setEditPolicy(v ? editPolicy || 'confirm' : '') }}
                      description="Guard writes to this cluster with an extra confirmation step. Applies without restarting the instance."
                      control={editProduction ? (
                        <select
                          className={inputClass}
                          value={editPolicy}
                          onChange={e => setEditPolicy(e.target.value as 'confirm' | 'dual')}
                          aria-label="Confirmation policy"
                        >
                          <option value="confirm">Second confirmation — the operator confirms before applying</option>
                          <option value="dual">Dual approval — a second authorized operator must approve</option>
                        </select>
                      ) : undefined}
                    />
                  </div>
                  <div>
                    <AutoDiscoverSwitch
                      label="Require PodSecurity for ops"
                      value={editOpsPsaGate}
                      onChange={setEditOpsPsaGate}
                      description={editOpsPsaGate
                        ? 'Ops grants only land in namespaces enforcing PodSecurity baseline or restricted; unprotected namespaces fall back to read-only'
                        : 'Ops grants land in any namespace without PodSecurity protection, so ops users can create privileged pods and reach node root — relax this only on trusted test clusters'}
                    />
                  </div>
                  <div className="border-t border-theme-border-subtle" />
                  {/* Write-only credential: nothing prefills. A paste replaces
                      the stored kubeconfig wholesale; empty keeps it. */}
                  <label className="block">
                    <span className="mb-1 block text-xs text-theme-text-secondary">Kubeconfig (paste to replace — leave empty to keep)</span>
                    <textarea
                      className={clsx(inputClass, 'h-28 resize-y font-mono text-xs leading-relaxed')}
                      value={editKubeconfig}
                      onChange={e => setEditKubeconfig(e.target.value)}
                      placeholder={'apiVersion: v1\nkind: Config\nclusters: …'}
                      spellCheck={false}
                    />
                  </label>
                  <div className="border-t border-theme-border-subtle" />
                  <AutoDiscoverSwitch
                    value={editAuto}
                    onChange={setEditAuto}
                    description="Saving restarts this cluster's instance."
                  />
                  {!editAuto && (
                    <>
                      <label className="block">
                        <span className="mb-1 block text-xs text-theme-text-secondary">Prometheus URL</span>
                        <input
                          className={inputClass}
                          value={editUrl}
                          onChange={e => setEditUrl(e.target.value)}
                          placeholder="http://prometheus-server.monitoring:80"
                          spellCheck={false}
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-xs text-theme-text-secondary">Authentication mode</span>
                        <AuthModeSelect value={editMode} onChange={setEditMode} />
                      </label>
                      {editMode === 'global' ? (
                        <p className="text-xs text-theme-text-secondary">Uses the gateway startup credential. An official Aliyun Prometheus HTTPS API URL is required.</p>
                      ) : editMode === 'aliyun' ? (
                        <div className="grid gap-3 sm:grid-cols-2">
                          <label className="block">
                            <span className="mb-1 block text-xs text-theme-text-secondary">AccessKey ID</span>
                            <input
                              className={inputClass}
                              value={editAK}
                              onChange={e => setEditAK(e.target.value)}
                              placeholder="LTAI…"
                              spellCheck={false}
                              autoComplete="off"
                            />
                          </label>
                          <label className="block">
                            <span className="mb-1 block text-xs text-theme-text-secondary">
                              AccessKey Secret {c.prometheusAuth && !c.prometheusUseGlobalAK && '(a credential is stored — leave empty to keep it)'}
                            </span>
                            <input
                              className={inputClass}
                              value={editSK}
                              onChange={e => setEditSK(e.target.value)}
                              placeholder="AccessKey Secret"
                              spellCheck={false}
                              type="password"
                              autoComplete="new-password"
                            />
                          </label>
                        </div>
                      ) : (
                        <label className="block">
                          <span className="mb-1 block text-xs text-theme-text-secondary">
                            Authorization header value {c.prometheusAuth && !c.prometheusUseGlobalAK && '(a credential is stored — leave empty to keep it)'}
                          </span>
                          <input
                            className={inputClass}
                            value={editHeader}
                            onChange={e => setEditHeader(e.target.value)}
                            placeholder="Basic dXNlcjpwYXNz… or Bearer <token>"
                            spellCheck={false}
                            type="password"
                            autoComplete="new-password"
                          />
                        </label>
                      )}
                      {editMode !== 'global' && c.prometheusAuth && !c.prometheusUseGlobalAK && (
                        <label className="flex items-center gap-1.5 text-xs text-theme-text-secondary">
                          <input
                            type="checkbox"
                            checked={editClearAuth}
                            onChange={e => setEditClearAuth(e.target.checked)}
                          />
                          Clear the stored credential
                        </label>
                      )}
                      <PrometheusScopeFields
                        single={editSingleCluster}
                        label={editClusterLabel}
                        onSingleChange={setEditSingleCluster}
                        onLabelChange={setEditClusterLabel}
                      />
                    </>
                  )}
                  {editError && <p className="text-xs text-red-600 dark:text-red-400">{editError}</p>}
                  <span className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleEditSave(c.name)}
                      className="flex items-center gap-1.5 rounded-md bg-skyhook-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-skyhook-500 disabled:opacity-50"
                    >
                      {busy && <Loader2 className="h-3 w-3 animate-spin" />}
                      Save & restart
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setEditing(null)}
                      className="rounded border border-theme-border px-2.5 py-1 text-xs text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
                    >Cancel</button>
                  </span>
                </div>
              )}
              {!c.unavailable && paramEditing === c.name && <GatewayChildParams cluster={c.name} />}
            </li>
          ))}
        </ul>
      </div>

      {/* Adopt a cluster */}
      <div className="border-t border-theme-border-subtle pt-4">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-theme-text-tertiary">Adopt a cluster</h4>
        <p className="mt-1 text-xs text-theme-text-tertiary">
          Paste a kubeconfig and give the cluster a name. The gateway stores it in PostgreSQL, starts a dedicated
          Radar instance at /c/&lt;name&gt;/ and shares your login with it. Permissions stay governed by each
          cluster's own RBAC.
        </p>
        <div className="mt-3 space-y-3">
          {!adopting ? (
            <button
              type="button"
              onClick={() => { setAdopting(true); setFormError('') }}
              className="flex items-center gap-1.5 rounded-md bg-skyhook-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-skyhook-500"
            >
              <Plus className="h-3.5 w-3.5" />
              Adopt cluster
            </button>
          ) : (
          <>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs text-theme-text-secondary">Cluster name</span>
              <input
                className={inputClass}
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="prod-eu"
                spellCheck={false}
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs text-theme-text-secondary">Context (optional — defaults to current-context)</span>
              <input
                className={inputClass}
                value={context}
                onChange={e => setContext(e.target.value)}
                placeholder="my-context"
                spellCheck={false}
              />
            </label>
          </div>
          <label className="block">
            <span className="mb-1 block text-xs text-theme-text-secondary">Kubeconfig</span>
            <textarea
              className={clsx(inputClass, 'h-40 resize-y font-mono text-xs leading-relaxed')}
              value={kubeconfig}
              onChange={e => setKubeconfig(e.target.value)}
              placeholder={'apiVersion: v1\nkind: Config\nclusters: …'}
              spellCheck={false}
            />
          </label>
          {/* One-step protection: same switch + policy contract as the edit
              panel, applied at adoption instead of a follow-up PATCH. */}
          <AutoDiscoverSwitch
            label="Production cluster"
            value={adoptProduction}
            onChange={v => setAdoptProduction(v)}
            description="Guard writes to this cluster with an extra confirmation step."
            control={adoptProduction ? (
              <select
                className={inputClass}
                value={adoptPolicy}
                onChange={e => setAdoptPolicy(e.target.value as 'confirm' | 'dual')}
                aria-label="Adopt confirmation policy"
              >
                <option value="confirm">Second confirmation — the operator confirms before applying</option>
                <option value="dual">Dual approval — a second authorized operator must approve</option>
              </select>
            ) : undefined}
          />
          <AutoDiscoverSwitch
            label="Require PodSecurity for ops"
            value={adoptOpsPsaGate}
            onChange={setAdoptOpsPsaGate}
            description={adoptOpsPsaGate
              ? 'Ops grants only land in namespaces enforcing PodSecurity baseline or restricted; unprotected namespaces fall back to read-only'
              : 'Ops grants land in any namespace without PodSecurity protection, so ops users can create privileged pods and reach node root — relax this only on trusted test clusters'}
          />
          <AutoDiscoverSwitch
            value={promAuto}
            onChange={setPromAuto}
            description="Turn off to configure a remote or authenticated Prometheus endpoint."
          />
          {!promAuto && (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-xs text-theme-text-secondary">Prometheus URL</span>
                  <input
                    className={inputClass}
                    value={promUrl}
                    onChange={e => setPromUrl(e.target.value)}
                    placeholder="http://prometheus-server.monitoring:80"
                    spellCheck={false}
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-theme-text-secondary">Authentication mode</span>
                  <AuthModeSelect value={promMode} onChange={setPromMode} />
                </label>
              </div>
              {promMode === 'global' ? (
                <p className="text-xs text-theme-text-secondary">Uses the gateway startup credential. An official Aliyun Prometheus HTTPS API URL is required.</p>
              ) : promMode === 'aliyun' ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block text-xs text-theme-text-secondary">AccessKey ID</span>
                    <input
                      className={inputClass}
                      value={promAK}
                      onChange={e => setPromAK(e.target.value)}
                      placeholder="LTAI…"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs text-theme-text-secondary">AccessKey Secret</span>
                    <input
                      className={inputClass}
                      value={promSK}
                      onChange={e => setPromSK(e.target.value)}
                      placeholder="AccessKey Secret"
                      spellCheck={false}
                      type="password"
                      autoComplete="new-password"
                    />
                  </label>
                </div>
              ) : (
                <label className="block">
                  <span className="mb-1 block text-xs text-theme-text-secondary">Authorization header value (optional)</span>
                  <input
                    className={inputClass}
                    value={promHeader}
                    onChange={e => setPromHeader(e.target.value)}
                    placeholder="Basic dXNlcjpwYXNz… or Bearer <token>"
                    spellCheck={false}
                    type="password"
                    autoComplete="new-password"
                  />
                </label>
              )}
              <p className="text-[11px] text-theme-text-tertiary">
                Custom header: paste the full Authorization value (e.g. “Basic ” + base64 of user:password).
                Aliyun AccessKey: your browser builds “Basic base64(AccessKeyID:AccessKeySecret)” locally.
                Credentials are write-only — they can be overwritten or cleared, never read back.
              </p>
              <PrometheusScopeFields
                single={adoptSingleCluster}
                label={adoptClusterLabel}
                onSingleChange={setAdoptSingleCluster}
                onLabelChange={setAdoptClusterLabel}
              />
            </>
          )}
          {/* Whitelisted launch parameters, catalog-driven: stored before the
              first spawn, so the instance starts configured in one step. */}
          {(paramCatalog ?? []).length > 0 && (
            <div className="space-y-2">
              <span className="block text-xs text-theme-text-secondary">Launch parameters (optional — empty uses the default)</span>
              <ChildParamFields
                specs={paramCatalog ?? []}
                drafts={adoptParams}
                onChange={(key, value) => setAdoptParams(d => ({ ...d, [key]: value }))}
              />
            </div>
          )}
          {formError && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{formError}</p>}
          <span className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={handleAdd}
              className="flex items-center gap-1.5 rounded-md bg-skyhook-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-skyhook-500 disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              {busy ? 'Checking cluster connection…' : 'Adopt cluster'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => { setAdopting(false); setFormError(''); setAdoptProduction(false); setAdoptPolicy('confirm'); setAdoptParams({}); setAdoptSingleCluster(false); setAdoptClusterLabel('') }}
              className="rounded border border-theme-border px-3 py-1.5 text-sm text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
            >Cancel</button>
          </span>
          </>
          )}
        </div>
      </div>
    </div>
  )
}