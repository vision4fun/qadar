import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Loader2, Plus, Trash2 } from 'lucide-react'
import { clsx } from 'clsx'
import { copyText } from '@skyhook-io/k8s-ui/utils/clipboard'
import { useGatewayAdminMe } from './GatewayClustersSettings'

// Token management for the MCP setup dialog (gateway-only, injected via
// ui/patches.ts) — the single management surface, deliberately not in
// Settings: the dialog is where users configure MCP clients, so credentials
// live here too.
interface APIToken {
  id: string
  name: string
  username: string
  createdAt: string
  expiresAt?: string
  lastUsedAt?: string
}

// Management API lives at the origin root (session-only), outside every
// cluster's base path — fetch verbatim, same contract as GatewayAccessSettings.
async function apiJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', ...init })
  if (!res.ok) throw new Error((await res.text()).trim() || `request failed: ${res.status}`)
  return (await res.json()) as T
}

async function fetchTokens(url: string): Promise<APIToken[]> {
  const data = await apiJSON<{ tokens?: APIToken[] }>(url)
  if (!Array.isArray(data.tokens)) throw new Error('gateway tokens: unexpected response shape')
  return data.tokens
}

const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'

const EXPIRY_OPTIONS = [
  { days: 0, label: 'No expiry' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 365, label: '1 year' },
]

function fmtDate(iso?: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString()
}

// Copy affordance matching the dialog's own CopyButton semantics: copyText
// falls back on plain-HTTP origins, and a failed copy must not claim success.
function CopyAffordance({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => {
        void copyText(text).then(ok => {
          if (!ok) return
          setCopied(true)
          setTimeout(() => setCopied(false), 2000)
        })
      }}
      className="shrink-0 rounded p-1.5 text-theme-text-tertiary hover:bg-theme-elevated hover:text-theme-text-secondary"
    >{copied ? <Check className="h-4 w-4 text-green-500" /> : <Copy className="h-4 w-4" />}</button>
  )
}

// One-time secret panel: besides the raw token and header, it renders a
// ready-to-paste mcpServers config with the Authorization header embedded —
// the exact shape the dialog's Cursor/Cline entries use, plus credentials.
function CreatedPanel({ plaintext, mcpUrl, onDismiss }: { plaintext: string; mcpUrl: string; onDismiss: () => void }) {
  const header = `Authorization: Bearer ${plaintext}`
  const config = JSON.stringify({
    mcpServers: { radar: { url: mcpUrl, headers: { Authorization: `Bearer ${plaintext}` } } },
  }, null, 2)
  return (
    <div className="mt-3 space-y-2 rounded-md border border-skyhook-600/40 bg-skyhook-600/5 px-3 py-3">
      <p className="text-xs font-medium text-theme-text-primary">
        Copy the token now — it is shown only once and cannot be recovered later.
      </p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all truncate rounded bg-theme-surface px-2 py-1.5 font-mono text-xs text-theme-text-primary">{plaintext}</code>
        <CopyAffordance text={plaintext} label="Copy token" />
      </div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all truncate rounded bg-theme-surface px-2 py-1.5 font-mono text-xs text-theme-text-primary">{header}</code>
        <CopyAffordance text={header} label="Copy authorization header" />
      </div>
      <p className="text-[11px] text-theme-text-tertiary">
        Ready-to-use client config (for clients that accept headers in mcpServers):
      </p>
      <div className="relative">
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-theme-well px-3 py-2.5 font-mono text-xs text-theme-text-secondary">{config}</pre>
        <span className="absolute top-2 right-2"><CopyAffordance text={config} label="Copy client config" /></span>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="rounded border border-theme-border px-2 py-1 text-xs text-theme-text-secondary hover:text-theme-text-primary"
      >Done — I saved the token</button>
    </div>
  )
}

/**
 * MCP dialog credentials section: list/create/revoke the signed-in user's
 * personal access tokens — the only token management surface (no Settings
 * tab). A token acts as its issuer (cluster RBAC applies) and revocation is
 * immediate. Super admins additionally see and revoke everyone's tokens.
 */
