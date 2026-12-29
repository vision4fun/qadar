// Reusable row/field editors for the guided Deployment wizard. Kept separate
// from the wizard shell so each editor stays small and the shell reads as a
// composition of sections, mirroring the ACK console layout.
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { HelpCircle, Minus, Plus } from 'lucide-react'
import { Input } from '@skyhook-io/k8s-ui'
import type {
  AffinityCondition, AffinityRow, ContainerForm, Kv, PortRow, Probe, TolerationRow, VolumeRow,
} from './deploymentForm'

export const FIELD = 'mt-1 w-full rounded-lg border border-theme-border bg-theme-base px-3 py-1.5 text-sm text-theme-text-primary'
export const MINI = 'w-full rounded-md border border-theme-border bg-theme-base px-2 py-1 text-xs text-theme-text-primary'

export function updateRow<T>(rows: T[], index: number, patch: Partial<T>): T[] {
  return rows.map((row, i) => (i === index ? { ...row, ...patch } : row))
}

export function SectionCard({ title, children, hint }: { title: string; children: ReactNode; hint?: string }) {
  return (
    <section className="rounded-lg border border-theme-border p-3">
      <div className="flex items-center gap-1.5">
        <h4 className="text-xs font-semibold text-theme-text-primary">{title}</h4>
        {hint && <HelpTip text={hint} />}
      </div>
      <div className="mt-2 space-y-2">{children}</div>
    </section>
  )
}

// 解释性文案收纳进圈问号：hover/聚焦才显示。tooltip 经 portal 挂 document.body
// 避开弹窗 overflow 裁剪；内容常驻 DOM 仅 CSS 隐藏，保证汉化 observer 与测试断言可见。
export function HelpTip({ text }: { text: string }) {
  const anchor = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const show = () => {
    const rect = anchor.current?.getBoundingClientRect()
    if (!rect) return
    const width = 288
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const top = rect.bottom + 6 + 120 > window.innerHeight ? rect.top - 6 - 120 : rect.bottom + 6
    setPos({ left, top: Math.max(8, top) })
  }
  const hide = () => setPos(null)
  useLayoutEffect(() => {
    if (!pos) return
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [pos])
  return (
    <span ref={anchor} className="inline-flex shrink-0" onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide} onClick={(event) => event.preventDefault()}>
      <HelpCircle className="h-3.5 w-3.5 cursor-help text-theme-text-tertiary transition-colors hover:text-theme-text-secondary" tabIndex={0} aria-label={text} />
      {createPortal(
        <span
          role="tooltip"
          style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
          className="pointer-events-none fixed z-[130] w-72 rounded-md border border-theme-border bg-theme-base p-2 text-xs font-normal leading-relaxed text-theme-text-secondary shadow-lg"
        >
          {text}
        </span>,
        document.body,
      )}
    </span>
  )
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="flex items-center gap-1.5 text-xs font-medium text-theme-text-secondary">{label}{hint && <HelpTip text={hint} />}</span>
      {children}
    </label>
  )
}

export function TextField({ label, value, onChange, placeholder, type, hint, id, list, suffix, disabled, describedBy }: {
  label: string
  value: string
  onChange: (next: string) => void
  placeholder?: string
  type?: string
  hint?: string
  id?: string
  list?: string
  /** 固定在输入框末尾的单位后缀（如 GiB）。 */
  suffix?: string
  disabled?: boolean
  describedBy?: string
}) {
  return (
    <Field label={label} hint={hint}>
      <span className="relative block">
        <Input
          id={id}
          list={list}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          type={type}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          aria-describedby={describedBy}
          className={`${FIELD}${suffix ? ' pr-12' : ''}`}
        />
        {suffix && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-theme-text-tertiary">{suffix}</span>}
      </span>
    </Field>
  )
}

export function SelectField<T extends string>({ label, value, options, onChange, hint }: {
  label: string
  value: T
  options: { value: T; label: string }[]
  onChange: (next: T) => void
  hint?: string
}) {
  return (
    <Field label={label} hint={hint}>
      <select className={FIELD} value={value} onChange={(event) => onChange(event.target.value as T)}>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </Field>
  )
}

export function CheckField({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (next: boolean) => void; hint?: string }) {
  return (
    <label className="flex items-center gap-2 text-xs text-theme-text-secondary">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="h-3.5 w-3.5 accent-blue-500" />
      {label}
      {hint && <HelpTip text={hint} />}
    </label>
  )
}

export function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
      <Plus className="h-3 w-3" />
      {label}
    </button>
  )
}

function RemoveButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
      <Minus className="h-3.5 w-3.5" />
    </button>
  )
}

export function RowShell({ children, onRemove, removeLabel, gridClassName = 'grid flex-1 gap-2 sm:grid-cols-2' }: { children: ReactNode; onRemove: () => void; removeLabel: string; gridClassName?: string }) {
  return (
    <div className="flex items-end gap-2">
      <div className={gridClassName}>{children}</div>
      <RemoveButton onClick={onRemove} label={removeLabel} />
    </div>
  )
}

// Key/value pairs: metadata labels/annotations, Pod labels/annotations and
// plain environment variables all share this shape.
export function KvEditor({ rows, onChange, what, keyLabel = 'Key', valueLabel = 'Value' }: {
  rows: Kv[]
  onChange: (rows: Kv[]) => void
  what: string
  keyLabel?: string
  valueLabel?: string
}) {
  const set = (index: number, patch: Partial<Kv>) => onChange(updateRow(rows, index, patch))
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <RowShell key={index} onRemove={() => onChange(rows.filter((_, i) => i !== index))} removeLabel={`Remove ${what} ${index + 1}`}>
          <input aria-label={`${what} key ${index + 1}`} className={MINI} value={row.key} placeholder={keyLabel} onChange={(event) => set(index, { key: event.target.value })} />
          <input aria-label={`${what} value ${index + 1}`} className={MINI} value={row.value} placeholder={valueLabel} onChange={(event) => set(index, { value: event.target.value })} />
        </RowShell>
      ))}
      <AddButton label="Add" onClick={() => onChange([...rows, { key: '', value: '' }])} />
    </div>
  )
}

export function PortsEditor({ rows, onChange }: { rows: PortRow[]; onChange: (rows: PortRow[]) => void }) {
  const set = (index: number, patch: Partial<PortRow>) => onChange(updateRow(rows, index, patch))
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <RowShell key={index} onRemove={() => onChange(rows.filter((_, i) => i !== index))} removeLabel={`Remove port ${index + 1}`}>
          <input aria-label={`Port name ${index + 1}`} className={MINI} value={row.name} placeholder="Name · optional" onChange={(event) => set(index, { name: event.target.value })} />
          <div className="flex gap-2">
            <input aria-label={`Port number ${index + 1}`} className={MINI} value={row.port} placeholder="8080" type="number" min={1} max={65535} onChange={(event) => set(index, { port: event.target.value })} />
            <select aria-label={`Port protocol ${index + 1}`} className={MINI} value={row.protocol} onChange={(event) => set(index, { protocol: event.target.value as 'TCP' | 'UDP' })}>
              <option value="TCP">TCP</option>
              <option value="UDP">UDP</option>
            </select>
          </div>
        </RowShell>
      ))}
      <AddButton label="Add port" onClick={() => onChange([...rows, { name: '', port: '', protocol: 'TCP' }])} />
    </div>
  )
}

