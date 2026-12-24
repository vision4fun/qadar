// 环境变量凭据引用（仅 multiClusterGateway）：两个导出组件并入
// DeploymentFormBody 的“环境变量”卡片——
// - EnvVarsEditor：统一的环境变量行编辑器。值只有一个输入框：自己填是
//   普通值；从候选里选 Secret名/键（env.valueFrom.secretKeyRef）即成引用，
//   判定仅针对凭据列表已知组合，普通值含斜杠不受影响。引用候选来自
//   Settings → Credentials 预设凭据（Opaque Secret）的 keys-only 投影；
//   非网关环境退化为纯键值行（不 fetch、无候选）。
// - SecretEnvEditor：整只注入（envFrom + 可选前缀）区块。
// 表单与生成的 manifest 只携带 Secret 名/键引用，值由集群注入 ——
// view 用户在这里看到键名，永远看不到值。可引用候选（Secret 名/键
// datalist、列表状态文案）仅在新增/聚焦行时显示，保持卡片常态清爽。
// 编辑模式的存量 envFrom/valueFrom 走 kept“原样保留”契约。
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { KeyRound } from 'lucide-react'
import { useCapabilitiesContext } from '@radar-web/contexts/CapabilitiesContext'
import { gatewayClusterFromPath } from './AcrImagePicker'
import type { ContainerForm, EnvRow } from './deploymentForm'
import { AddButton, MINI, RowShell, TextField, updateRow } from './deploymentFields'

interface CredentialSecret { name: string; keys: string[] }
interface CredentialsResponse { secrets?: CredentialSecret[] }

/** keys-only 凭据列表；view 用户同样可读（网关剥值投影）。 */
export function useCredentialSecrets(namespace: string, enabled: boolean) {
  const cluster = gatewayClusterFromPath()
  const { data, isError } = useQuery({
    // 独立 key：SettingsDialog 常驻 tabpanel 与凭据设置页之间不得串缓存。
    queryKey: ['gateway-credential-secrets', cluster, namespace],
    queryFn: async (): Promise<CredentialSecret[]> => {
      const res = await fetch(
        `/api/credentials?cluster=${encodeURIComponent(cluster)}&namespace=${encodeURIComponent(namespace.trim())}`,
        { credentials: 'same-origin' },
      )
      if (!res.ok) throw new Error((await res.text()).trim() || `request failed: ${res.status}`)
      return ((await res.json()) as CredentialsResponse).secrets ?? []
    },
    enabled: enabled && cluster !== '' && namespace.trim() !== '',
    staleTime: 30_000,
    retry: false,
  })
  return { secrets: data ?? [], isError }
}

/** 列表状态文案与 Secret 名候选：仅在新增/聚焦行时呈现。 */
function CredentialCandidates({ idPrefix, active, secrets, isError }: {
  idPrefix: string
  active: boolean
  secrets: CredentialSecret[]
  isError: boolean
}) {
  if (!active) return null
  return (
    <>
      <datalist id={`${idPrefix}-credential-names`}>
        {secrets.map((s) => <option key={s.name} value={s.name} />)}
      </datalist>
      {isError ? (
        <p className="text-xs text-theme-text-tertiary">The credential list is unavailable; you can type Secret names and keys directly. Access is checked at manifest review.</p>
      ) : secrets.length === 0 ? (
        <p className="text-xs text-theme-text-tertiary">No credentials are visible in this namespace yet. Managers can create them from Credentials on the Applications page.</p>
      ) : null}
    </>
  )
}

