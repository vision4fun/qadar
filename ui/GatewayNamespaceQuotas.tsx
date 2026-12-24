// 网关容量页配额面板：展示当前用户可见命名空间（子进程 RBAC 诚实口径）的
// ResourceQuota 用量，并可发起配额扩容申请；超管在同页审批，批准后网关用
// 自己的 kubeconfig 写集群（申请者的 edit 角色本就无权改 quota）。
// 仅在 capabilities.multiClusterGateway 下渲染，由 ui/patches.ts 注入
// CapacityOverview；radar 仓库零修改。
import { useEffect, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react'
import { clsx } from 'clsx'
import { ActionConfirmDialog, Tooltip } from '@skyhook-io/k8s-ui'
import { useNamespaces } from '@radar-web/api/client'
import { useNamespaceQuotas } from '@radar-web/api/quotas'
import { useCapabilitiesContext } from '@radar-web/contexts/CapabilitiesContext'
import { getBasename } from '@radar-web/api/config'
import { ScrollableContent, SectionCard, formatQuantity, quantityResourceRank, resourceLabel } from '@radar-web/components/capacity/shared'
import { useGatewayAdminMe } from './GatewayClustersSettings'

type QuotaStatus = 'pending' | 'applied' | 'rejected' | 'failed' | 'cancelled'

interface QuotaRequest {
  id: number
  cluster: string
  namespace: string
  quotaName: string
  requester: string
  hard: Record<string, string>
  reason?: string
  status: QuotaStatus
  reviewer?: string
  reviewComment?: string
  applyError?: string
  createdAt: string
  reviewedAt?: string
}

interface QuotaListResponse {
  username: string
  admin: boolean
  requests: QuotaRequest[]
}

// The child's /api/resources/resourcequotas items (unstructured K8s objects).
interface ResourceQuotaItem {
  metadata: { name: string; namespace: string }
  spec?: { hard?: Record<string, string> }
  status?: { hard?: Record<string, string>; used?: Record<string, string> }
}

// Same contract as GatewayAccessSettings: the workflow API lives at the
// origin root, outside every cluster's base path — fetch verbatim.
async function apiJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', ...init })
  if (!res.ok) throw new Error((await res.text()).trim() || `request failed: ${res.status}`)
  return (await res.json()) as T
}

