// Settings → Image registry 独立配置页（阿里云 ACR 企业版）。
// 该 tab 仅超管可达（同 Multi-Cluster / Access），凭据走网关根 API：
//   GET/PUT/DELETE /api/acr/config + POST /api/acr/test
// AccessKey Secret 与 Prometheus header 同款 write-only 契约：永不回显，
// 留空提交即保留已存值。保存/移除后同时失效镜像建议缓存（服务端也会丢缓存）。
// 测试连接直接提交当前表单（服务端不落库），无需先保存；首次填写即可测试。
import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Trash2 } from 'lucide-react'

interface AcrConfigView {
  configured: boolean
  globalAvailable?: boolean
  region?: string
  instanceId?: string
  accessKeyId?: string
  registryDomain?: string
}

async function fetchAcrConfig(): Promise<AcrConfigView> {
  const res = await fetch('/api/acr/config', { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`ACR config: ${res.status}`)
  return (await res.json()) as AcrConfigView
}

const configKey = ['gateway-acr-config'] as const
const inputClass =
  'w-full rounded-md border border-theme-border bg-theme-surface px-2.5 py-1.5 text-sm text-theme-text-primary ' +
  'placeholder:text-theme-text-disabled focus:border-skyhook-500 focus:outline-none'

export function GatewayAcrSettings({ active }: { active: boolean }) {
  const queryClient = useQueryClient()
  const { data: cfg } = useQuery({
    // 独立 key：SettingsDialog 常驻 tabpanel 间不得与其他组件串缓存。
    queryKey: configKey,
    queryFn: fetchAcrConfig,
    enabled: active,
    staleTime: 60_000,
    retry: false,
  })

  const [region, setRegion] = useState('')
  const [instanceId, setInstanceId] = useState('')
  const [authMode, setAuthMode] = useState<'local' | 'global'>('local')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secret, setSecret] = useState('')
  const [registryDomain, setRegistryDomain] = useState('')
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // 非密字段回填已存配置；secret 输入始终从空开始（write-only，"留空保留"）。
  useEffect(() => {
    if (!cfg) return
    setRegion(cfg.region ?? '')
    setInstanceId(cfg.instanceId ?? '')
    setAccessKeyId(cfg.accessKeyId ?? '')
    setAuthMode(!cfg.accessKeyId && (cfg.globalAvailable || cfg.instanceId) ? 'global' : 'local')
    setRegistryDomain(cfg.registryDomain ?? '')
  }, [cfg])

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: configKey })
    void queryClient.invalidateQueries({ queryKey: ['gateway-acr-images'] })
  }

  const keyID = accessKeyId.trim()
  const canKeepSecret = Boolean(keyID && keyID === cfg?.accessKeyId && cfg?.configured)
  const usingGlobal = authMode === 'global'
  const canSubmit = Boolean(region.trim() && instanceId.trim() &&
    (usingGlobal ? cfg?.globalAvailable : keyID && (secret.trim() || canKeepSecret)))
  const requestBody = () => JSON.stringify({
    region, instanceId,
    accessKeyId: usingGlobal ? '' : accessKeyId,
    accessKeySecret: usingGlobal ? '' : secret,
    registryDomain,
  })

  const handleSave = async () => {
    if (!canSubmit || busy || testing || confirming) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/acr/config', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody(),
      })
      if (!res.ok) throw new Error((await res.text()).trim() || `save failed: ${res.status}`)
      queryClient.setQueryData(configKey, await res.json() as AcrConfigView)
      setSecret('')
      setNotice('Saved.')
      refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const handleTest = async () => {
    if (!canSubmit || busy || testing || confirming) return
    setTesting(true)
    setError('')
    setNotice('')
    try {
      // 直接带上表单当前值测试，服务端不会保存——改错了也不丢已存连接。
      const res = await fetch('/api/acr/test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody(),
      })
      if (!res.ok) {
        let detail = (await res.text()).trim()
        try { detail = (JSON.parse(detail) as { error?: string }).error ?? detail } catch { /* plain text */ }
        throw new Error(detail || `test failed: ${res.status}`)
      }
      setNotice('Connection OK.')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setTesting(false)
    }
  }

  const handleRemove = async () => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/acr/config', { method: 'DELETE', credentials: 'same-origin' })
      if (!res.ok) throw new Error((await res.text()).trim() || `remove failed: ${res.status}`)
      setConfirming(false)
      setSecret('')
      setNotice('ACR connection removed.')
      refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <p className="text-xs text-theme-text-tertiary">
        Connect an Aliyun Container Registry Enterprise Edition instance. Image fields then suggest images and tags
        from ACR namespaces that share a project name and are public. The AccessKey Secret is write-only — it can be
        overwritten or cleared, never read back.
      </p>
      <div className="mt-3 space-y-3 rounded-md border border-theme-border bg-theme-elevated p-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs text-theme-text-secondary">Region</span>
            <input
              className={inputClass}
              value={region}
              onChange={e => setRegion(e.target.value)}
              placeholder="cn-hangzhou"
              spellCheck={false}
              aria-label="ACR region"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-theme-text-secondary">Instance ID</span>
            <input
              className={inputClass}
              value={instanceId}
              onChange={e => setInstanceId(e.target.value)}
              placeholder="cri-xxxxxxxxxxxxxxxx"
              spellCheck={false}
              aria-label="ACR instance ID"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-theme-text-secondary">Authentication mode</span>
            <select className={inputClass} value={authMode} disabled={busy || testing || confirming} onChange={e => {
              setAuthMode(e.target.value === 'global' ? 'global' : 'local')
              setError('')
              setNotice('')
            }}>
              <option value="global">Global Aliyun AccessKey</option>
              <option value="local">Independent AccessKey (AK/SK)</option>
            </select>
          </label>
          {usingGlobal ? (
            <p className="self-end text-xs text-theme-text-secondary" role="status">
              {!cfg?.globalAvailable ? 'No global Aliyun AccessKey is configured on the gateway.' : cfg.accessKeyId
                ? 'Saving with the global AccessKey removes the stored independent credential.'
                : 'Uses the gateway startup credential.'}
            </p>
          ) : (
            <>
              <label className="block sm:col-start-1">
                <span className="mb-1 block text-xs text-theme-text-secondary">AccessKey ID</span>
                <input
                  className={inputClass}
                  value={accessKeyId}
                  onChange={e => setAccessKeyId(e.target.value)}
                  placeholder="LTAI…"
                  spellCheck={false}
                  aria-label="ACR AccessKey ID"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs text-theme-text-secondary">AccessKey Secret</span>
                <input
                  className={inputClass}
                  value={secret}
                  onChange={e => setSecret(e.target.value)}
                  placeholder={canKeepSecret ? 'Leave empty to keep the stored secret' : 'AccessKey Secret'}
                  spellCheck={false}
                  type="password"
                  autoComplete="new-password"
                  aria-label="ACR AccessKey Secret"
                />
              </label>
            </>
          )}
        </div>
        <label className="block">
          <span className="mb-1 block text-xs text-theme-text-secondary">Registry domain (optional)</span>
          <input
            className={inputClass}
            value={registryDomain}
            onChange={e => setRegistryDomain(e.target.value)}
            placeholder="Override for VPC endpoints, e.g. xxx-registry-vpc.cn-hangzhou.cr.aliyuncs.com"
            spellCheck={false}
            aria-label="ACR registry domain"
          />
        </label>
        <p className="text-[11px] text-theme-text-tertiary">
          Leave the domain empty to use the instance's public endpoint. Suggestions cover public repos only;
          namespaces, repos and tags load live as you pick, newest tags first.
        </p>
        {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        {notice && <p className="text-xs text-emerald-600 dark:text-emerald-400">{notice}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || testing || confirming || !canSubmit}
            onClick={handleSave}
            className="flex items-center gap-1.5 rounded-md bg-skyhook-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-skyhook-500 disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save
          </button>
          <button
            type="button"
            disabled={testing || busy || confirming || !canSubmit}
            onClick={handleTest}
            title={canSubmit ? undefined : 'Fill in region, instance ID and a valid credential first'}
            className="flex items-center gap-1.5 rounded-md border border-theme-border px-3 py-1.5 text-sm text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
          >
            {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Test connection
          </button>
          {cfg?.instanceId && (confirming ? (
            <span className="flex items-center gap-2 text-xs">
              <span className="text-theme-text-secondary">Remove the ACR connection?</span>
              <button
                type="button"
                disabled={busy}
                onClick={handleRemove}
                className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-500 disabled:opacity-50"
              >Remove</button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirming(false)}
                className="rounded border border-theme-border px-2 py-1 text-theme-text-secondary hover:text-theme-text-primary disabled:opacity-50"
              >Cancel</button>
            </span>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => { setConfirming(true); setError(''); setNotice('') }}
              className="flex items-center gap-1.5 rounded-md border border-theme-border px-3 py-1.5 text-sm text-theme-text-tertiary hover:text-red-500 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Remove connection
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}