export function ProbeEditor({ probe, onChange, title, hint }: { probe: Probe; onChange: (next: Probe) => void; title: string; hint?: string }) {
  const set = (patch: Partial<Probe>) => onChange({ ...probe, ...patch })
  return (
    <div className="rounded-md border border-theme-border p-2">
      <CheckField label={title} checked={probe.enabled} onChange={(enabled) => set({ enabled })} hint={hint} />
      {probe.enabled && (
        <div className="mt-2 space-y-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <SelectField label="Check type" value={probe.type} onChange={(type) => set({ type })} options={[
              { value: 'http', label: 'HTTP GET' },
              { value: 'tcp', label: 'TCP socket' },
              { value: 'exec', label: 'Exec command' },
            ]} />
            {probe.type === 'exec' ? (
              <TextField label="Command" value={probe.command} onChange={(command) => set({ command })} placeholder='cat /tmp/healthy or ["cat","/tmp/healthy"]' />
            ) : (
              <TextField label="Port" value={probe.port} onChange={(port) => set({ port })} type="number" placeholder="8080" />
            )}
          </div>
          {probe.type === 'http' && <TextField label="Path" value={probe.path} onChange={(path) => set({ path })} placeholder="/healthz" />}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <TextField label="Initial delay (s)" value={probe.delay} onChange={(delay) => set({ delay })} type="number" />
            <TextField label="Period (s)" value={probe.period} onChange={(period) => set({ period })} type="number" />
            <TextField label="Timeout (s)" value={probe.timeout} onChange={(timeout) => set({ timeout })} type="number" />
            <TextField label="Failure threshold" value={probe.failure} onChange={(failure) => set({ failure })} type="number" />
          </div>
        </div>
      )}
    </div>
  )
}

export function VolumesEditor({ rows, onChange, allowClaimTemplates = false }: { rows: VolumeRow[]; onChange: (rows: VolumeRow[]) => void; allowClaimTemplates?: boolean }) {
  const set = (index: number, patch: Partial<VolumeRow>) => onChange(updateRow(rows, index, patch))
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <RowShell key={index} onRemove={() => onChange(rows.filter((_, i) => i !== index))} removeLabel={`Remove volume ${index + 1}`}>
          <select aria-label={`Volume type ${index + 1}`} className={MINI} value={row.type} onChange={(event) => set(index, { type: event.target.value as VolumeRow['type'], source: '' })}>
            <option value="emptyDir">Local storage (emptyDir)</option>
            <option value="hostPath">Host path (hostPath)</option>
            <option value="pvc">Claim (PersistentVolumeClaim)</option>
            {(allowClaimTemplates || row.type === 'claimTemplate') && <option value="claimTemplate" disabled={!allowClaimTemplates}>Per-Pod claim template</option>}
          </select>
          <input aria-label={`Volume name ${index + 1}`} className={MINI} value={row.name} placeholder="Name" onChange={(event) => set(index, { name: event.target.value })} />
          <input
            aria-label={row.type === 'claimTemplate' ? `StorageClass for volume ${index + 1}` : `Volume source ${index + 1}`}
            className={MINI}
            value={row.source}
            placeholder={row.type === 'claimTemplate' ? 'Default StorageClass' : row.type === 'hostPath' ? 'Host path, e.g. /data' : row.type === 'pvc' ? 'Claim name' : 'Not used for emptyDir'}
            disabled={row.type === 'emptyDir'}
            onChange={(event) => set(index, { source: event.target.value })}
          />
          <input aria-label={`Volume mount path ${index + 1}`} className={MINI} value={row.mountPath} placeholder="Mount path in container" onChange={(event) => set(index, { mountPath: event.target.value })} />
          <input aria-label={`Volume sub path ${index + 1}`} className={MINI} value={row.subPath} placeholder="Sub path · optional" onChange={(event) => set(index, { subPath: event.target.value })} />
          {row.type === 'claimTemplate' && <input aria-label={`Storage size for volume ${index + 1}`} className={MINI} type="number" min="1" step="1" value={row.storageGiB ?? ''} placeholder="Size per Pod (GiB)" onChange={(event) => set(index, { storageGiB: event.target.value })} />}
        </RowShell>
      ))}
      <AddButton label="Add volume" onClick={() => onChange([...rows, { type: 'emptyDir', name: '', source: '', mountPath: '', subPath: '' }])} />
      {allowClaimTemplates && rows.some((row) => row.type === 'claimTemplate') && (
        <p className="text-xs text-theme-text-tertiary">Each Pod gets its own ReadWriteOnce claim. Leaving StorageClass blank uses the cluster default.</p>
      )}
    </div>
  )
}