function postJSON(url: string, body: unknown): Promise<unknown> {
  return apiJSON(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'

const smallButtonClass =
  'shrink-0 rounded-md border border-theme-border px-2.5 py-1 text-xs font-medium text-theme-text-secondary hover:bg-theme-hover disabled:opacity-50'

const primaryButtonClass =
  'shrink-0 rounded-md bg-skyhook-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-skyhook-500 disabled:opacity-50'

const sectionTitleClass = 'text-xs font-semibold uppercase tracking-wider text-theme-text-tertiary'

// Kubernetes quantity → number, for the usage bar only (display, not admission).
const SUFFIX_MULTIPLIER: Record<string, number> = {
  n: 1e-9, u: 1e-6, m: 1e-3, '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6,
}

export function quantityValue(quantity: string | undefined): number {
  if (!quantity) return 0
  const m = /^([0-9.]+)([a-zA-Z]*)$/.exec(quantity.trim())
  if (!m) return NaN
  const mult = SUFFIX_MULTIPLIER[m[2]]
  return mult === undefined ? NaN : parseFloat(m[1]) * mult
}

function hardSummary(hard: Record<string, string>): string {
  return Object.entries(hard).map(([k, v]) => `${k}=${v}`).join(' · ')
}

const STATUS_LABEL: Record<QuotaStatus, string> = {
  pending: 'Pending review',
  applied: 'Applied',
  rejected: 'Rejected',
  failed: 'Apply failed',
  cancelled: 'Cancelled',
}

function StatusBadge({ status }: { status: QuotaStatus }) {
  return (
    <span className={clsx(
      'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
      status === 'applied' && 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
      status === 'pending' && 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
      (status === 'rejected' || status === 'failed') && 'bg-red-500/15 text-red-600 dark:text-red-400',
      status === 'cancelled' && 'bg-theme-surface text-theme-text-tertiary',
    )}>{STATUS_LABEL[status]}</span>
  )
}

/**
 * Capacity-page quota panel. Namespace visibility comes from the child's
 * /api/namespaces (SAR-honest), quota usage from its resourcequotas list —
 * the gateway only owns the ask/review workflow (/api/quota-requests).
 */
export function GatewayNamespaceQuotas() {
  const capabilities = useCapabilitiesContext()
  if (!capabilities?.multiClusterGateway) return null
  return <GatewayNamespaceQuotasPanel />
}

/**
 * Wraps CapacityOverview's early-return block (loading / access denied).
 * The server gates the overview on cluster-level node visibility, so a
 * namespace-scoped user — exactly who the quota panel exists for — 403s
 * before the overview body renders. In gateway mode the denied/loading
 * block and the panel share one scroll column; standalone Radar renders
 * the children unchanged.
 */
export function GatewayCapacityGate({ children }: { children: ReactNode }) {
  const capabilities = useCapabilitiesContext()
  if (!capabilities?.multiClusterGateway) return <>{children}</>
  return (
    <ScrollableContent>
      {children}
      <GatewayNamespaceQuotasPanel />
    </ScrollableContent>
  )
}

function GatewayNamespaceQuotasPanel() {
  // The router basename is the instance's /c/<name> prefix.
  const cluster = getBasename().replace(/^\/c\//, '')
  const adminMe = useGatewayAdminMe(true)
  const { data: namespaces, isLoading: nsLoading } = useNamespaces()
  const queryClient = useQueryClient()
  const { data: quotaData } = useQuery({
    queryKey: ['gateway-quota-requests'],
    queryFn: () => apiJSON<QuotaListResponse>('/api/quota-requests'),
    refetchInterval: 30_000,
  })
  const requests = quotaData?.requests ?? []
  const username = quotaData?.username ?? ''
  const isAdmin = quotaData?.admin === true || adminMe?.admin === true
  const mine = requests.filter(r => r.requester === username)
  const queue = requests.filter(r => r.status === 'pending' || r.status === 'failed')
  const invalidate = () => { void queryClient.invalidateQueries({ queryKey: ['gateway-quota-requests'] }) }
  // Super-admin management surface: the live namespace list carries each
  // namespace's PSA enforce level (additive field on the grant dropdowns'
  // endpoint). Own query key — the dropdowns cache plain string[] under
  // ['gateway-cluster-namespaces'] and must never see this shape.
  const { data: nsAdmin } = useQuery({
    queryKey: ['gateway-namespace-admin', cluster],
    queryFn: () => apiJSON<{ namespaces: string[]; psa?: Record<string, string> }>(
      `/api/clusters/${encodeURIComponent(cluster)}/namespaces`),
    enabled: isAdmin,
  })
  const psaMap = nsAdmin?.psa ?? {}
  const invalidateAdmin = () => { void queryClient.invalidateQueries({ queryKey: ['gateway-namespace-admin', cluster] }) }
  const [createOpen, setCreateOpen] = useState(false)

  return (
    <SectionCard
      title="Namespace quotas"
      subtitle="namespaces you can access · ResourceQuota usage and expansion requests"
      actions={isAdmin ? (
        <button type="button" className={primaryButtonClass} onClick={() => setCreateOpen(true)}>
          Create namespace
        </button>
      ) : undefined}
    >
      {isAdmin && queue.length > 0 && <ReviewQueue requests={queue} onChanged={invalidate} />}
      <div className="divide-y divide-theme-border-subtle">
        {nsLoading ? (
          <div className="flex items-center gap-2 px-4 py-3 text-xs text-theme-text-tertiary">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading namespaces…
          </div>
        ) : (namespaces ?? []).length === 0 ? (
          <div className="px-4 py-3 text-xs text-theme-text-tertiary">
            No namespaces are visible to your identity in this cluster.
          </div>
        ) : (
          (namespaces ?? []).map(ns => (
            <NamespaceQuotaRow
              key={ns.name}
              cluster={cluster}
              namespace={ns.name}
              psa={psaMap[ns.name]}
              isAdmin={isAdmin}
              onChanged={invalidateAdmin}
            />
          ))
        )}
      </div>
      {mine.length > 0 && <MyRequests requests={mine} onChanged={invalidate} />}
      {createOpen && (
        <CreateNamespaceDialog cluster={cluster} onClose={() => setCreateOpen(false)} />
      )}
    </SectionCard>
  )
}

// One namespace: quota usage drawn as scheduling-capacity-style bars (label,
// track, used-of-hard ledger). The ask entry point lives on the namespace
// header in both states — create when empty, increase when quotas exist —
// and the quota object's own name never earns a row. Super admins also see
// the PSA enforce badge and a one-click baseline toggle here.
function NamespaceQuotaRow({ cluster, namespace, psa, isAdmin, onChanged }: {
  cluster: string
  namespace: string
  psa?: string
  isAdmin: boolean
  onChanged: () => void
}) {
  const { data: quotas, isLoading } = useNamespaceQuotas(namespace)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [psaError, setPsaError] = useState('')
  const list = quotas ?? []

  const togglePSA = async () => {
    setToggling(true)
    setPsaError('')
    try {
      await apiJSON(`/api/clusters/${encodeURIComponent(cluster)}/namespaces/${encodeURIComponent(namespace)}/psa`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enforce: psa === 'baseline' ? '' : 'baseline' }),
      })
      onChanged()
    } catch (e) {
      setPsaError(e instanceof Error ? e.message : String(e))
    } finally {
      setToggling(false)
    }
  }

  return (
    <div className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="flex items-center gap-2">
          <span className="font-mono text-sm font-medium text-theme-text-primary">{namespace}</span>
          {isAdmin && <PsaBadge level={psa} />}
        </span>
        {!isLoading && (
          <span className="flex items-center gap-2">
            {isAdmin && (
              <button type="button" className={smallButtonClass} disabled={toggling} onClick={togglePSA}>
                {toggling ? 'Switching…' : psa === 'baseline' ? 'Disable protection' : 'Enable protection'}
              </button>
            )}
            <button type="button" className={smallButtonClass} onClick={() => setDialogOpen(true)}>
              {list.length === 0 ? 'Request quota' : 'Request increase'}
            </button>
          </span>
        )}
      </div>
      {psaError && <p className="mt-1 text-xs text-red-500">{psaError}</p>}
      {isLoading ? (
        <div className="mt-1 text-xs text-theme-text-tertiary">Loading quotas…</div>
      ) : list.length === 0 ? (
        <div className="mt-1 text-xs text-theme-text-tertiary">No ResourceQuota in this namespace.</div>
      ) : (
        <div className="mt-2 flex flex-col gap-3">
          {list.map((q, i) => (
            <div key={q.metadata.name} className={i > 0 ? 'border-t border-theme-border-subtle pt-3' : undefined}>
              <QuotaBars quota={q} />
            </div>
          ))}
        </div>
      )}
      {dialogOpen && (
        <QuotaRequestDialog
          cluster={cluster}
          namespace={namespace}
          quotas={list.length > 0 ? list : null}
          onClose={() => setDialogOpen(false)}
        />
      )}
    </div>
  )
}

