import { useId, useState, type FormEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Database, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { Input } from '@skyhook-io/k8s-ui'
import { DialogPortal } from '@skyhook-io/k8s-ui/components/ui/DialogPortal'
import { formatRelativeAgeTime } from '@skyhook-io/k8s-ui/utils/format'
import { apiFetch, useHelmRepositories, useUpdateRepositorySilent } from '@radar-web/api/client'
import { getApiBase } from '@radar-web/api/config'
import type { HelmRepository } from '@radar-web/types'
import { useGatewayAdminMe } from './GatewayClustersSettings'

const secondaryButton = 'inline-flex items-center gap-1.5 rounded-md border border-theme-border px-2.5 py-1.5 text-sm text-theme-text-secondary hover:bg-theme-hover hover:text-theme-text-primary disabled:opacity-50'

async function changeRepository(method: 'POST' | 'DELETE', entry: Pick<HelmRepository, 'name' | 'url'>) {
  const response = await apiFetch(`${getApiBase()}/helm/repositories`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entry),
  })
  if (response.ok) return
  const message = (await response.text()).trim()
  let detail: string | undefined
  try { detail = (JSON.parse(message) as { error?: string } | null)?.error } catch { /* 网关授权拒绝也可能返回纯文本。 */ }
  throw new Error(detail || message || `HTTP ${response.status}`)
}

export function GatewayHelmRepositories({ onRemoved }: { onRemoved: (name: string) => void }) {
  const canManage = useGatewayAdminMe(true)?.admin === true
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={secondaryButton}>
        <Database className="h-4 w-4" aria-hidden="true" />
        {canManage ? 'Manage repositories' : 'View repositories'}
      </button>
      {open && <HelmRepositoryDialog canManage={canManage} onClose={() => setOpen(false)} onRemoved={onRemoved} />}
    </>
  )
}

