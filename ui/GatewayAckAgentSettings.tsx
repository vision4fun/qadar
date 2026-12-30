import { useEffect, useId, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Bot, Loader2, Radio } from 'lucide-react'
import { getBasename } from '@radar-web/api/config'
import { ACK_AGENT_SETTINGS_CHANGED } from './AckInvestigationDisclosure'

interface ManagedCluster { name: string; removing?: boolean }
interface ConfigView {
  configured: boolean
  globalAvailable?: boolean
  region: string
  clusterId: string
  accessKeyId: string
  language: 'zh' | 'en'
  timeoutSeconds: number
}

const configKey = (cluster: string) => ['gateway-ack-agent-config', cluster] as const
const endpoint = (path: 'config' | 'test', cluster: string) => `/api/ack-agent/${path}?cluster=${encodeURIComponent(cluster)}`
const inputClass = 'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'
const buttonClass = 'inline-flex items-center gap-1.5 rounded-md border border-theme-border px-3 py-1.5 text-sm text-theme-text-secondary hover:text-theme-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50'
const labelClass = 'mb-1 block text-xs font-medium text-theme-text-secondary'

async function fetchManagedClusters(signal: AbortSignal): Promise<ManagedCluster[]> {
  const res = await fetch('/api/clusters?managed=1', { credentials: 'same-origin', signal })
  if (!res.ok) throw new Error('Could not load managed clusters.')
  return ((await res.json()) as ManagedCluster[]).filter(cluster => !cluster.removing)
}

async function assertOK(res: Response, fallback: string) {
  if (res.ok) return
  if (res.status === 401 || res.status === 403) throw new Error('Super admin access is required.')
  if (res.headers.get('Content-Type')?.startsWith('text/plain')) {
    throw new Error((await res.text()).trim() || fallback)
  }
  throw new Error(fallback)
}

function LoadError({ message, retry }: { message: string; retry: () => void }) {
  return <div className="flex flex-wrap items-center gap-2 text-xs text-red-600 dark:text-red-400" role="alert">
    <span>{message}</span>
    <button type="button" className={buttonClass} onClick={retry}>Retry</button>
  </div>
}