// PSA enforce state at a glance: a green shield for the protected tenant
// default, a gray one for unlabeled namespaces (system namespaces live with
// this deliberately), amber for any other level. Hovering explains exactly
// what the admission guard refuses.
function PsaBadge({ level }: { level?: string }) {
  if (level === 'baseline') {
    return (
      <Tooltip content="PodSecurity baseline enforced: privileged containers, hostPath volumes, host namespaces (hostPID/hostIPC/hostNetwork), hostPorts, capabilities beyond the baseline set and Unconfined seccomp are refused at admission for every client.">
        <span role="img" aria-label="PodSecurity baseline enforced" className="inline-flex">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
        </span>
      </Tooltip>
    )
  }
  if (!level) {
    return (
      <Tooltip content="No PodSecurity enforce label: privileged and hostPath pods are not restricted here. System namespaces are intentionally left unlabeled.">
        <span role="img" aria-label="No PodSecurity protection" className="inline-flex">
          <ShieldOff className="h-3.5 w-3.5 text-theme-text-disabled" />
        </span>
      </Tooltip>
    )
  }
  return (
    <Tooltip content="This namespace carries a custom PodSecurity enforce level; only baseline is managed from this panel.">
      <span role="img" aria-label={`PodSecurity enforce: ${level}`} className="inline-flex">
        <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
      </span>
    </Tooltip>
  )
}