// 常用场景快选：点击即追加一条预填规则，值留空的由用户补齐（校验会拦截空值）。
function PresetChips({ presets, onPick }: { presets: { label: string; row: AffinityRow | TolerationRow }[]; onPick: (row: AffinityRow | TolerationRow) => void }) {
  if (!presets.length) return null
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <span className="text-xs text-theme-text-tertiary">Quick add:</span>
      {presets.map((preset) => (
        <button key={preset.label} type="button" onClick={() => onPick(preset.row)} className="rounded-full border border-theme-border px-2 py-0.5 text-xs text-theme-text-secondary hover:border-accent-text hover:text-accent-text">
          {preset.label}
        </button>
      ))}
    </span>
  )
}

export function AffinityEditor({ rows, onChange, what, needsTopology, presetAppKey = 'app' }: {
  rows: AffinityRow[]
  onChange: (rows: AffinityRow[]) => void
  what: string
  needsTopology: boolean
  presetAppKey?: string
}) {
  const set = (index: number, patch: Partial<AffinityRow>) => onChange(updateRow(rows, index, patch))
  const setCond = (index: number, ci: number, patch: Partial<AffinityCondition>) =>
    set(index, { conditions: updateRow(rows[index].conditions, ci, patch) })
  // 快选场景按区块区分：节点亲和给 OS 约束，应用亲和/反亲和给同置与打散模板
  // （app 标签值留空待填，拓扑键预填 hostname/zone）。
  const presets: { label: string; row: AffinityRow }[] = what === 'node affinity'
    ? [
        { label: 'Linux nodes only', row: { mode: 'required', conditions: [{ key: 'kubernetes.io/os', operator: 'In', values: 'linux' }], topologyKey: '' } },
        { label: 'Prefer Linux nodes', row: { mode: 'preferred', conditions: [{ key: 'kubernetes.io/os', operator: 'In', values: 'linux' }], topologyKey: '' } },
      ]
    : what === 'pod affinity'
      ? [
          { label: 'Co-locate with app', row: { mode: 'required', conditions: [{ key: 'app', operator: 'In', values: '' }], topologyKey: 'kubernetes.io/hostname' } },
          { label: 'Prefer same zone as app', row: { mode: 'preferred', conditions: [{ key: 'app', operator: 'In', values: '' }], topologyKey: 'topology.kubernetes.io/zone' } },
        ]
      : [
          { label: 'Spread across nodes', row: { mode: 'required', conditions: [{ key: presetAppKey, operator: 'In', values: '' }], topologyKey: 'kubernetes.io/hostname' } },
          { label: 'Prefer spreading across zones', row: { mode: 'preferred', conditions: [{ key: presetAppKey, operator: 'In', values: '' }], topologyKey: 'topology.kubernetes.io/zone' } },
        ]
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <div key={index} className="space-y-2">
          {/* 每条条件一行：键 / 符号 / 值；首行末列放属性（强制/优先），
              追加条件末列标 and（组内 AND）；首行删除键删整条规则，其余删单条件。 */}
          {row.conditions.map((cond, ci) => (
            <RowShell
              key={ci}
              gridClassName="grid flex-1 gap-2 sm:grid-cols-4"
              onRemove={() => (ci === 0
                ? onChange(rows.filter((_, i) => i !== index))
                : set(index, { conditions: row.conditions.filter((_, i) => i !== ci) }))}
              removeLabel={ci === 0 ? `Remove ${what} rule ${index + 1}` : `Remove ${what} condition ${ci + 1}`}
            >
              <input aria-label={ci === 0 ? `${what} key ${index + 1}` : `${what} condition ${ci + 1} key ${index + 1}`} className={MINI} value={cond.key} placeholder="Label key" onChange={(event) => setCond(index, ci, { key: event.target.value })} />
              <select aria-label={ci === 0 ? `${what} operator ${index + 1}` : `${what} condition ${ci + 1} operator ${index + 1}`} className={MINI} value={cond.operator} onChange={(event) => setCond(index, ci, { operator: event.target.value as AffinityCondition['operator'] })}>
                <option value="In">In</option>
                <option value="NotIn">NotIn</option>
                <option value="Exists">Exists</option>
                <option value="DoesNotExist">DoesNotExist</option>
              </select>
              <input aria-label={ci === 0 ? `${what} values ${index + 1}` : `${what} condition ${ci + 1} values ${index + 1}`} className={MINI} value={cond.values} placeholder="Values, comma separated" disabled={cond.operator === 'Exists' || cond.operator === 'DoesNotExist'} onChange={(event) => setCond(index, ci, { values: event.target.value })} />
              {ci === 0 ? (
                <select aria-label={`${what} mode ${index + 1}`} className={MINI} value={row.mode} onChange={(event) => set(index, { mode: event.target.value as AffinityRow['mode'] })}>
                  <option value="required">Required</option>
                  <option value="preferred">Preferred</option>
                </select>
              ) : (
                <span className="flex items-center text-xs text-theme-text-tertiary">and</span>
              )}
            </RowShell>
          ))}
          {/* 拓扑键与“添加条件”共用次行；隐形占位对齐上方行的删除键宽度 */}
          <div className="flex items-end gap-2">
            <div className="grid flex-1 gap-2 sm:grid-cols-4">
              {needsTopology && <div className="sm:col-span-2"><input aria-label={`${what} topology key ${index + 1}`} className={MINI} value={row.topologyKey} placeholder="Topology key, e.g. kubernetes.io/hostname" onChange={(event) => set(index, { topologyKey: event.target.value })} /></div>}
              <div className={needsTopology ? 'sm:col-span-2' : 'sm:col-span-4'}>
                <AddButton label="Add condition" onClick={() => set(index, { conditions: [...row.conditions, { key: '', operator: 'In', values: '' }] })} />
              </div>
            </div>
            <span aria-hidden className="shrink-0 p-1"><Minus className="h-3.5 w-3.5 opacity-0" /></span>
          </div>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <AddButton label="Add rule" onClick={() => onChange([...rows, { mode: 'required', conditions: [{ key: '', operator: 'In', values: '' }], topologyKey: needsTopology ? 'kubernetes.io/hostname' : '' }])} />
        <PresetChips presets={presets} onPick={(row) => onChange([...rows, row as AffinityRow])} />
      </div>
    </div>
  )
}

