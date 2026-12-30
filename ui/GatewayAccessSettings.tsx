import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, Loader2, Plus, Trash2 } from 'lucide-react'
import { clsx } from 'clsx'
import { useGatewayAdminMe } from './GatewayClustersSettings'

type GrantRole = 'readonly' | 'ops'

interface Project {
  cluster: string
  name: string
  description?: string
}

interface ProjectMember {
  cluster: string
  project: string
  username: string
  role: GrantRole
  source: 'manual' | 'sso'
}

interface NamespaceGrant {
  cluster: string
  namespace: string
  role: GrantRole
  // gated marks an ops grant the cluster's PSA gate refuses (namespace has no
  // baseline/restricted enforce label): it currently falls back to read-only.
  gated?: boolean
}

// One row of GET /api/users: admin flag plus the user's resolved namespace
// access per cluster (admins carry none — cluster-admin covers everything).
interface GatewayUser {
  username: string
  admin: boolean
  lastLogin?: string
  grants: NamespaceGrant[]
}

// Form/row payload for direct user grants — the only grants carrying a role.
// Project namespace associations are plain names (pure scope): members access
// them at their own member role.
interface GrantInput {
  cluster: string
  namespace: string
  role: GrantRole
  gated?: boolean
}

// Same contract as GatewayClustersSettings: the management API lives at the
// origin root, outside every cluster's base path — fetch verbatim, not via
// apiFetch's cluster-scoped apiBase.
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

async function fetchProjects(cluster: string): Promise<Project[]> {
  const data = await apiJSON<{ projects?: Project[] }>(`/api/clusters/${encodeURIComponent(cluster)}/projects`)
  if (!Array.isArray(data.projects)) throw new Error('gateway projects: unexpected response shape')
  return data.projects
}

async function fetchMembers(cluster: string, project: string): Promise<ProjectMember[]> {
  const data = await apiJSON<{ members?: ProjectMember[] }>(`/api/clusters/${encodeURIComponent(cluster)}/projects/${encodeURIComponent(project)}/members`)
  if (!Array.isArray(data.members)) throw new Error('gateway members: unexpected response shape')
  return data.members
}

async function fetchProjectNamespaces(cluster: string, project: string): Promise<string[]> {
  const data = await apiJSON<{ namespaces?: string[] }>(`/api/clusters/${encodeURIComponent(cluster)}/projects/${encodeURIComponent(project)}/namespaces`)
  if (!Array.isArray(data.namespaces)) throw new Error('gateway namespaces: unexpected response shape')
  return data.namespaces
}

async function fetchUserNamespaces(username: string): Promise<NamespaceGrant[]> {
  const data = await apiJSON<{ namespaces?: NamespaceGrant[] }>(`/api/users/${encodeURIComponent(username)}/namespaces`)
  if (!Array.isArray(data.namespaces)) throw new Error('gateway user grants: unexpected response shape')
  return data.namespaces
}

async function fetchClusterNames(): Promise<string[]> {
  const data: unknown = await apiJSON('/api/clusters')
  if (!Array.isArray(data)) throw new Error('gateway clusters: unexpected response shape')
  return (data as { name: string }[]).map(c => c.name)
}

async function fetchUsers(): Promise<GatewayUser[]> {
  const data = await apiJSON<{ users?: GatewayUser[] }>('/api/users')
  if (!Array.isArray(data.users)) throw new Error('gateway users: unexpected response shape')
  return data.users
}

// Super-admin roster mutations (the roster itself rides /api/users — every
// admin is a known user). Same origin-root contract as everything here.
async function addAdmin(username: string): Promise<void> {
  await postJSON('/api/admins', { username })
}

async function removeAdmin(username: string): Promise<void> {
  await apiJSON(`/api/admins/${encodeURIComponent(username)}`, { method: 'DELETE' })
}

// Live namespace list of one cluster — the grant dropdowns only offer what
// actually exists, so a typo can never become a grant.
async function fetchClusterNamespaces(cluster: string): Promise<string[]> {
  const data = await apiJSON<{ namespaces?: string[] }>(`/api/clusters/${encodeURIComponent(cluster)}/namespaces`)
  if (!Array.isArray(data.namespaces)) throw new Error('gateway cluster namespaces: unexpected response shape')
  return data.namespaces
}

const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'

const primaryButtonClass =
  'flex shrink-0 items-center gap-1.5 rounded-md bg-skyhook-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-skyhook-500 disabled:opacity-50'

const iconButtonClass =
  'shrink-0 rounded p-1.5 text-theme-text-tertiary hover:bg-theme-surface hover:text-red-500 disabled:opacity-50'

const sectionTitleClass = 'text-xs font-semibold uppercase tracking-wider text-theme-text-tertiary'

const nsListErrorText = "Can't list the cluster's namespaces. Check the cluster connection (Multi-Cluster tab)."