// Super-admin namespace creation: baseline-enforced from birth, with an
// optional radar-quota seeded in the same step. Fixed-unit fields match the
// ask dialog — plain numbers, unit suffix fixed, empty fields skipped.
function CreateNamespaceDialog({ cluster, onClose }: { cluster: string; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [values, setValues] = useState<Record<string, string>>(
    () => Object.fromEntries(DEFAULT_HARD_KEYS.map(k => [k, ''])))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const trimmed = name.trim()
  const nameOk = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(trimmed)
  const invalid = DEFAULT_HARD_KEYS.filter(k => (values[k] ?? '').trim() !== '' && toQuantity(k, values[k] ?? '') === null)
  const hard = Object.fromEntries(
    DEFAULT_HARD_KEYS
      .filter(k => (values[k] ?? '').trim() !== '')
      .map(k => [k, toQuantity(k, values[k] ?? '')!]))

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      await postJSON(`/api/clusters/${encodeURIComponent(cluster)}/namespaces`, { name: trimmed, hard })
      void queryClient.invalidateQueries({ queryKey: ['gateway-namespace-admin', cluster] })
      void queryClient.invalidateQueries({ queryKey: ['namespaces'] })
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
      onConfirm={busy || !nameOk || invalid.length > 0 ? undefined : submit}
      title="Create namespace"
      subject={{ kind: 'Namespace', name: trimmed || 'new-namespace' }}
      effect="Creates the namespace labeled pod-security.kubernetes.io/enforce=baseline: privileged containers, hostPath volumes and host namespaces are refused at admission for every client. Optionally seeds a radar-quota ResourceQuota."
      confirmLabel="Create namespace"
      incompleteReason={!nameOk
        ? 'Lowercase letters, digits and hyphens only (DNS-1123 label).'
        : invalid.length > 0 ? 'Plain numbers only — the unit after each field is fixed.' : busy ? 'Creating…' : undefined}
      notes={[
        'The baseline label can be toggled per namespace from this panel afterwards.',
        'Leave every quota field empty to create the namespace without a quota.',
      ]}
    >
      <div className="space-y-4">
        <label className="block text-xs text-theme-text-secondary">
          Namespace name
          <input
            className={clsx(inputClass, 'mt-1', trimmed !== '' && !nameOk && 'border-red-500')}
            value={name}
            placeholder="e.g. team-a"
            aria-label="Namespace name"
            aria-invalid={(trimmed !== '' && !nameOk) || undefined}
            onChange={e => setName(e.target.value)}
          />
        </label>
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-theme-text-primary">Initial quota (optional)</h3>
          {DEFAULT_HARD_KEYS.map(key => {
            const unit = unitFor(key)
            const bad = invalid.includes(key)
            return (
              <div key={key} className="grid grid-cols-[1fr_auto] items-center gap-2">
                <span className="font-mono text-xs text-theme-text-secondary">{key}</span>
                <span className="flex w-full items-stretch">
                  <input
                    className={clsx(inputClass, unit && 'rounded-r-none border-r-0', bad && 'border-red-500')}
                    value={values[key] ?? ''}
                    placeholder={unit === 'core' ? 'e.g. 4' : unit === 'Gi' ? 'e.g. 8' : 'e.g. 50'}
                    aria-label={`Initial ${key}`}
                    aria-invalid={bad || undefined}
                    inputMode={unit === '个' ? 'numeric' : 'decimal'}
                    onChange={e => setValues({ ...values, [key]: e.target.value })}
                  />
                  {unit && (
                    <span className="flex shrink-0 items-center rounded-r-md border border-theme-border bg-theme-elevated px-2 text-xs text-theme-text-tertiary">
                      {unit}
                    </span>
                  )}
                </span>
              </div>
            )
          })}
        </div>
        {error && <p className="text-xs text-red-500">{error}</p>}
      </div>
    </ActionConfirmDialog>
  )
}