export function TolerationsEditor({ rows, onChange }: { rows: TolerationRow[]; onChange: (rows: TolerationRow[]) => void }) {
  const set = (index: number, patch: Partial<TolerationRow>) => onChange(updateRow(rows, index, patch))
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <RowShell key={index} onRemove={() => onChange(rows.filter((_, i) => i !== index))} removeLabel={`Remove toleration ${index + 1}`} gridClassName="grid flex-1 gap-2 sm:grid-cols-4">
          <input aria-label={`Toleration key ${index + 1}`} className={MINI} value={row.key} placeholder="Key · empty with Exists tolerates all" onChange={(event) => set(index, { key: event.target.value })} />
          <select aria-label={`Toleration operator ${index + 1}`} className={MINI} value={row.operator} onChange={(event) => set(index, { operator: event.target.value as TolerationRow['operator'] })}>
            <option value="Equal">Equal</option>
            <option value="Exists">Exists</option>
          </select>
          <input aria-label={`Toleration value ${index + 1}`} className={MINI} value={row.value} placeholder="Value" disabled={row.operator === 'Exists'} onChange={(event) => set(index, { value: event.target.value })} />
          <select aria-label={`Toleration effect ${index + 1}`} className={MINI} value={row.effect} onChange={(event) => set(index, { effect: event.target.value as TolerationRow['effect'] })}>
            <option value="NoSchedule">NoSchedule</option>
            <option value="PreferNoSchedule">PreferNoSchedule</option>
            <option value="NoExecute">NoExecute</option>
          </select>
        </RowShell>
      ))}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <AddButton label="Add toleration" onClick={() => onChange([...rows, { key: '', operator: 'Equal', value: '', effect: 'NoSchedule' }])} />
        {/* 模型不含空 effect（容忍全部污点需空 effect，走 kept/YAML），快选只给专用节点模板 */}
        <PresetChips presets={[{ label: 'Dedicated nodes', row: { key: 'dedicated', operator: 'Equal', value: '', effect: 'NoSchedule' } }]} onPick={(row) => onChange([...rows, row as TolerationRow])} />
      </div>
    </div>
  )
}