function RoleSelect({ value, onChange, ariaLabel, disabled }: {
  value: GrantRole; onChange: (r: GrantRole) => void; ariaLabel: string; disabled?: boolean
}) {
  return (
    <select
      className={inputClass}
      value={value}
      disabled={disabled}
      onChange={e => onChange(e.target.value as GrantRole)}
      aria-label={ariaLabel}
    >
      <option value="readonly">Read-only (view)</option>
      <option value="ops">Ops (read-write, edit)</option>
    </select>
  )
}

function RoleBadge({ role }: { role: GrantRole }) {
  return (
    <span
      className={clsx(
        'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
        role === 'ops'
          ? 'bg-skyhook-600/15 text-skyhook-600 dark:text-skyhook-300'
          : 'bg-theme-surface text-theme-text-secondary',
      )}
    >{role === 'ops' ? 'Ops' : 'Read-only'}</span>
  )
}

// GatedBadge warns that an ops grant cannot land yet: the namespace has no
// baseline/restricted PodSecurity enforce label, so the gateway falls the
// grant back to read-only rather than dropping it. Enable protection on the
// Quotas panel to apply ops.
function GatedBadge() {
  return (
    <span
      className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
      title="Ops is refused until the namespace enforces PodSecurity baseline; the grant currently falls back to read-only (enable protection on the Quotas panel to apply ops)"
    >Ops pending</span>
  )
}