// requests.cpu / limits.memory / count/pods → the bare resource the shared
// formatters and labels understand.
function baseResource(key: string): string {
  const bare = key.includes('/') ? key.slice(key.indexOf('/') + 1) : key
  if (bare.startsWith('requests.')) return bare.slice('requests.'.length)
  if (bare.startsWith('limits.')) return bare.slice('limits.'.length)
  return bare
}

function quotaResourceLabel(key: string): string {
  if (key.startsWith('requests.')) return `${resourceLabel(baseResource(key))} requests`
  if (key.startsWith('limits.')) return `${resourceLabel(baseResource(key))} limits`
  return resourceLabel(key)
}

function QuotaBars({ quota }: { quota: ResourceQuotaItem }) {
  const hard = quota.status?.hard ?? quota.spec?.hard ?? {}
  const used = quota.status?.used ?? {}
  const keys = Object.keys(hard).sort((a, b) =>
    quantityResourceRank(baseResource(a)) - quantityResourceRank(baseResource(b)) || a.localeCompare(b))
  if (keys.length === 0) {
    return <div className="text-xs text-theme-text-tertiary">No hard limits declared.</div>
  }
  return (
    <div className="flex flex-col gap-2.5">
      {keys.map(key => (
        <QuotaBarRow key={key} resource={key} hard={hard[key]} used={used[key]} />
      ))}
    </div>
  )
}

// Same geometry as ClusterSchedulingCard's rows: fixed label column, bordered
// elevated track with a proportional fill, then the used-of-hard ledger under
// the track. Fill keeps the pressure tones — quota saturation IS the signal.
function QuotaBarRow({ resource, hard, used }: { resource: string; hard: string; used?: string }) {
  const base = baseResource(resource)
  const limit = quantityValue(hard)
  const consumption = quantityValue(used ?? '0')
  const percent = limit > 0 && !Number.isNaN(consumption) ? Math.min(100, (consumption / limit) * 100) : null
  const label = quotaResourceLabel(resource)
  return (
    <div role="group" aria-label={`${label}: ${used ?? '0'} used of ${hard} hard limit`}>
      <div className="flex items-center gap-3 phone:flex-wrap phone:gap-y-1">
        <span className="w-44 shrink-0 truncate font-mono text-xs text-theme-text-primary phone:w-full">{label}</span>
        <div className="relative h-2.5 min-w-0 flex-1 overflow-hidden rounded-full border border-theme-border bg-theme-elevated">
          {percent !== null && (
            <div
              className={clsx(
                'h-full',
                percent >= 90 ? 'bg-red-500/80' : percent >= 75 ? 'bg-amber-500/80' : 'bg-blue-500/70',
              )}
              style={{ width: `${percent}%` }}
            />
          )}
        </div>
        <span className="w-12 shrink-0 text-right font-mono text-xs tabular-nums text-theme-text-tertiary">
          {percent === null ? '—' : `${percent.toFixed(0)}%`}
        </span>
      </div>
      <div className="ml-[11.75rem] mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs phone:ml-0">
        <span className="text-theme-text-secondary">
          <span className="font-mono text-theme-text-primary">{formatQuantity(base, used ?? '0')}</span>{' '}
          <span className="text-theme-text-tertiary">used</span>
        </span>
        <span className="text-theme-text-secondary">
          of <span className="font-mono text-theme-text-primary">{formatQuantity(base, hard)}</span>{' '}
          <span className="text-theme-text-tertiary">hard limit</span>
        </span>
      </div>
    </div>
  )
}