export function GatewayMcpTokens({ open, mcpUrl }: { open: boolean; mcpUrl: string }) {
  const queryClient = useQueryClient()
  const me = useGatewayAdminMe(open)
  // Keys namespaced to this dialog: it mounts/unmounts freely — keep its
  // cache lifecycle independent of any other gateway panel.
  const { data: tokens } = useQuery({
    queryKey: ['gateway-mcp-tokens'],
    queryFn: () => fetchTokens('/api/me/tokens'),
    enabled: open,
    refetchInterval: open ? 10_000 : false,
  })
  const { data: allTokens } = useQuery({
    queryKey: ['gateway-mcp-all-tokens'],
    queryFn: () => fetchTokens('/api/tokens'),
    enabled: open && me?.admin === true,
    refetchInterval: open && me?.admin === true ? 10_000 : false,
  })

  const [name, setName] = useState('')
  const [days, setDays] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState('')
  const [confirming, setConfirming] = useState<string | null>(null)

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['gateway-mcp-tokens'] })
    queryClient.invalidateQueries({ queryKey: ['gateway-mcp-all-tokens'] })
  }

  const handleCreate = async () => {
    setError('')
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 100) {
      setError('Enter a token name (max 100 characters).')
      return
    }
    setBusy(true)
    try {
      const res = await apiJSON<{ plaintext?: string }>('/api/me/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed, expiresInDays: days }),
      })
      if (!res.plaintext) throw new Error('gateway tokens: missing plaintext in create response')
      setCreated(res.plaintext)
      setName('')
      refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (url: string) => {
    setError('')
    setBusy(true)
    try {
      await apiJSON(url, { method: 'DELETE' })
      setConfirming(null)
      refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2">
      <h4 className="text-sm font-semibold text-theme-text-primary">API tokens</h4>
      <p className="text-xs text-theme-text-tertiary leading-relaxed">
        This gateway requires a personal access token for MCP clients. A token acts as you —
        your cluster permissions apply — and stops working the moment you revoke it.
      </p>
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
      {created && <CreatedPanel plaintext={created} mcpUrl={mcpUrl} onDismiss={() => setCreated('')} />}
      {(tokens ?? []).length === 0 && !created && (
        <p className="text-sm text-theme-text-secondary">No tokens yet — create one below.</p>
      )}
      <ul className="space-y-1.5">
        {(tokens ?? []).map(t => (
          <li key={t.id} className="flex items-center justify-between gap-3 rounded-md border border-theme-border bg-theme-elevated px-3 py-2">
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium text-theme-text-primary">{t.name}</span>
              <span className="block truncate text-[11px] text-theme-text-tertiary">
                Created {fmtDate(t.createdAt)}
                {' · '}{t.expiresAt ? `Expires ${fmtDate(t.expiresAt)}` : 'No expiry'}
                {' · '}{t.lastUsedAt ? `Last used ${fmtDate(t.lastUsedAt)}` : 'Never used'}
              </span>
            </span>
            {confirming === t.id ? (
              <span className="flex shrink-0 items-center gap-2 text-xs">
                <span className="text-theme-text-secondary">Revoke this token?</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void revoke(`/api/me/tokens/${encodeURIComponent(t.id)}`)}
                  className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-500 disabled:opacity-50"
                >Revoke</button>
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
                onClick={() => { setConfirming(t.id); setError('') }}
                aria-label={`Revoke token ${t.name}`}
                className="shrink-0 rounded p-1.5 text-theme-text-tertiary hover:bg-theme-surface hover:text-red-500 disabled:opacity-50"
              ><Trash2 className="h-4 w-4" /></button>
            )}
          </li>
        ))}
      </ul>
      <div className="grid gap-2 sm:grid-cols-[1fr_auto_auto]">
        <input
          className={inputClass}
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder="mcp-laptop"
          spellCheck={false}
          aria-label="New token name"
        />
        <select
          className={clsx(inputClass, 'w-32')}
          value={days}
          onChange={e => setDays(Number(e.target.value))}
          aria-label="Token expiry"
        >
          {EXPIRY_OPTIONS.map(o => <option key={o.days} value={o.days}>{o.label}</option>)}
        </select>
        <button
          type="button"
          disabled={busy}
          onClick={handleCreate}
          className="flex shrink-0 items-center gap-1.5 rounded-md bg-skyhook-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-skyhook-500 disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
          Create token
        </button>
      </div>
      {me?.admin === true && (
        <div className="border-t border-theme-border-subtle pt-3">
          <h4 className="text-sm font-semibold text-theme-text-primary">All users' tokens</h4>
          <p className="mt-1 text-xs text-theme-text-tertiary leading-relaxed">
            Every live token across the gateway. Revoke here to cut off a lost or leaked credential immediately.
          </p>
          {(allTokens ?? []).length === 0 && (
            <p className="mt-2 text-sm text-theme-text-secondary">No tokens issued yet.</p>
          )}
          <ul className="mt-2 space-y-1.5">
            {(allTokens ?? []).map(t => (
              <li key={t.id} className="flex items-center justify-between gap-3 rounded-md border border-theme-border bg-theme-elevated px-3 py-2">
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-theme-text-primary">{t.name}</span>
                  <span className="block truncate text-[11px] text-theme-text-tertiary">
                    <span className="text-theme-text-secondary">{t.username} · </span>
                    Created {fmtDate(t.createdAt)}
                    {' · '}{t.expiresAt ? `Expires ${fmtDate(t.expiresAt)}` : 'No expiry'}
                    {' · '}{t.lastUsedAt ? `Last used ${fmtDate(t.lastUsedAt)}` : 'Never used'}
                  </span>
                </span>
                {confirming === `all:${t.id}` ? (
                  <span className="flex shrink-0 items-center gap-2 text-xs">
                    <span className="text-theme-text-secondary">Revoke this token?</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void revoke(`/api/tokens/${encodeURIComponent(t.id)}`)}
                      className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-500 disabled:opacity-50"
                    >Revoke</button>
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
                    onClick={() => { setConfirming(`all:${t.id}`); setError('') }}
                    aria-label={`Revoke token ${t.name}`}
                    className="shrink-0 rounded p-1.5 text-theme-text-tertiary hover:bg-theme-surface hover:text-red-500 disabled:opacity-50"
                  ><Trash2 className="h-4 w-4" /></button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}