// One (cluster, namespace, role) grant form for the direct-user section.
// Validation mirrors the gateway: adopted cluster, DNS-1123 namespace.
function NamespaceGrantForm({ clusters, busy, submitLabel, ariaPrefix, onSubmit }: {
  clusters: string[]
  busy: boolean
  submitLabel: string
  ariaPrefix: string
  onSubmit: (g: GrantInput) => Promise<void>
}) {
  const [cluster, setCluster] = useState('')
  const [namespace, setNamespace] = useState('')
  const [role, setRole] = useState<GrantRole>('readonly')
  const [error, setError] = useState('')

  const c = cluster || clusters[0] || ''
  // Only existing namespaces are grantable — the options come live from the
  // selected cluster, and a cluster switch self-heals the selection.
  const { data: nsOptions, error: nsListError } = useQuery({
    queryKey: ['gateway-cluster-namespaces', c],
    queryFn: () => fetchClusterNamespaces(c),
    enabled: c !== '',
  })
  const effNs = namespace && (nsOptions ?? []).includes(namespace) ? namespace : (nsOptions ?? [])[0] ?? ''

  const submit = async () => {
    setError('')
    if (!c) {
      setError('Adopt a cluster first (Multi-Cluster tab).')
      return
    }
    if (nsListError) {
      setError(nsListErrorText)
      return
    }
    if (!effNs) {
      setError('No namespaces found in this cluster.')
      return
    }
    try {
      await onSubmit({ cluster: c, namespace: effNs, role })
      setNamespace('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="mt-3 space-y-2">
      <div className="grid gap-2 sm:grid-cols-3">
        <select
          className={inputClass}
          value={cluster || clusters[0] || ''}
          onChange={e => setCluster(e.target.value)}
          aria-label={`${ariaPrefix} cluster`}
        >
          {clusters.length === 0 && <option value="">No clusters adopted</option>}
          {clusters.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <select
          className={inputClass}
          value={effNs}
          onChange={e => setNamespace(e.target.value)}
          disabled={!!nsListError || (nsOptions ?? []).length === 0}
          aria-label={`${ariaPrefix} namespace`}
        >
          {(nsOptions ?? []).length === 0 && <option value="">No namespaces found in this cluster.</option>}
          {(nsOptions ?? []).map(ns => <option key={ns} value={ns}>{ns}</option>)}
        </select>
        <RoleSelect value={role} onChange={setRole} ariaLabel={`${ariaPrefix} role`} />
      </div>
      {nsListError && <p className="text-xs text-amber-700 dark:text-amber-300">{nsListErrorText}</p>}
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
      <button type="button" disabled={busy} onClick={submit} className={primaryButtonClass}>
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
        {submitLabel}
      </button>
    </div>
  )
}

// Rows of (cluster, namespace, role) with a revoke button — direct user grants.
function NamespaceGrantRows({ grants, busy, onRevoke, ariaPrefix }: {
  grants: GrantInput[]
  busy: boolean
  onRevoke: (g: GrantInput) => void
  ariaPrefix: string
}) {
  if (grants.length === 0) {
    return <p className="mt-2 text-sm text-theme-text-secondary">No namespaces granted yet.</p>
  }
  return (
    <ul className="mt-2 space-y-1.5">
      {grants.map(g => (
        <li key={`${g.cluster}/${g.namespace}`} className="flex items-center justify-between gap-3 rounded-md border border-theme-border bg-theme-elevated px-3 py-2">
          <span className="min-w-0 truncate text-sm text-theme-text-primary">
            <span className="text-theme-text-tertiary">{g.cluster} / </span>{g.namespace}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            <RoleBadge role={g.role} />
            {g.gated && <GatedBadge />}
            <button
              type="button"
              disabled={busy}
              onClick={() => onRevoke(g)}
              aria-label={`${ariaPrefix} ${g.cluster}/${g.namespace}`}
              className={iconButtonClass}
            ><Trash2 className="h-4 w-4" /></button>
          </span>
        </li>
      ))}
    </ul>
  )
}

// Expanded project: members (add / re-role / remove) and namespace
// associations in the project's own cluster. Every mutation reconciles
// cluster RoleBindings server-side immediately.
function ProjectDetail({ cluster, name, active }: { cluster: string; name: string; active: boolean }) {
  const queryClient = useQueryClient()
  const { data: members } = useQuery({
    queryKey: ['gateway-project-members', cluster, name],
    queryFn: () => fetchMembers(cluster, name),
    refetchInterval: active ? 5_000 : false,
  })
  const { data: namespaces } = useQuery({
    queryKey: ['gateway-project-namespaces', cluster, name],
    queryFn: () => fetchProjectNamespaces(cluster, name),
    refetchInterval: active ? 5_000 : false,
  })
  // Live cluster namespaces: associations can only pick what exists. Same
  // key/shape as the direct-grant form's dropdown (plain string[]).
  const { data: clusterNS, error: nsListError } = useQuery({
    queryKey: ['gateway-cluster-namespaces', cluster],
    queryFn: () => fetchClusterNamespaces(cluster),
    refetchInterval: active ? 5_000 : false,
  })

  const [memberName, setMemberName] = useState('')
  const [memberRole, setMemberRole] = useState<GrantRole>('readonly')
  const [nsName, setNsName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const run = async (fn: () => Promise<unknown>, keys: string[][]) => {
    setBusy(true)
    setError('')
    try {
      await fn()
      keys.forEach(queryKey => queryClient.invalidateQueries({ queryKey }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  // The Users section resolves effective grants from memberships AND
  // namespace associations, so both mutation kinds must refresh it too —
  // otherwise the user list keeps showing stale access until the next poll.
  const memberKeys = [['gateway-project-members', cluster, name], ['gateway-users']]
  const nsKeys = [['gateway-project-namespaces', cluster, name], ['gateway-users']]
  const base = `/api/clusters/${encodeURIComponent(cluster)}/projects/${encodeURIComponent(name)}`

  // Already-associated namespaces drop out of the picker; a stale selection
  // (revoked or deleted elsewhere) self-heals to the first available one.
  const available = (clusterNS ?? []).filter(ns => !(namespaces ?? []).includes(ns))
  const effNs = nsName && available.includes(nsName) ? nsName : available[0] ?? ''

  const handleAddMember = () => {
    const username = memberName.trim()
    if (!username || /\s/.test(username)) {
      setError('Enter the OIDC username (usually an email).')
      return
    }
    void run(async () => {
      await postJSON(`${base}/members`, { username, role: memberRole })
      setMemberName('')
    }, memberKeys)
  }

  const handleAddNamespace = () => {
    if (nsListError) {
      setError(nsListErrorText)
      return
    }
    if (!effNs) {
      setError('No more namespaces available in this cluster.')
      return
    }
    void run(async () => {
      await postJSON(`${base}/namespaces`, { namespace: effNs })
      setNsName('')
    }, nsKeys)
  }

  return (
    <div className="mt-2 space-y-4 border-t border-theme-border-subtle pt-3">
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}

      {/* Members */}
      <div>
        <h5 className={sectionTitleClass}>Members</h5>
        <p className="mt-1 text-xs text-theme-text-tertiary">
          Members reach every namespace below at their own role. SSO members are synced
          from OIDC groups at login; manual changes always win.
        </p>
        <ul className="mt-2 space-y-1.5">
          {(members ?? []).map(m => (
            <li key={m.username} className="flex items-center justify-between gap-3 rounded-md border border-theme-border bg-theme-elevated px-3 py-2">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm text-theme-text-primary">{m.username}</span>
                {m.source === 'sso' && (
                  <span className="shrink-0 rounded bg-theme-surface px-1.5 py-0.5 text-[11px] text-theme-text-tertiary" title="Synced from OIDC groups">SSO</span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="w-44">
                  <RoleSelect
                    value={m.role}
                    disabled={busy}
                    ariaLabel={`Role for ${m.username}`}
                    onChange={role => void run(
                      () => apiJSON(`${base}/members/${encodeURIComponent(m.username)}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ role }),
                      }),
                      memberKeys,
                    )}
                  />
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(
                    () => apiJSON(`${base}/members/${encodeURIComponent(m.username)}`, { method: 'DELETE' }),
                    memberKeys,
                  )}
                  aria-label={`Remove member ${m.username}`}
                  className={iconButtonClass}
                ><Trash2 className="h-4 w-4" /></button>
              </span>
            </li>
          ))}
        </ul>
        {(members ?? []).length === 0 && (
          <p className="mt-2 text-sm text-theme-text-secondary">No members yet.</p>
        )}
        <div className="mt-3 flex gap-2">
          <input
            className={inputClass}
            value={memberName}
            onChange={e => setMemberName(e.target.value)}
            placeholder="user@example.com"
            spellCheck={false}
            aria-label="New member username"
          />
          <span className="w-44 shrink-0">
            <RoleSelect value={memberRole} onChange={setMemberRole} ariaLabel="New member role" />
          </span>
          <button type="button" disabled={busy} onClick={handleAddMember} className={primaryButtonClass}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            Add member
          </button>
        </div>
      </div>

      {/* Namespace associations: pure scope, always this cluster */}
      <div>
        <h5 className={sectionTitleClass}>Namespaces</h5>
        <p className="mt-1 text-xs text-theme-text-tertiary">
          Namespaces this project can reach. Each member's access follows their member role:
          read-only maps to the built-in view role (no Secrets); ops maps to edit (read-write).
        </p>
        {(namespaces ?? []).length === 0 && (
          <p className="mt-2 text-sm text-theme-text-secondary">No namespaces granted yet.</p>
        )}
        <ul className="mt-2 space-y-1.5">
          {(namespaces ?? []).map(ns => (
            <li key={ns} className="flex items-center justify-between gap-3 rounded-md border border-theme-border bg-theme-elevated px-3 py-2">
              <span className="min-w-0 truncate text-sm text-theme-text-primary">{ns}</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(
                  () => apiJSON(`${base}/namespaces/${encodeURIComponent(ns)}`, { method: 'DELETE' }),
                  nsKeys,
                )}
                aria-label={`Revoke project namespace ${ns}`}
                className={iconButtonClass}
              ><Trash2 className="h-4 w-4" /></button>
            </li>
          ))}
        </ul>
        {nsListError && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{nsListErrorText}</p>}
        <div className="mt-3 flex gap-2">
          <select
            className={inputClass}
            value={effNs}
            onChange={e => setNsName(e.target.value)}
            disabled={busy || !!nsListError || available.length === 0}
            aria-label="Project namespace"
          >
            {available.length === 0 && <option value="">No more namespaces available</option>}
            {available.map(ns => <option key={ns} value={ns}>{ns}</option>)}
          </select>
          <button
            type="button"
            disabled={busy || !!nsListError || available.length === 0}
            onClick={handleAddNamespace}
            className={primaryButtonClass}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            Grant namespace
          </button>
        </div>
      </div>
    </div>
  )
}

// User overview: every known user with the admin flag and effective
// namespace access per cluster. Super-admin management lives here too —
// promote/revoke per row, or pre-provision an admin by username. Check
// users to bulk-add them to a project of the currently selected cluster.
function UsersSection({ active, cluster, projects }: { active: boolean; cluster: string; projects: Project[] }) {
  const queryClient = useQueryClient()
  const me = useGatewayAdminMe(true)
  const { data: users } = useQuery({
    queryKey: ['gateway-users'],
    queryFn: fetchUsers,
    refetchInterval: active ? 5_000 : false,
  })
  const [checked, setChecked] = useState<string[]>([])
  const [target, setTarget] = useState('')
  const [role, setRole] = useState<GrantRole>('readonly')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Super-admin roster state. /api/users includes every admin (even before
  // first login), so the admin count for the last-admin guard comes from
  // the same list — no separate /api/admins query.
  const [adminName, setAdminName] = useState('')
  const [adminBusy, setAdminBusy] = useState(false)
  const [adminError, setAdminError] = useState('')
  const [confirmingAdmin, setConfirmingAdmin] = useState<string | null>(null)
  const [deletingUser, setDeletingUser] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const adminCount = (users ?? []).filter(u => u.admin).length

  useEffect(() => {
    if (!deleteBusy && deletingUser && users && !users.some(user => user.username === deletingUser)) {
      setDeletingUser(null)
    }
  }, [deleteBusy, deletingUser, users])

  const runAdmin = async (fn: () => Promise<void>, self = false) => {
    setAdminError('')
    setAdminBusy(true)
    try {
      await fn()
      setConfirmingAdmin(null)
      queryClient.invalidateQueries({ queryKey: ['gateway-users'] })
      // Revoking yourself hides the admin-only tabs on the next /me refresh.
      if (self) queryClient.invalidateQueries({ queryKey: ['gateway-admin-me'] })
    } catch (e) {
      setAdminError(e instanceof Error ? e.message : String(e))
    } finally {
      setAdminBusy(false)
    }
  }

  const handleDeleteUser = async (username: string) => {
    setDeleteError('')
    setDeleteBusy(true)
    try {
      await apiJSON(`/api/users/${encodeURIComponent(username)}`, { method: 'DELETE' })
      await queryClient.cancelQueries({ queryKey: ['gateway-users'] })
      queryClient.setQueryData<GatewayUser[]>(['gateway-users'], previous => previous?.filter(user => user.username !== username))
      setChecked(previous => previous.filter(user => user !== username))
      setDeletingUser(null)
      for (const queryKey of [
        ['gateway-users'], ['gateway-project-members'], ['gateway-user-namespaces', username],
        ['gateway-mcp-all-tokens'], ['gateway-apply-requests'], ['gateway-quota-requests'],
      ]) {
        void queryClient.invalidateQueries({ queryKey })
      }
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : String(e))
    } finally {
      setDeleteBusy(false)
    }
  }

  const handleAddAdmin = () => {
    const username = adminName.trim()
    if (!username || /\s/.test(username)) {
      setAdminError('Enter the OIDC username (usually an email).')
      return
    }
    void runAdmin(async () => {
      await addAdmin(username)
      setAdminName('')
    })
  }

  // A deleted target project self-heals to the first one in the cluster.
  const effTarget = target && projects.some(p => p.name === target) ? target : projects[0]?.name ?? ''

  const toggle = (username: string) => {
    setChecked(prev => prev.includes(username) ? prev.filter(u => u !== username) : [...prev, username])
  }

  const handleAdd = async () => {
    setError('')
    if (checked.length === 0) return
    if (!cluster) {
      setError('Adopt a cluster first (Multi-Cluster tab).')
      return
    }
    if (!effTarget) {
      setError('Create a project first in the selected cluster.')
      return
    }
    setBusy(true)
    const failed: string[] = []
    for (const username of checked) {
      try {
        await postJSON(`/api/clusters/${encodeURIComponent(cluster)}/projects/${encodeURIComponent(effTarget)}/members`, { username, role })
      } catch {
        failed.push(username)
      }
    }
    setBusy(false)
    queryClient.invalidateQueries({ queryKey: ['gateway-users'] })
    queryClient.invalidateQueries({ queryKey: ['gateway-project-members', cluster, effTarget] })
    if (failed.length > 0) {
      setError(`Failed to add: ${failed.join(', ')}`)
      setChecked(failed)
    } else {
      setChecked([])
    }
  }

  return (
    <div className="border-t border-theme-border-subtle pt-4">
      <h4 className={sectionTitleClass}>Users</h4>
      <p className="mt-1 text-xs text-theme-text-tertiary">
        Everyone the gateway knows — super admins and each user's effective namespace access per
        cluster. Make or revoke super admins here, or select users to add them to a project in the
        selected cluster.
      </p>
      {error && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{error}</p>}
      {adminError && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{adminError}</p>}
      {(users ?? []).length === 0 && (
        <p className="mt-2 text-sm text-theme-text-secondary">No users yet — users appear after their first login or when granted access.</p>
      )}
      <ul className="mt-2 space-y-1.5">
        {(users ?? []).map(u => (
          <li key={u.username} className="rounded-md border border-theme-border bg-theme-elevated px-3 py-2">
            <div className="flex items-start gap-2.5">
              <input
                type="checkbox"
                className="mt-1 h-3.5 w-3.5 shrink-0 accent-skyhook-600"
                checked={checked.includes(u.username)}
                onChange={() => toggle(u.username)}
                aria-label={`Select user ${u.username}`}
              />
              <div className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium text-theme-text-primary">
                    {u.username}
                    {u.username === me?.username && <span className="ml-1.5 text-[11px] font-normal text-theme-text-tertiary">(you)</span>}
                  </span>
                  {u.admin && (
                    <span
                      className="shrink-0 rounded bg-skyhook-600/15 px-1.5 py-0.5 text-[11px] font-medium text-skyhook-600 dark:text-skyhook-300"
                      title="Super admin — cluster-admin in every adopted cluster"
                    >Admin</span>
                  )}
                </span>
                {u.admin ? (
                  <p className="mt-1 text-[11px] text-theme-text-tertiary">cluster-admin in every adopted cluster</p>
                ) : u.grants.length === 0 ? (
                  <p className="mt-1 text-[11px] text-theme-text-tertiary">No namespace access yet.</p>
                ) : (
                  <span className="mt-1 flex flex-wrap gap-1.5">
                    {u.grants.map(g => (
                      <span
                        key={`${g.cluster}/${g.namespace}`}
                        className="inline-flex items-center gap-1 rounded border border-theme-border-subtle bg-theme-surface px-1.5 py-0.5 text-[11px] text-theme-text-secondary"
                      >
                        <span data-no-translate>{g.cluster}/{g.namespace}</span>
                        <RoleBadge role={g.role} />
                        {g.gated && <GatedBadge />}
                      </span>
                    ))}
                  </span>
                )}
              </div>
              {/* Super-admin toggle: revoke needs confirmation and can never
                  remove the last admin; promotion applies immediately. */}
              {confirmingAdmin === u.username ? (
                <span className="flex shrink-0 items-center gap-2 text-xs">
                  <span className="text-theme-text-secondary">Revoke super admin?</span>
                  <button
                    type="button"
                    disabled={adminBusy}
                    onClick={() => void runAdmin(() => removeAdmin(u.username), u.username === me?.username)}
                    className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-500 disabled:opacity-50"
                  >Remove</button>
                  <button
                    type="button"
                    disabled={adminBusy}
                    onClick={() => setConfirmingAdmin(null)}
                    className="rounded border border-theme-border px-2 py-1 text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
                  >Cancel</button>
                </span>
              ) : u.admin ? (
                <button
                  type="button"
                  disabled={adminBusy || deletingUser !== null || adminCount <= 1}
                  onClick={() => { setConfirmingAdmin(u.username); setAdminError('') }}
                  aria-label={`Remove admin ${u.username}`}
                  title={adminCount <= 1 ? 'The last super admin cannot be removed' : undefined}
                  className="shrink-0 rounded border border-theme-border px-2 py-1 text-xs text-theme-text-secondary hover:text-red-500 disabled:opacity-50"
                >Revoke admin</button>
              ) : (
                <button
                  type="button"
                  disabled={adminBusy || deletingUser !== null}
                  onClick={() => void runAdmin(() => addAdmin(u.username))}
                  aria-label={`Make admin ${u.username}`}
                  className="shrink-0 rounded border border-theme-border px-2 py-1 text-xs text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
                >Make admin</button>
              )}
              {me?.username && u.username !== me.username && (!u.admin || adminCount > 1) && (
                <button
                  type="button"
                  disabled={deleteBusy || deletingUser !== null || confirmingAdmin !== null || adminBusy || busy}
                  onClick={() => { setDeletingUser(u.username); setDeleteError('') }}
                  aria-label={`Delete user ${u.username}`}
                  title="Delete user"
                  className={iconButtonClass}
                ><Trash2 className="h-4 w-4" /></button>
              )}
            </div>
            {deletingUser === u.username && (
              <div className="mt-2 space-y-2 border-t border-theme-border-subtle pt-2">
                <p className="text-xs text-theme-text-secondary">Delete this user from Radar? Their grants and API tokens will be removed. If they can still sign in through SSO, Radar will register them again.</p>
                {deleteError && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{deleteError}</p>}
                <div className="flex gap-2 text-xs">
                  <button type="button" disabled={deleteBusy} onClick={() => void handleDeleteUser(u.username)} className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-500 disabled:opacity-50">Delete user</button>
                  <button type="button" disabled={deleteBusy} onClick={() => setDeletingUser(null)} className="rounded border border-theme-border px-2 py-1 text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50">Cancel</button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {/* Pre-provision an admin who has never signed in and holds no grants
          — they are not in the list above yet. */}
      <div className="mt-3 flex gap-2">
        <input
          className={inputClass}
          value={adminName}
          onChange={e => setAdminName(e.target.value)}
          placeholder="user@example.com"
          spellCheck={false}
          aria-label="New super admin username"
        />
        <button type="button" disabled={adminBusy || deletingUser !== null} onClick={handleAddAdmin} className={primaryButtonClass}>
          {adminBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
          Add admin
        </button>
      </div>
      <p className="mt-1 text-[11px] text-theme-text-tertiary">
        Add a super admin by OIDC username — they don't need to have signed in yet. The first user
        to sign in was registered automatically.
      </p>
      {checked.length > 0 && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-theme-text-secondary">{checked.length} selected</p>
          <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
            <select
              className={inputClass}
              value={effTarget}
              onChange={e => setTarget(e.target.value)}
              aria-label="Target project"
            >
              {projects.length === 0 && <option value="">No projects in this cluster</option>}
              {projects.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}
            </select>
            <RoleSelect value={role} onChange={setRole} ariaLabel="Bulk member role" />
            <button type="button" disabled={busy || deletingUser !== null} onClick={handleAdd} className={primaryButtonClass}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              Add to project
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// Direct user → namespace grants, independent of any project membership.
function UserGrantsSection({ active }: { active: boolean }) {
  const queryClient = useQueryClient()
  const [username, setUsername] = useState('')
  const [loaded, setLoaded] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const { data: grants } = useQuery({
    queryKey: ['gateway-user-namespaces', loaded],
    queryFn: () => fetchUserNamespaces(loaded),
    enabled: loaded !== '',
    refetchInterval: active && loaded !== '' ? 5_000 : false,
  })
  const { data: clusters } = useQuery({
    queryKey: ['gateway-cluster-names'],
    queryFn: fetchClusterNames,
  })

  const load = () => {
    setError('')
    const u = username.trim()
    if (!u || /\s/.test(u)) {
      setError('Enter the OIDC username (usually an email).')
      return
    }
    setLoaded(u)
  }

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
      queryClient.invalidateQueries({ queryKey: ['gateway-user-namespaces', loaded] })
      // Direct grants feed the Users section's effective-access badges.
      queryClient.invalidateQueries({ queryKey: ['gateway-users'] })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const base = `/api/users/${encodeURIComponent(loaded)}/namespaces`

  return (
    <div className="border-t border-theme-border-subtle pt-4">
      <h4 className={sectionTitleClass}>Direct user grants</h4>
      <p className="mt-1 text-xs text-theme-text-tertiary">
        Grant one user access to specific namespaces without a project. Where both apply, the highest
        role wins.
      </p>
      {error && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-3 flex gap-2">
        <input
          className={inputClass}
          value={username}
          onChange={e => setUsername(e.target.value)}
          placeholder="user@example.com"
          spellCheck={false}
          aria-label="Grant username"
        />
        <button type="button" onClick={load} className={primaryButtonClass}>Load grants</button>
      </div>
      {loaded !== '' && (
        <div className="mt-3">
          <p className="text-xs text-theme-text-secondary">Grants for <span className="font-medium text-theme-text-primary">{loaded}</span></p>
          <NamespaceGrantRows
            grants={grants ?? []}
            busy={busy}
            ariaPrefix="Revoke user namespace"
            onRevoke={g => void run(
              () => apiJSON(`${base}/${encodeURIComponent(g.cluster)}/${encodeURIComponent(g.namespace)}`, { method: 'DELETE' }),
            )}
          />
          <NamespaceGrantForm
            clusters={clusters ?? []}
            busy={busy}
            submitLabel="Grant to user"
            ariaPrefix="User namespace"
            onSubmit={async g => {
              await postJSON(base, g)
              queryClient.invalidateQueries({ queryKey: ['gateway-user-namespaces', loaded] })
              queryClient.invalidateQueries({ queryKey: ['gateway-users'] })
            }}
          />
        </div>
      )}
    </div>
  )
}

/**
 * Settings → Access: the user–project–namespace authorization model. Pick a
 * cluster first — projects live inside one cluster and tie members to its
 * namespaces; users can also hold direct (cluster, namespace) grants. Every
 * change reconciles the clusters' RoleBindings immediately — no restart.
 * Super-admin-only, like the Multi-Cluster tab.
 */
export function GatewayAccessSettings({ active }: { active: boolean }) {
  const queryClient = useQueryClient()
  const me = useGatewayAdminMe(true)
  const { data: clusters } = useQuery({
    // Dedicated key: GatewayClustersSettings caches GatewayCluster[] objects
    // under ['gateway-clusters'] (all settings tabpanels stay mounted), and
    // mixing shapes under one key crashes React when rendering option children.
    queryKey: ['gateway-cluster-names'],
    queryFn: fetchClusterNames,
  })
  const [cluster, setCluster] = useState<string | null>(null)
  // Fall back to the first adopted cluster; a removed selection self-heals.
  const effCluster = cluster && (clusters ?? []).includes(cluster) ? cluster : (clusters ?? [])[0] ?? ''
  const { data: projects, isLoading, error } = useQuery({
    queryKey: ['gateway-projects', effCluster],
    queryFn: () => fetchProjects(effCluster),
    enabled: me?.admin === true && effCluster !== '',
    refetchInterval: active ? 5_000 : false,
  })

  const [selected, setSelected] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  const [confirming, setConfirming] = useState<string | null>(null)
  const [removeError, setRemoveError] = useState('')
  // Default ON: a project without any namespace association grants its
  // members nothing (pure scope), which read as "permissions didn't work".
  // Same-name link by default matches the mental model; still opt-out-able.
  const [autoNs, setAutoNs] = useState(true)
  const [createNotice, setCreateNotice] = useState('')

  if (me && !me.admin) {
    return (
      <p className="text-sm text-theme-text-secondary">
        Access management is restricted to gateway super admins.
      </p>
    )
  }

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['gateway-projects', effCluster] })

  const switchCluster = (c: string) => {
    setCluster(c)
    setSelected(null)
    setConfirming(null)
    setFormError('')
    setRemoveError('')
    setCreateNotice('')
  }

  const handleCreate = async () => {
    setFormError('')
    setCreateNotice('')
    const trimmed = name.trim()
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(trimmed)) {
      setFormError('Name must be lowercase letters, digits and dashes.')
      return
    }
    // With auto-namespace on, the project name doubles as a namespace name.
    if (autoNs && !/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(trimmed)) {
      setFormError('With auto-namespace on, the name must also be a valid namespace name (no trailing dash).')
      return
    }
    setBusy(true)
    try {
      const body: Record<string, unknown> = { name: trimmed, description: description.trim() }
      if (autoNs) {
        body.autoNamespace = true
      }
      const res = await postJSON(`/api/clusters/${encodeURIComponent(effCluster)}/projects`, body) as { namespaceResult?: string }
      // The project exists even when the namespace ensure failed — surface, don't hide.
      const result = res?.namespaceResult ?? ''
      if (result.startsWith('error:')) {
        setCreateNotice(`Project created, but auto-namespace failed: ${result}`)
      }
      setName(''); setDescription('')
      refresh()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (project: string) => {
    setRemoveError('')
    setBusy(true)
    try {
      await apiJSON(`/api/clusters/${encodeURIComponent(effCluster)}/projects/${encodeURIComponent(project)}`, { method: 'DELETE' })
      setConfirming(null)
      if (selected === project) setSelected(null)
      refresh()
    } catch (e) {
      setRemoveError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  // Opening a project swaps the list for a detail view with a back crumb.
  // If the project disappears from a refetch (deleted elsewhere), fall back.
  const detailName = selected !== null && (projects ?? []).some(p => p.name === selected) ? selected : null

  return (
    <div className="space-y-5">
      {/* Cluster first: projects live inside one adopted cluster. */}
      <div>
        <h4 className={sectionTitleClass}>Projects</h4>
        <p className="mt-1 text-xs text-theme-text-tertiary">
          A project ties members to namespaces in this cluster. Open a project to manage its members
          and namespaces.
        </p>
        <select
          className={clsx(inputClass, 'mt-2 max-w-xs')}
          value={effCluster}
          onChange={e => switchCluster(e.target.value)}
          aria-label="Access cluster"
        >
          {(clusters ?? []).length === 0 && <option value="">No clusters adopted</option>}
          {(clusters ?? []).map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        {(clusters ?? []).length === 0 && (
          <p className="mt-2 text-sm text-theme-text-secondary">Adopt a cluster first (Multi-Cluster tab).</p>
        )}
      </div>

      {/* Projects: the list, or the opened project's detail */}
      {effCluster !== '' && (
      <div>
        {detailName !== null && (
          <>
            <div className="flex items-center gap-1.5 text-sm">
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-label="Back to projects"
                className="flex items-center gap-0.5 rounded px-1 py-0.5 text-theme-text-secondary hover:text-theme-text-primary"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Projects
              </button>
              <span className="text-theme-text-tertiary">/</span>
              <span className="font-medium text-theme-text-primary">{detailName}</span>
            </div>
            <ProjectDetail cluster={effCluster} name={detailName} active={active} />
          </>
        )}
        {detailName === null && (<>
        {error && (
          <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
            Can't reach the gateway's project list. Sign in again if your session expired.
          </p>
        )}
        {isLoading && !projects && (
          <p className="mt-2 flex items-center gap-2 text-sm text-theme-text-secondary"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…</p>
        )}
        {projects && projects.length === 0 && (
          <p className="mt-2 text-sm text-theme-text-secondary">No projects yet — create one below.</p>
        )}
        {removeError && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{removeError}</p>}
        <ul className="mt-2 space-y-1.5">
          {(projects ?? []).map(p => (
            <li key={p.name} className="rounded-md border border-theme-border bg-theme-elevated px-3 py-2">
              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setSelected(p.name)}
                  className="flex min-w-0 items-center gap-1.5 text-left"
                  aria-label={`Open project ${p.name}`}
                >
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-theme-text-tertiary" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-theme-text-primary">{p.name}</span>
                    {p.description && <span className="block truncate text-[11px] text-theme-text-tertiary">{p.description}</span>}
                  </span>
                </button>
                {confirming === p.name ? (
                  <span className="flex shrink-0 items-center gap-2 text-xs">
                    <span className="text-theme-text-secondary">Delete project & all its grants?</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleDelete(p.name)}
                      className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-500 disabled:opacity-50"
                    >Remove</button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirming(null)}
                      className="rounded border border-theme-border px-2 py-1 text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
                    >Cancel</button>
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => { setConfirming(p.name); setRemoveError('') }}
                    aria-label={`Remove project ${p.name}`}
                    className={iconButtonClass}
                  ><Trash2 className="h-4 w-4" /></button>
                )}
              </div>
            </li>
          ))}
        </ul>
        <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <input
            className={inputClass}
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="team-a"
            spellCheck={false}
            aria-label="New project name"
          />
          <input
            className={inputClass}
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="Optional description"
            aria-label="New project description"
          />
          <button type="button" disabled={busy} onClick={handleCreate} className={primaryButtonClass}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            Create project
          </button>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-theme-text-secondary">
            <button
              type="button"
              role="switch"
              aria-checked={autoNs}
              aria-label="Auto-link same-name namespace"
              onClick={() => setAutoNs(!autoNs)}
              className={clsx(
                'relative w-9 h-5 shrink-0 rounded-full transition-colors',
                autoNs ? 'bg-skyhook-600' : 'bg-theme-elevated border border-theme-border',
              )}
            >
              <span
                className={clsx(
                  'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform shadow-sm',
                  autoNs && 'translate-x-4',
                )}
              />
            </button>
            Auto-link same-name namespace in this cluster (created if missing)
          </label>
        </div>
        {formError && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{formError}</p>}
        {createNotice && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{createNotice}</p>}
        </>)}
      </div>
      )}

      <UsersSection active={active} cluster={effCluster} projects={projects ?? []} />

      <UserGrantsSection active={active} />
    </div>
  )
}