// The ask form: propose new values for the quota's hard entries (or seed a
// new radar-quota). Fixed-unit fields take plain numbers — CPU in cores,
// memory in Gi, pods as a count — so nobody has to remember K8s suffixes;
// the conversion back to quantities happens here and the server re-validates.
const DEFAULT_HARD_KEYS = ['requests.cpu', 'limits.cpu', 'requests.memory', 'limits.memory', 'pods']

type FixedUnit = 'core' | 'Gi' | '个' | null

function unitFor(key: string): FixedUnit {
  const base = baseResource(key)
  if (base === 'cpu') return 'core'
  if (base === 'memory' || base === 'ephemeral-storage') return 'Gi'
  if (base === 'pods' || key.startsWith('count/')) return '个'
  return null
}

// Cluster quantity → the plain number the fixed-unit field shows.
function unitNumber(key: string, quantity: string | undefined): string {
  const unit = unitFor(key)
  if (!unit) return quantity ?? ''
  const n = quantityValue(quantity)
  if (Number.isNaN(n)) return ''
  const scaled = unit === 'Gi' ? n / 1024 ** 3 : n
  return String(parseFloat(scaled.toFixed(unit === '个' ? 0 : 3)))
}

// Field input → K8s quantity; null = not a valid plain number for the unit.
function toQuantity(key: string, input: string): string | null {
  const v = input.trim()
  const unit = unitFor(key)
  if (!unit) return v === '' ? null : v
  const ok = unit === '个' ? /^\d+$/.test(v) : /^\d+(\.\d+)?$/.test(v)
  if (!ok) return null
  return unit === 'Gi' ? `${v}Gi` : v
}