export function GatewayAckAgentSettings() {
  const clusters = useQuery({
    queryKey: ['gateway-ack-agent-clusters'], queryFn: ({ signal }) => fetchManagedClusters(signal),
    retry: false, refetchOnWindowFocus: false,
  })
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const base = getBasename().replace(/^\/c\//, '')
  const options = clusters.data ?? []
  const cluster = [selected, base].find(name => options.some(row => row.name === name)) ?? options[0]?.name ?? ''

  return <div className="space-y-4">
    <div className="flex gap-3 rounded-md border border-theme-border bg-theme-elevated p-3">
      <div className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-skyhook-500/10 text-accent-text"><Bot className="h-5 w-5" aria-hidden /></div>
      <div>
        <h3 className="text-base font-semibold text-theme-text-primary">ACK Agent</h3>
        <p className="text-xs text-theme-text-secondary">Choose a credential source for each managed cluster.</p>
        <p className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
          <span className="font-medium text-amber-700 dark:text-amber-300">ACK Agent is a paid feature.</span>
          <a className="text-accent-text underline underline-offset-2" href="https://ecs.console.aliyun.com/ecagent/usage" target="_blank" rel="noopener noreferrer">
            View usage and purchase credits
          </a>
        </p>
      </div>
    </div>
    {clusters.isPending ? <p role="status" className="text-xs text-theme-text-secondary">Loading managed clusters…</p>
      : clusters.isError ? <LoadError message="Could not load managed clusters." retry={() => void clusters.refetch()} />
      : cluster ? <>
        <label className="block sm:max-w-xs">
          <span className={labelClass}>Managed cluster</span>
          <select className={inputClass} value={cluster} disabled={busy} onChange={e => setSelected(e.target.value)}>
            {options.map(row => <option key={row.name} value={row.name} data-no-translate>{row.name}</option>)}
          </select>
        </label>
        <ClusterSettings key={cluster} cluster={cluster} setBusy={setBusy} />
      </> : <p className="text-xs text-theme-text-secondary">No managed clusters are available.</p>}
  </div>
}

function ClusterSettings({ cluster, setBusy }: { cluster: string; setBusy: (busy: boolean) => void }) {
  const config = useQuery({
    queryKey: configKey(cluster),
    queryFn: async ({ signal }) => {
      const res = await fetch(endpoint('config', cluster), { credentials: 'same-origin', signal })
      await assertOK(res, 'Could not read ACK Agent settings.')
      return await res.json() as ConfigView
    },
    gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  if (config.isPending) return <p role="status" className="text-xs text-theme-text-secondary">Loading ACK Agent settings…</p>
  if (config.isError) return <LoadError message={config.error.message} retry={() => void config.refetch()} />
  return <SettingsForm cluster={cluster} saved={config.data} setBusy={setBusy} />
}

type Action = 'save' | 'test' | 'remove'
type Draft = Omit<ConfigView, 'configured' | 'globalAvailable' | 'timeoutSeconds'> & {
  authMode: 'local' | 'global'; timeoutSeconds: string; accessKeySecret: string
}
const toDraft = ({ region, clusterId, accessKeyId, language, timeoutSeconds, globalAvailable }: ConfigView): Draft => ({
  region, clusterId, accessKeyId, language, timeoutSeconds: String(timeoutSeconds), accessKeySecret: '',
  authMode: !accessKeyId && (globalAvailable || clusterId) ? 'global' : 'local',
})

function SettingsForm({ cluster, saved, setBusy }: { cluster: string; saved: ConfigView; setBusy: (busy: boolean) => void }) {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState(() => toDraft(saved))
  const [action, setAction] = useState<Action | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const inFlight = useRef<AbortController | null>(null)
  const secretHintId = useId()
  useEffect(() => () => {
    if (inFlight.current) {
      inFlight.current.abort()
      setBusy(false)
    }
  }, [setBusy])

  const keyID = draft.accessKeyId.trim()
  const canKeepSecret = Boolean(keyID && saved.configured && keyID === saved.accessKeyId)
  const usingGlobal = draft.authMode === 'global'
  const timeout = Number(draft.timeoutSeconds)
  const canSubmit = Boolean(draft.region.trim() && draft.clusterId.trim() &&
    (usingGlobal ? saved.globalAvailable : keyID && (canKeepSecret || draft.accessKeySecret.trim())) && Number.isInteger(timeout) && timeout >= 10 && timeout <= 120)
  const edit = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft(prev => ({ ...prev, [key]: value }))
    setNotice('')
    setError('')
  }
  const run = async (next: Action) => {
    if (inFlight.current || (next !== 'remove' && !canSubmit)) return
    const controller = new AbortController()
    inFlight.current = controller
    setAction(next)
    setBusy(true)
    setNotice('')
    setError('')
    try {
      const res = await fetch(endpoint(next === 'test' ? 'test' : 'config', cluster), {
        method: next === 'save' ? 'PUT' : next === 'test' ? 'POST' : 'DELETE',
        credentials: 'same-origin', signal: controller.signal,
        ...(next !== 'remove' && {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            region: draft.region, clusterId: draft.clusterId, language: draft.language, timeoutSeconds: timeout,
            accessKeyId: usingGlobal ? '' : draft.accessKeyId,
            accessKeySecret: usingGlobal ? '' : draft.accessKeySecret,
          }),
        }),
      })
      await assertOK(res, next === 'save' ? 'Could not save ACK Agent settings.' : next === 'remove' ? 'Could not remove ACK Agent settings.' : 'ACK Agent connection test failed.')
      if (next === 'test') {
        const result = await res.json() as { ok?: boolean }
        if (result.ok !== true) throw new Error('ACK Agent connection test failed.')
        if (!controller.signal.aborted) setNotice('ACK Agent answered successfully. Nothing was saved.')
      } else {
        const config = await res.json() as ConfigView
        if (controller.signal.aborted) return
        queryClient.setQueryData(configKey(cluster), config)
        if (getBasename() === `/c/${cluster}`) {
          window.dispatchEvent(new Event(ACK_AGENT_SETTINGS_CHANGED))
        }
        setDraft(toDraft(config))
        setConfirming(false)
        setNotice(next === 'save' ? 'ACK Agent settings saved.' : 'ACK Agent settings removed.')
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'ACK Agent request failed.')
    } finally {
      inFlight.current = null
      if (!controller.signal.aborted) {
        setAction(null)
        setBusy(false)
      }
    }
  }

  return <div className="overflow-hidden rounded-md border border-theme-border">
    <div className="flex items-center justify-between gap-3 border-b border-theme-border bg-theme-elevated px-3 py-2.5">
      <h4 className="text-sm font-semibold text-theme-text-primary">Agent connection</h4>
      <span className="inline-flex items-center gap-1.5 rounded-full border border-theme-border px-2 py-0.5 text-xs text-theme-text-secondary">
        <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${saved.configured ? 'bg-emerald-500' : 'bg-theme-text-disabled'}`} />
        {saved.configured ? 'Configured' : 'Not configured'}
      </span>
    </div>
    <fieldset disabled={action !== null || confirming} className="min-w-0 space-y-3 p-3 disabled:opacity-70">
      <div className="grid gap-3 sm:grid-cols-2">
        <label>
          <span className={labelClass}>ACK region</span>
          <input className={inputClass} value={draft.region} placeholder="cn-hangzhou" maxLength={64} onChange={e => edit('region', e.target.value)} spellCheck={false} />
        </label>
        <label>
          <span className={labelClass}>ACK cluster ID</span>
          <input className={`${inputClass} font-mono`} value={draft.clusterId} placeholder="c…" maxLength={128} onChange={e => edit('clusterId', e.target.value)} spellCheck={false} />
        </label>
        <label>
          <span className={labelClass}>Authentication mode</span>
          <select className={inputClass} value={draft.authMode} onChange={e => edit('authMode', e.target.value === 'global' ? 'global' : 'local')}>
            <option value="global">Global Aliyun AccessKey</option>
            <option value="local">Independent AccessKey (AK/SK)</option>
          </select>
        </label>
        {usingGlobal ? (
          <p className="self-end text-xs text-theme-text-secondary" role="status">
            {!saved.globalAvailable ? 'No global Aliyun AccessKey is configured on the gateway.' : saved.accessKeyId
              ? 'Saving with the global AccessKey removes the stored independent credential.'
              : 'Uses the gateway startup credential.'}
          </p>
        ) : (
          <>
            <label className="sm:col-start-1">
              <span className={labelClass}>AccessKey ID</span>
              <input className={`${inputClass} font-mono`} value={draft.accessKeyId} maxLength={256} onChange={e => edit('accessKeyId', e.target.value)} autoComplete="off" spellCheck={false} />
            </label>
            <label>
              <span className={labelClass}>AccessKey Secret</span>
              <input className={inputClass} type="password" value={draft.accessKeySecret} maxLength={256} onChange={e => edit('accessKeySecret', e.target.value)} autoComplete="new-password" aria-describedby={secretHintId} />
            </label>
          </>
        )}
      </div>
      {!usingGlobal && <p id={secretHintId} className="text-xs text-theme-text-tertiary">
        {canKeepSecret ? 'Leave empty to keep the stored secret' : 'Enter the secret for this AccessKey ID.'}
      </p>}
      <div className="grid gap-3 border-t border-theme-border pt-3 sm:grid-cols-2">
        <label>
          <span className={labelClass}>Agent language</span>
          <select className={inputClass} value={draft.language} onChange={e => edit('language', e.target.value as Draft['language'])}>
            <option value="zh">中文</option><option value="en">English</option>
          </select>
        </label>
        <label>
          <span className={labelClass}>Timeout (seconds)</span>
          <input className={inputClass} type="number" min={10} max={120} step={1} value={draft.timeoutSeconds} onChange={e => edit('timeoutSeconds', e.target.value)} />
        </label>
      </div>
    </fieldset>
    <div className="space-y-2 border-t border-theme-border bg-theme-elevated px-3 py-3">
      <p className="text-xs text-theme-text-secondary">Connection testing uses this form without saving. It does not check cluster access or run a diagnosis.</p>
      {error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}
      {(notice || action === 'test') && <p role="status" className="text-xs text-theme-text-secondary">{action === 'test' ? 'Testing ACK Agent connection…' : notice}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {confirming ? <>
          <span className="text-xs text-theme-text-secondary">Remove ACK Agent settings and the stored secret for this cluster?</span>
          <button type="button" className={`${buttonClass} text-red-600 dark:text-red-400`} disabled={action !== null} onClick={() => void run('remove')}>Remove</button>
          <button type="button" className={buttonClass} disabled={action !== null} onClick={() => setConfirming(false)}>Cancel</button>
        </> : <>
          <button type="button" className="inline-flex items-center gap-1.5 rounded-md bg-skyhook-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-skyhook-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50" disabled={!canSubmit || action !== null} onClick={() => void run('save')}>
            {action === 'save' && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
            Save
          </button>
          <button type="button" className={buttonClass} disabled={!canSubmit || action !== null} onClick={() => void run('test')}>
            {action === 'test' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Radio className="h-3.5 w-3.5" aria-hidden />}
            Test connection
          </button>
          {saved.clusterId && <button type="button" className={`${buttonClass} sm:ml-auto`} disabled={action !== null} onClick={() => { setNotice(''); setError(''); setConfirming(true) }}>Remove connection</button>}
        </>}
      </div>
    </div>
  </div>
}