// 统一环境变量行：名称 + 单一值输入。值命中凭据列表的 Secret名/键 组合
// 时整行转为引用（右侧钥匙图标标识），否则为普通值；无需模式开关。
export function EnvVarsEditor({ idPrefix, namespace, rows, onChange }: {
  idPrefix: string
  namespace: string
  rows: EnvRow[]
  onChange: (rows: EnvRow[]) => void
}) {
  const capabilities = useCapabilitiesContext()
  const gateway = Boolean(capabilities?.multiClusterGateway)
  const { secrets, isError } = useCredentialSecrets(namespace, gateway)
  const [active, setActive] = useState<number | null>(null)
  const setRow = (index: number, next: EnvRow) => onChange(rows.map((row, i) => (i === index ? next : row)))
  const options = secrets.flatMap((s) => s.keys.map((key) => `${s.name}/${key}`))
  const valuesList = `${idPrefix}-env-secret-values`
  // 仅已知的 Secret名/键 组合才转引用；其余文本（含斜杠的路径/URL）一律普通值。
  const asRow = (name: string, text: string): EnvRow => {
    for (const s of secrets) {
      if (text.startsWith(`${s.name}/`) && s.keys.includes(text.slice(s.name.length + 1))) {
        return { name, secret: s.name, key: text.slice(s.name.length + 1) }
      }
    }
    return { name, value: text }
  }

  return (
    <div className="space-y-2">
      <CredentialCandidates idPrefix={idPrefix} active={active !== null} secrets={secrets} isError={isError} />
      {active !== null && gateway && (
        <datalist id={valuesList}>
          {options.map((option) => <option key={option} value={option} />)}
        </datalist>
      )}
      {rows.map((row, index) => {
        const isRef = 'secret' in row
        const isActive = active === index
        const display = isRef ? `${row.secret}/${row.key}` : row.value
        return (
          <div key={index} onFocus={() => setActive(index)} onBlur={() => setActive(null)}>
            <RowShell
              onRemove={() => { setActive(null); onChange(rows.filter((_, i) => i !== index)) }}
              removeLabel={`Remove environment variable ${index + 1}`}
            >
              <input aria-label={`environment variable name ${index + 1}`} className={MINI} value={row.name} placeholder="Name" onChange={(event) => setRow(index, { ...row, name: event.target.value })} />
              <span className="relative block">
                <input aria-label={`environment variable value ${index + 1}`} className={`${MINI}${isRef ? ' pr-24' : ''}`} value={display} placeholder="Value" list={isActive && gateway ? valuesList : undefined} onChange={(event) => setRow(index, asRow(row.name, event.target.value))} />
                {/* 引用态显式标注：与手填的普通值区分开 */}
                {isRef && (
                  <span className="pointer-events-none absolute right-1.5 top-1/2 inline-flex -translate-y-1/2 items-center gap-1 rounded bg-accent-text/10 px-1.5 py-0.5 text-[10px] font-medium text-accent-text">
                    <KeyRound aria-hidden className="h-2.5 w-2.5" />
                    Secret reference
                  </span>
                )}
              </span>
            </RowShell>
          </div>
        )
      })}
      <AddButton label="Add" onClick={() => { setActive(rows.length); onChange([...rows, { name: '', value: '' }]) }} />
    </div>
  )
}

export function SecretEnvEditor(props: {
  idPrefix: string
  namespace: string
  container: ContainerForm
  onChange: (patch: Partial<ContainerForm>) => void
}) {
  const capabilities = useCapabilitiesContext()
  if (!capabilities?.multiClusterGateway) return null
  return <SecretEnvEditorBody {...props} />
}

function SecretEnvEditorBody({ idPrefix, namespace, container, onChange }: {
  idPrefix: string
  namespace: string
  container: ContainerForm
  onChange: (patch: Partial<ContainerForm>) => void
}) {
  const { secrets, isError } = useCredentialSecrets(namespace, true)
  // 当前激活行（新增或聚焦中）：只有它能看到可引用候选，保持卡片常态清爽。
  const [active, setActive] = useState<number | null>(null)
  const keysHint = (name: string): string | undefined => {
    const keys = secrets.find((s) => s.name === name.trim())?.keys ?? []
    return keys.length ? `Keys: ${keys.join(', ')}` : undefined
  }

  return (
    <div className="space-y-1">
      <span className="text-xs font-medium text-theme-text-secondary">Import all keys from a Secret (envFrom)</span>
      <CredentialCandidates idPrefix={idPrefix} active={active !== null} secrets={secrets} isError={isError} />
      {container.secretEnvFrom.map((row, index) => (
        <div key={index} onFocus={() => setActive(index)} onBlur={() => setActive(null)}>
          <RowShell
            onRemove={() => { setActive(null); onChange({ secretEnvFrom: container.secretEnvFrom.filter((_, i) => i !== index) }) }}
            removeLabel={`Remove Secret import ${index + 1}`}
          >
            <TextField label="Secret" value={row.secret} onChange={(secret) => onChange({ secretEnvFrom: updateRow(container.secretEnvFrom, index, { secret }) })} placeholder="db-creds" list={active === index ? `${idPrefix}-credential-names` : undefined} hint={active === index ? keysHint(row.secret) : undefined} />
            <TextField label="Variable name prefix (optional)" value={row.prefix} onChange={(prefix) => onChange({ secretEnvFrom: updateRow(container.secretEnvFrom, index, { prefix }) })} placeholder="DB_" />
          </RowShell>
        </div>
      ))}
      <AddButton label="Add Secret import" onClick={() => { setActive(container.secretEnvFrom.length); onChange({ secretEnvFrom: [...container.secretEnvFrom, { secret: '', prefix: '' }] }) }} />
    </div>
  )
}