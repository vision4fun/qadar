// 网关审批队列（首页 Approvals 卡片）：生产集群 dual 策略下被拦截的
// Tier-1 写请求在此列出——申请人看到自己的申请（可撤销），有权限的第二人
// （对目标 namespace 持 ops 授权，或超管）看到待审队列。批准后网关以
// 申请人身份执行；执行中或结果待核对时不提供重复批准按钮。
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ClipboardCheck } from 'lucide-react'
import { clsx } from 'clsx'
import { useCapabilitiesContext } from '@radar-web/contexts/CapabilitiesContext'

type ApplyStatus = 'pending' | 'executing' | 'unknown' | 'applied' | 'rejected' | 'failed' | 'cancelled'

interface ApplyRequest {
  id: number
  cluster: string
  requester: string
  method: string
  path: string
  query?: string
  body?: string
  namespaces: string[]
  summary: string
  status: ApplyStatus
  reviewer?: string
  reviewComment?: string
  applyError?: string
  createdAt: string
  reviewedAt?: string
}

interface ApplyListResponse {
  username: string
  admin: boolean
  requests: ApplyRequest[]
}

// Same contract as GatewayClustersSettings: the workflow API lives at the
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

const smallButtonClass =
  'shrink-0 rounded-md border border-theme-border px-2.5 py-1 text-xs font-medium text-theme-text-secondary hover:bg-theme-hover disabled:opacity-50'

const primaryButtonClass =
  'shrink-0 rounded-md bg-skyhook-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-skyhook-500 disabled:opacity-50'

const sectionTitleClass = 'text-xs font-semibold uppercase tracking-wider text-theme-text-tertiary'

const STATUS_LABEL: Record<ApplyStatus, string> = {
  pending: 'Pending review',
  executing: 'Executing',
  unknown: 'Needs verification',
  applied: 'Applied',
  rejected: 'Rejected',
  failed: 'Apply failed',
  cancelled: 'Cancelled',
}

function StatusBadge({ status }: { status: ApplyStatus }) {
  return (
    <span className={clsx(
      'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
      status === 'applied' && 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
      (status === 'pending' || status === 'unknown') && 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
      status === 'executing' && 'bg-skyhook-500/15 text-theme-text-primary',
      (status === 'rejected' || status === 'failed') && 'bg-red-500/15 text-red-600 dark:text-red-400',
      status === 'cancelled' && 'bg-theme-surface text-theme-text-tertiary',
    )}>{STATUS_LABEL[status]}</span>
  )
}

function formatTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString()
}

/**
 * Home's Approvals card: the two-person write queue. The server already
 * filtered rows to "mine + reviewable by me" (admins see everything), so
 * the panel only splits them and never re-decides visibility. Renders
 * nothing outside the gateway, while loading, on fetch errors, or when
 * no request needs action — Home stays clean when there is nothing to do.
 */