// CPU/内存资源编辑：request 与 limit 共用一条轨道，request 滑块在上方、limit 在下方；
// 首档“未设置”清空该值（槽位 0），档位 0.5/1/2/4/8/16/32 占槽位 1..7，
// 末档“自定义”展开数字输入（独立模式状态，避免写回档位值后滑块弹回）。
// 内存界面单位 Gi，模型层仍为 MiB（deploymentForm.ts 不变），仅在边界换算。
// 临时存储用量不可枚举（看日志/emptyDir 写入），不用预设档位，
// 保留带固定单位后缀的输入框。
const RESOURCE_STEPS = [0.5, 1, 2, 4, 8, 16, 32]
const UNSET_STOP = 0
const CUSTOM_STOP = RESOURCE_STEPS.length + 1

function fmtNum(n: number): string {
  return String(Math.round(n * 10000) / 10000)
}

function DualResourceSlider({ title, unit, limit, request, onLimit, onRequest }: {
  title: string
  unit: string
  limit: string
  request: string
  onLimit: (next: string) => void
  onRequest: (next: string) => void
}) {
  // 自定义模式独立于数值：拖到末档即进入，拖回任一档位才退出；
  // 存量非档位值（如 1.5）也自动落在自定义档。
  const [customLimit, setCustomLimit] = useState(false)
  const [customRequest, setCustomRequest] = useState(false)
  const posOf = (value: string, custom: boolean) => {
    if (custom) return CUSTOM_STOP
    if (!value.trim()) return UNSET_STOP
    const hit = RESOURCE_STEPS.indexOf(Number(value))
    return hit >= 0 ? hit + 1 : CUSTOM_STOP
  }
  const li = posOf(limit, customLimit)
  const ri = posOf(request, customRequest)
  const pct = (i: number) => (i / CUSTOM_STOP) * 100
  const move = (side: 'limit' | 'request', raw: number) => {
    const i = Math.max(0, Math.min(CUSTOM_STOP, raw))
    const setCustom = side === 'limit' ? setCustomLimit : setCustomRequest
    if (i === CUSTOM_STOP) {
      // 进入自定义档：保留当前值（可为空），由下方输入框接管
      setCustom(true)
      return
    }
    setCustom(false)
    if (i === UNSET_STOP) {
      // 未设置档：清空该值。单侧留空是合法形态（只写 request 不设上限；
      // 只写 limit 时集群自动补 request=limit），无需联动顶推。
      if (side === 'limit') onLimit('')
      else onRequest('')
      return
    }
    const v = String(RESOURCE_STEPS[i - 1])
    if (side === 'limit') {
      onLimit(v)
      if (request.trim() && Number(request) > RESOURCE_STEPS[i - 1]) { setCustomRequest(false); onRequest(v) }
    } else {
      onRequest(v)
      if (limit.trim() && Number(limit) < RESOURCE_STEPS[i - 1]) { setCustomLimit(false); onLimit(v) }
    }
  }
  const readout = (v: string) => (v.trim() ? `${v} ${unit}` : 'Not set')
  const rangeCls = 'gw-res-range w-full'
  // 拇指中心轨迹为 [6px, 宽-6px]（thumb 12px border-box）：填充条与刻度
  // 均内缩 6px 后按百分比定位，才能与拇指逐档对齐。
  const tickLeft = (i: number) => `calc(6px + (100% - 12px) * ${i / CUSTOM_STOP})`
  return (
    <div className="rounded-md border border-theme-border p-2 px-4">
      <style>{`
        .gw-res-range { -webkit-appearance: none; appearance: none; height: 16px; margin: 0; background: transparent; cursor: pointer; }
        .gw-res-range::-webkit-slider-runnable-track { height: 16px; background: transparent; }
        .gw-res-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; box-sizing: border-box; height: 12px; width: 12px; margin-top: 2px; border-radius: 9999px; background: var(--color-accent-text, #38bdf8); border: 2px solid var(--color-theme-base, #fff); box-shadow: 0 0 0 1px rgba(148,163,184,.5); }
        .gw-res-range::-moz-range-track { height: 16px; background: transparent; }
        .gw-res-range::-moz-range-thumb { box-sizing: border-box; height: 12px; width: 12px; border-radius: 9999px; background: var(--color-accent-text, #38bdf8); border: 2px solid var(--color-theme-base, #fff); box-shadow: 0 0 0 1px rgba(148,163,184,.5); }
      `}</style>
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-theme-text-secondary">{title}</span>
        <span className="text-theme-text-tertiary">Request {readout(request)} · Limit {readout(limit)}</span>
      </div>
      <div className="mt-1">
        <input type="range" aria-label={`${title} request`} className={rangeCls} min={0} max={CUSTOM_STOP} step={1} value={ri} onChange={(e) => move('request', Number(e.target.value))} />
        <div className="relative mx-[6px] h-1.5 rounded-full bg-theme-border">
          <div className="absolute inset-y-0 rounded-full bg-accent-text/60" style={{ left: `${pct(Math.min(li, ri))}%`, right: `${100 - pct(Math.max(li, ri))}%` }} />
        </div>
        <input type="range" aria-label={`${title} limit`} className={rangeCls} min={0} max={CUSTOM_STOP} step={1} value={li} onChange={(e) => move('limit', Number(e.target.value))} />
      </div>
      <div className="relative h-4 text-[10px] text-theme-text-tertiary">
        <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: tickLeft(UNSET_STOP) }}>Not set</span>
        {RESOURCE_STEPS.map((s, i) => (
          <span key={s} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: tickLeft(i + 1) }}>{s}</span>
        ))}
        <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: tickLeft(CUSTOM_STOP) }}>Custom</span>
      </div>
      {(li === CUSTOM_STOP || ri === CUSTOM_STOP) && (
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {ri === CUSTOM_STOP && <TextField label={`${title} request (${unit})`} value={request} onChange={onRequest} type="number" />}
          {li === CUSTOM_STOP && <TextField label={`${title} limit (${unit})`} value={limit} onChange={onLimit} type="number" />}
        </div>
      )}
    </div>
  )
}