function HelmRepositoryDialog({ canManage, onClose, onRemoved }: {
  canManage: boolean
  onClose: () => void
  onRemoved: (name: string) => void
}) {
  const titleId = useId()
  const queryClient = useQueryClient()
  const { data: repositories, isLoading, isError, refetch } = useHelmRepositories()
  const refresh = useUpdateRepositorySilent()
  const [name, setName] = useState('')
  const [url, setURL] = useState('')
  const [confirm, setConfirm] = useState<HelmRepository | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name.trim()) && name.trim() !== 'all'

  async function run(key: string, operation: () => Promise<unknown>, success: string) {
    if (pending) return
    setMessage('')
    setError('')
    setPending(key)
    try {
      await operation()
      setMessage(success)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPending(null)
    }
  }

  async function syncCatalog() {
    const keys = ['helm-repositories', 'helm-charts', 'helm-chart-detail', 'helm-source-status', 'helm-source-versions', 'helm-upgrade-info']
    await Promise.all(keys.map(key => queryClient.invalidateQueries({ queryKey: [key] })))
  }

  function add(event: FormEvent) {
    event.preventDefault()
    if (!canManage || !validName || !url.trim()) return
    void run('add', async () => {
      await changeRepository('POST', { name: name.trim(), url: url.trim() })
      setName('')
      setURL('')
      await syncCatalog()
    }, 'Helm repository added.')
  }

  function remove(entry: HelmRepository) {
    if (!canManage) return
    void run('remove', async () => {
      await changeRepository('DELETE', { name: entry.name, url: entry.url })
      setConfirm(null)
      onRemoved(entry.name)
      await syncCatalog()
    }, 'Helm repository removed.')
  }

  return (
    <DialogPortal open onClose={onClose} closable={!pending} ariaLabelledBy={titleId} className="w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden">
      <header className="shrink-0 border-b border-theme-border px-5 py-4">
        <div className="flex items-center justify-between gap-3">
          <h2 id={titleId} className="flex items-center gap-2 font-semibold text-theme-text-primary">
            <Database className="h-4 w-4 text-accent-text" aria-hidden="true" />
            Helm repositories
          </h2>
          <button type="button" aria-label="Close" onClick={onClose} disabled={!!pending} className="rounded p-1 text-theme-text-secondary hover:bg-theme-hover disabled:opacity-50">
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <p className="mt-2 text-sm text-theme-text-secondary">Repositories are shared by users of the current cluster.</p>
      </header>

      <div className="min-h-0 overflow-y-auto px-5 py-4">
        {canManage && (
          <form onSubmit={add} className="mb-4 rounded-lg border border-theme-border bg-theme-elevated/50 p-3">
            <div className="grid grid-cols-[minmax(7rem,1fr)_minmax(12rem,2fr)_auto] items-end gap-2 phone:grid-cols-1">
              <label className="text-xs font-medium text-theme-text-secondary">
                Repository name
                <Input value={name} onChange={e => setName(e.target.value)} placeholder="jetstack" required maxLength={128} className="mt-1 w-full" disabled={!!pending} />
              </label>
              <label className="text-xs font-medium text-theme-text-secondary">
                Repository address
                <Input type="url" value={url} onChange={e => setURL(e.target.value)} placeholder="https://charts.jetstack.io" required className="mt-1 w-full" disabled={!!pending} />
              </label>
              <button type="submit" disabled={!!pending || !validName || !url.trim()} className="btn-brand inline-flex min-h-8 items-center justify-center gap-1.5 px-3 py-1.5 text-sm disabled:opacity-50">
                {pending === 'add' ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Plus className="h-4 w-4" aria-hidden="true" />}
                {pending === 'add' ? 'Checking index…' : 'Add repository'}
              </button>
            </div>
            <p className="mt-2 text-xs text-theme-text-tertiary">Use a public HTTP(S) address without credentials. Radar verifies the index before saving.</p>
            {name.trim() && !validName && <p className="mt-1 text-xs text-warning-text">Use letters, numbers, dots, underscores or hyphens. Start with a letter or number; “all” is reserved.</p>}
          </form>
        )}
        {error && <p role="alert" className="mb-3 rounded-md border border-red-500/40 px-3 py-2 text-sm text-red-400">{error}</p>}
        {message && <p role="status" className="mb-3 text-sm text-theme-text-secondary">{message}</p>}
        {isLoading ? (
          <p role="status" className="py-5 text-sm text-theme-text-secondary">Loading repositories…</p>
        ) : isError && !repositories ? (
          <div className="flex items-center justify-between gap-2 py-4 text-sm text-theme-text-secondary">
            <p role="alert">Could not load Helm repositories.</p>
            <button type="button" onClick={() => void refetch()} className={secondaryButton}>Retry</button>
          </div>
        ) : !repositories?.length ? (
          <p className="rounded-lg border border-dashed border-theme-border py-6 text-center text-sm text-theme-text-secondary">No Helm repositories configured.</p>
        ) : (
          <ul className="divide-y divide-theme-border rounded-lg border border-theme-border">
            {repositories.map(entry => (
              <li key={entry.name} className="px-3 py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span data-no-translate className="break-all text-sm font-medium text-theme-text-primary">{entry.name}</span>
                      <span className="text-xs text-theme-text-tertiary">{entry.lastUpdated && !entry.lastUpdated.startsWith('0001-') ? formatRelativeAgeTime(entry.lastUpdated) : 'Index not cached'}</span>
                    </div>
                    <div data-no-translate className="mt-0.5 break-all font-mono text-xs text-theme-text-secondary">{entry.url}</div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <button type="button" title="Refresh index" aria-label="Refresh index" disabled={!!pending} className={secondaryButton}
                      onClick={() => void run(`refresh:${entry.name}`, () => refresh.mutateAsync(entry.name), 'Repository index refreshed.')}>
                      <RefreshCw className={`h-4 w-4 ${pending === `refresh:${entry.name}` ? 'animate-spin' : ''}`} aria-hidden="true" />
                    </button>
                    {canManage && <button type="button" title="Remove repository" aria-label="Remove repository" disabled={!!pending} className={secondaryButton}
                      onClick={() => { setError(''); setMessage(''); setConfirm(entry) }}>
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>}
                  </div>
                </div>
                {canManage && confirm?.name === entry.name && (
                  <div className="mt-3 rounded-md border border-theme-border bg-theme-elevated px-3 py-2 text-sm">
                    <p className="text-theme-text-secondary">Installed Releases are not uninstalled, but future Chart lookups or upgrades may fail.</p>
                    <div className="mt-2 flex justify-end gap-2">
                      <button type="button" disabled={!!pending} onClick={() => setConfirm(null)} className={secondaryButton}>Cancel</button>
                      <button type="button" disabled={!!pending} onClick={() => remove(confirm)} className="rounded-md border border-red-500/50 px-2.5 py-1.5 text-sm font-medium text-red-400 hover:bg-red-500/10 disabled:opacity-50">
                        Confirm removal
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      {!canManage && <footer className="shrink-0 border-t border-theme-border px-5 py-3 text-xs text-theme-text-tertiary">Only gateway super admins can add or remove repositories.</footer>}
    </DialogPortal>
  )
}