export function GatewayApplyRequests({ active }: { active: boolean }) {
  // multiClusterGateway 由网关 /api/capabilities 运行时注入，上游 Capabilities
  // 类型未声明（与 GatewayNamespaceQuotas 同源），此处收窄到所用字段。
  const capabilities = useCapabilitiesContext() as { multiClusterGateway?: boolean }
  const queryClient = useQueryClient()
  const { data } = useQuery({
    queryKey: ['gateway-apply-requests'],
    queryFn: () => apiJSON<ApplyListResponse>('/api/apply-requests'),
    enabled: capabilities.multiClusterGateway,
    refetchInterval: query => active ? (query.state.data?.requests.some(r => r.status === 'executing') ? 2_000 : 15_000) : false,
  })
  const requests = data?.requests ?? []
  const username = data?.username ?? ''
  const attention = requests.filter(r => r.status === 'pending' || r.status === 'executing' || r.status === 'unknown' || r.status === 'failed')
  const mine = attention.filter(r => r.requester === username)
  const queue = attention.filter(r => r.requester !== username && r.status === 'pending')
  const outcomes = attention.filter(r => r.requester !== username && r.status !== 'pending')
  const invalidate = () => { void queryClient.invalidateQueries({ queryKey: ['gateway-apply-requests'] }) }

  if (!capabilities.multiClusterGateway || !data || attention.length === 0) return null

  return (
    <div className="rounded-xl border border-amber-500/30 bg-theme-surface shadow-theme-sm">
      <div className="flex items-center justify-between border-b border-theme-border/50 px-5 py-3">
        <div className="flex items-center gap-2">
          <ClipboardCheck className="h-4 w-4 text-amber-500" />
          <span className="text-xs font-semibold uppercase tracking-wider text-amber-600 dark:text-amber-400">Approvals</span>
        </div>
        <span className="badge rounded-full status-degraded">{attention.length}</span>
      </div>
      <div className="space-y-5 px-5 py-4">
        <p className="text-xs text-theme-text-tertiary">
          Writes held on production clusters. A second authorized operator approves before anything reaches the cluster.
        </p>
        {queue.length > 0 && (
          <div>
            <h4 className={sectionTitleClass}>Writes to review</h4>
            <div className="mt-2 space-y-2">
              {queue.map(req => <ReviewRow key={req.id} req={req} onChanged={invalidate} />)}
            </div>
          </div>
        )}
        {outcomes.length > 0 && (
          <div>
            <h4 className={sectionTitleClass}>Execution follow-up</h4>
            <div className="mt-2 space-y-2">
              {outcomes.map(req => <ReviewRow key={req.id} req={req} onChanged={invalidate} />)}
            </div>
          </div>
        )}
        {mine.length > 0 && (
          <div>
            <h4 className={sectionTitleClass}>My write requests</h4>
            <div className="mt-2 space-y-2">
              {mine.map(req => <MyRow key={req.id} req={req} onChanged={invalidate} />)}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// The recorded request, shown identically to both sides: what will be
// replayed (method + path), the human summary, and the manifest itself.
function RequestFacts({ req }: { req: ApplyRequest }) {
  return (
    <>
      <div className="mt-1 text-xs text-theme-text-secondary">{req.summary}</div>
      <div className="mt-0.5 truncate font-mono text-[11px] text-theme-text-tertiary">
        {req.method} {req.path}{req.query ? `?${req.query}` : ''}
      </div>
      {req.body && (
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] text-theme-text-tertiary hover:text-theme-text-secondary">Show manifest</summary>
          <pre className="mt-1 max-h-48 overflow-auto rounded bg-theme-well/50 p-2 font-mono text-[11px] text-theme-text-secondary">{req.body}</pre>
        </details>
      )}
      {req.applyError && <div className="mt-0.5 text-xs text-red-500">{req.applyError}</div>}
      {req.status === 'unknown' && <p className="mt-1 text-xs text-theme-text-secondary">Check the live resource before submitting another request. This write will not be retried.</p>}
      {req.reviewComment && <div className="mt-0.5 text-xs text-theme-text-tertiary">Review: {req.reviewComment}</div>}
      {req.reviewer && (
        <div className="mt-0.5 text-[11px] text-theme-text-tertiary">
          Reviewed by {req.reviewer}{req.reviewedAt ? ` · ${formatTime(req.reviewedAt)}` : ''}
        </div>
      )}
    </>
  )
}

function ReviewRow({ req, onChanged }: { req: ApplyRequest; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [comment, setComment] = useState('')
  const [error, setError] = useState('')

  const decide = async (action: 'approve' | 'reject', reviewComment = '') => {
    setBusy(true)
    setError('')
    try {
      await postJSON(`/api/apply-requests/${req.id}/${action}`, { comment: reviewComment })
      setRejecting(false)
      setComment('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      onChanged()
      setBusy(false)
    }
  }

  return (
    <div className="rounded-lg border border-theme-border-subtle bg-theme-surface px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="font-mono text-xs text-theme-text-primary">#{req.id} · {req.cluster}</span>
        <span className="flex items-center gap-2">
          <StatusBadge status={req.status} />
          {req.status === 'pending' && <>
            <button type="button" className={primaryButtonClass} disabled={busy} onClick={() => decide('approve')}>Approve</button>
            <button type="button" className={smallButtonClass} disabled={busy} onClick={() => { setRejecting(true); setComment('') }}>Reject</button>
          </>}
        </span>
      </div>
      <div className="mt-1 text-xs text-theme-text-secondary">
        {req.requester} · {formatTime(req.createdAt)}
      </div>
      <RequestFacts req={req} />
      {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
      {rejecting && req.status === 'pending' && (
        <div className="mt-2 flex items-center gap-2">
          <input
            className="w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none"
            value={comment}
            placeholder="Reason for rejection (optional)"
            aria-label="Rejection comment"
            onChange={e => setComment(e.target.value)}
          />
          <button type="button" className={smallButtonClass} disabled={busy} onClick={() => decide('reject', comment.trim())}>
            Confirm reject
          </button>
          <button type="button" className={smallButtonClass} onClick={() => setRejecting(false)}>
            Keep pending
          </button>
        </div>
      )}
    </div>
  )
}

function MyRow({ req, onChanged }: { req: ApplyRequest; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const cancel = async () => {
    setBusy(true)
    setError('')
    try {
      await postJSON(`/api/apply-requests/${req.id}/cancel`, {})
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="rounded-lg border border-theme-border-subtle px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="font-mono text-xs text-theme-text-primary">#{req.id} · {req.cluster}</span>
        <span className="flex items-center gap-2">
          <StatusBadge status={req.status} />
          {req.status === 'pending' && (
            <button type="button" className={smallButtonClass} disabled={busy} onClick={cancel}>Cancel</button>
          )}
        </span>
      </div>
      <div className="mt-1 text-xs text-theme-text-secondary">{formatTime(req.createdAt)}</div>
      <RequestFacts req={req} />
      {error && <p className="mt-1 text-xs text-red-500">{error}</p>}
    </div>
  )
}