function QuotaRequestDialog({ cluster, namespace, quotas, onClose }: {
  cluster: string
  namespace: string
  quotas: ResourceQuotaItem[] | null
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  // Several quotas in one namespace: the header button opens this dialog and
  // the target is picked here; a single quota needs no chooser.
  const [name, setName] = useState(quotas?.[0]?.metadata.name ?? 'radar-quota')
  const quota = quotas?.find(q => q.metadata.name === name) ?? null
  const quotaName = quota?.metadata.name ?? 'radar-quota'
  const currentHard = quota?.status?.hard ?? quota?.spec?.hard ?? {}
  const keys = quota ? Object.keys(currentHard).sort() : DEFAULT_HARD_KEYS
  const seed = (q: ResourceQuotaItem | null) => {
    const hard = q?.status?.hard ?? q?.spec?.hard ?? {}
    const ks = q ? Object.keys(hard).sort() : DEFAULT_HARD_KEYS
    return Object.fromEntries(ks.map(k => [k, q ? unitNumber(k, hard[k]) : '']))
  }
  const [values, setValues] = useState<Record<string, string>>(() => seed(quota))
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // Switching target re-seeds the form so one quota's values never leak into
  // another quota's request.
  useEffect(() => {
    setValues(seed(quota))
    setError('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name])
  const changed = keys.filter(k => {
    const q = toQuantity(k, values[k] ?? '')
    return q !== null && q !== (currentHard[k] ?? '')
  })
  const invalid = keys.filter(k => (values[k] ?? '').trim() !== '' && toQuantity(k, values[k] ?? '') === null)

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      await postJSON('/api/quota-requests', {
        cluster,
        namespace,
        quotaName,
        hard: Object.fromEntries(changed.map(k => [k, toQuantity(k, values[k] ?? '')!])),
        reason: reason.trim(),
      })
      void queryClient.invalidateQueries({ queryKey: ['gateway-quota-requests'] })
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
      onConfirm={busy || changed.length === 0 || invalid.length > 0 ? undefined : submit}
      title={quota ? 'Request quota increase' : 'Request a namespace quota'}
      subject={{ kind: 'ResourceQuota', namespace, name: quotaName }}
      effect={quota
        ? 'Propose larger hard limits for this quota. Nothing changes until an administrator approves.'
        : 'Propose a new ResourceQuota named radar-quota for this namespace. Nothing is created until an administrator approves.'}
      confirmLabel="Submit request"
      incompleteReason={invalid.length > 0
        ? 'Plain numbers only — the unit after each field is fixed.'
        : changed.length === 0 ? 'Enter at least one new value to request.' : busy ? 'Submitting…' : undefined}
      notes={[
        'An administrator reviews the request in this same panel; approval writes the quota to the cluster.',
        'CPU is in cores, memory in Gi, pods as a count; the unit after each field is fixed.',
      ]}
    >
      <div className="space-y-4">
        {quotas && quotas.length > 1 && (
          <label className="block text-xs text-theme-text-secondary">
            Target quota
            <select
              className={clsx(inputClass, 'mt-1')}
              aria-label="Target quota"
              value={name}
              onChange={e => setName(e.target.value)}
            >
              {quotas.map(q => (
                <option key={q.metadata.name} value={q.metadata.name}>{q.metadata.name}</option>
              ))}
            </select>
          </label>
        )}
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-theme-text-primary">Requested hard limits</h3>
          {keys.map(key => {
            const unit = unitFor(key)
            const bad = invalid.includes(key)
            return (
              <div key={key} className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                <span className="font-mono text-xs text-theme-text-secondary">{key}</span>
                <span className="text-xs tabular-nums text-theme-text-tertiary">
                  {quota ? `current: ${currentHard[key] ?? '—'}` : 'new'}
                </span>
                <span className="flex w-full items-stretch">
                  <input
                    className={clsx(inputClass, unit && 'rounded-r-none border-r-0', bad && 'border-red-500')}
                    value={values[key] ?? ''}
                    placeholder={unit === 'core' ? 'e.g. 4' : unit === 'Gi' ? 'e.g. 8' : unit === '个' ? 'e.g. 50' : 'e.g. 8 / 16Gi / 50'}
                    aria-label={`Requested ${key}`}
                    aria-invalid={bad || undefined}
                    inputMode={unit === '个' ? 'numeric' : unit ? 'decimal' : undefined}
                    onChange={e => setValues({ ...values, [key]: e.target.value })}
                  />
                  {unit && (
                    <span className="flex shrink-0 items-center rounded-r-md border border-theme-border bg-theme-elevated px-2 text-xs text-theme-text-tertiary">
                      {unit}
                    </span>
                  )}
                </span>
              </div>
            )
          })}
        </div>
        <div>
          <h3 className="mb-1 text-sm font-semibold text-theme-text-primary">Reason</h3>
          <textarea
            className={clsx(inputClass, 'h-20 resize-y')}
            value={reason}
            placeholder="Why does this namespace need more capacity?"
            aria-label="Request reason"
            onChange={e => setReason(e.target.value)}
          />
        </div>
        {error && <p className="text-xs text-red-500">{error}</p>}
      </div>
    </ActionConfirmDialog>
  )
}

// The caller's own asks, with status and the reviewer's trail.
function MyRequests({ requests, onChanged }: { requests: QuotaRequest[]; onChanged: () => void }) {
  const [busyId, setBusyId] = useState<number | null>(null)
  const [error, setError] = useState('')
  const cancel = async (id: number) => {
    setBusyId(id)
    setError('')
    try {
      await postJSON(`/api/quota-requests/${id}/cancel`, {})
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId(null)
    }
  }
  return (
    <div className="border-t border-theme-border px-4 py-3">
      <h3 className={sectionTitleClass}>My quota requests</h3>
      {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
      <div className="mt-2 space-y-2">
        {requests.map(req => (
          <div key={req.id} className="rounded-lg border border-theme-border-subtle px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span className="font-mono text-xs text-theme-text-primary">
                {req.cluster}/{req.namespace} · {req.quotaName}
              </span>
              <span className="flex items-center gap-2">
                <StatusBadge status={req.status} />
                {req.status === 'pending' && (
                  <button type="button" className={smallButtonClass} disabled={busyId === req.id} onClick={() => cancel(req.id)}>
                    Cancel
                  </button>
                )}
              </span>
            </div>
            <div className="mt-1 text-xs text-theme-text-secondary">{hardSummary(req.hard)}</div>
            {req.reason && <div className="mt-0.5 text-xs text-theme-text-tertiary">{req.reason}</div>}
            {req.reviewComment && (
              <div className="mt-0.5 text-xs text-theme-text-tertiary">Review: {req.reviewComment}</div>
            )}
            {req.applyError && <div className="mt-0.5 text-xs text-red-500">{req.applyError}</div>}
          </div>
        ))}
      </div>
    </div>
  )
}

// Super-admin review queue: approve applies the quota immediately (failed
// rows retry the cluster write); reject records a decline with a comment.
function ReviewQueue({ requests, onChanged }: { requests: QuotaRequest[]; onChanged: () => void }) {
  const [busyId, setBusyId] = useState<number | null>(null)
  const [rejectingId, setRejectingId] = useState<number | null>(null)
  const [comment, setComment] = useState('')
  const [error, setError] = useState('')

  const decide = async (id: number, action: 'approve' | 'reject', reviewComment = '') => {
    setBusyId(id)
    setError('')
    try {
      await postJSON(`/api/quota-requests/${id}/${action}`, { comment: reviewComment })
      setRejectingId(null)
      setComment('')
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="border-b border-theme-border bg-theme-hover/30 px-4 py-3">
      <h3 className={sectionTitleClass}>Quota requests to review</h3>
      {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
      <div className="mt-2 space-y-2">
        {requests.map(req => (
          <div key={req.id} className="rounded-lg border border-theme-border-subtle bg-theme-surface px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span className="font-mono text-xs text-theme-text-primary">
                {req.cluster}/{req.namespace} · {req.quotaName}
              </span>
              <span className="flex items-center gap-2">
                <StatusBadge status={req.status} />
                <button
                  type="button"
                  className={primaryButtonClass}
                  disabled={busyId === req.id}
                  onClick={() => decide(req.id, 'approve')}
                >
                  {req.status === 'failed' ? 'Retry apply' : 'Approve'}
                </button>
                <button
                  type="button"
                  className={smallButtonClass}
                  disabled={busyId === req.id || req.status === 'failed'}
                  onClick={() => { setRejectingId(req.id); setComment('') }}
                >
                  Reject
                </button>
              </span>
            </div>
            <div className="mt-1 text-xs text-theme-text-secondary">
              {req.requester} · {hardSummary(req.hard)}
            </div>
            {req.reason && <div className="mt-0.5 text-xs text-theme-text-tertiary">{req.reason}</div>}
            {req.applyError && <div className="mt-0.5 text-xs text-red-500">{req.applyError}</div>}
            {rejectingId === req.id && (
              <div className="mt-2 flex items-center gap-2">
                <input
                  className={inputClass}
                  value={comment}
                  placeholder="Reason for rejection (optional)"
                  aria-label="Rejection comment"
                  onChange={e => setComment(e.target.value)}
                />
                <button type="button" className={smallButtonClass} disabled={busyId === req.id} onClick={() => decide(req.id, 'reject', comment.trim())}>
                  Confirm reject
                </button>
                <button type="button" className={smallButtonClass} onClick={() => setRejectingId(null)}>
                  Keep pending
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}