export function ResourceFields({ container, onChange }: { container: ContainerForm; onChange: (patch: Partial<ContainerForm>) => void }) {
  // 内存：模型 MiB ↔ 界面 Gi（1Gi = 1024Mi）；非整 Mi 的存量值四舍五入到 Mi。
  const memGi = (mi: string) => (mi.trim() ? fmtNum(Number(mi) / 1024) : '')
  const memMi = (gi: string) => (gi.trim() ? String(Math.round(Number(gi) * 1024)) : '')
  return (
    <div className="space-y-2">
      <DualResourceSlider
        title="CPU"
        unit="Core"
        limit={container.cpuLimit}
        request={container.cpuRequest}
        onLimit={(cpuLimit) => onChange({ cpuLimit })}
        onRequest={(cpuRequest) => onChange({ cpuRequest })}
      />
      <DualResourceSlider
        title="Memory"
        unit="Gi"
        limit={memGi(container.memLimit)}
        request={memGi(container.memRequest)}
        onLimit={(gi) => onChange({ memLimit: memMi(gi) })}
        onRequest={(gi) => onChange({ memRequest: memMi(gi) })}
      />
      <div className="grid gap-2 sm:grid-cols-2">
        <TextField label="Ephemeral request" suffix="GiB" value={container.ephRequest} onChange={(ephRequest) => onChange({ ephRequest })} placeholder="2" />
        <TextField label="Ephemeral limit" suffix="GiB" value={container.ephLimit} onChange={(ephLimit) => onChange({ ephLimit })} placeholder="2" />
      </div>
    </div>
  )
}