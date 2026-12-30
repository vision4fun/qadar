// 工作负载动作栏的 "Canary" 入口（Set Ingress 左侧，网关补丁注入）。
// 参考 ACK《通过 ALB Ingress 实现灰度发布》文档：
// https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/use-alb-ingresses-to-perform-canary-releases-1
// 交互式配置基于 Header / Cookie / Weight 的灰度策略（优先级 Header > Cookie > Weight），
// 域名/路径/Class 从正式（非灰度）ALB Ingress 预填，灰度后端默认取当前工作负载的 Service。
// 文档约束：Header/Cookie 与 Weight 不能配在同一条 Ingress 上——同时启用时自动拆成
// 两条 Ingress（-match / -weight）；已存在的灰度 Ingress 按组预填并走 apply 更新。
// 审查复用上游共享 CreateResourceDialog（多文档 YAML，服务端 dry-run）。radar 零修改。
import { useState } from 'react'
import { Check, Split } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, ConfirmDialog } from '@skyhook-io/k8s-ui'
import { validateRFC1123Subdomain, validatePort, validateRFC1123Label } from '@skyhook-io/k8s-ui/utils/validators'
import { useResources } from '@radar-web/api/client'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import type { SelectedResource } from '@radar-web/types'
import { Field, SectionCard, TextField } from './deploymentFields'
import { matchWorkloadService, podTemplate, workloadPodLabels, workloadTrafficServices } from './SetServiceAction'
import { useWorkloadTarget } from './workloadTarget'

const MINI = 'w-full rounded-md border border-theme-border bg-theme-base px-2 py-1 text-xs text-theme-text-primary'
const P = 'alb.ingress.kubernetes.io/'
const PATH_TYPES = ['Prefix', 'Exact', 'ImplementationSpecific'] as const
type PathType = typeof PATH_TYPES[number]
// HTTP header / cookie 名均为 RFC 7230 token 字符集。
const TOKEN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/

interface CanaryForm {
  name: string
  baseline: string
  ingressClassName: string
  host: string
  path: string
  pathType: PathType
  service: string
  port: string
  header: boolean
  headerKey: string
  headerValue: string
  cookie: boolean
  cookieKey: string
  weight: boolean
  weightValue: string
  order: string
}

const isCanaryIng = (ing: any): boolean => ing?.metadata?.annotations?.[`${P}canary`] === 'true'
const ingPaths = (ing: any): any[] => (ing?.spec?.rules ?? []).flatMap((r: any) => r?.http?.paths ?? [])
const ingServices = (ing: any): string[] => ingPaths(ing).map((p: any) => p?.backend?.service?.name).filter(Boolean)

/** 正式（非灰度）ALB Ingress 候选：灰度规则必须与其共享域名/路径才会命中同一流量。 */
const baselineCandidates = (ingresses: any[]): any[] =>
  (ingresses ?? []).filter((ing: any) => !isCanaryIng(ing) && ing?.spec?.ingressClassName === 'alb')

const hostIssue = (host: string): string | undefined => {
  const trimmed = host.trim()
  if (!trimmed) return undefined
  const check = validateRFC1123Subdomain(trimmed.replace(/^\*\./, ''))
  return check.valid ? undefined : check.error
}

/** 拆分数组：match 组（Header/Cookie）与 weight 组（Weight）各一条 Ingress。 */
const isSplit = (form: CanaryForm): boolean => (form.header || form.cookie) && form.weight

/** 实际将写入的 Ingress 名：已有同组灰度 Ingress 时沿用其名（apply 更新）。 */
function canaryNames(form: CanaryForm, existingMatch: any, existingWeight: any): string[] {
  const base = form.name.trim()
  const split = isSplit(form)
  const names: string[] = []
  if (form.header || form.cookie) names.push(existingMatch?.metadata?.name ?? (split ? `${base}-match` : base))
  if (form.weight) names.push(existingWeight?.metadata?.name ?? (split ? `${base}-weight` : base))
  return names
}

function formIssue(form: CanaryForm, ingresses: any[], existingMatch: any, existingWeight: any): string | undefined {
  const name = form.name.trim()
  if (!name) return 'Enter a name for the canary Ingress.'
  const nameCheck = validateRFC1123Subdomain(name)
  if (!nameCheck.valid) return nameCheck.error
  if (!form.ingressClassName.trim()) return 'Enter the Ingress Class.'
  if (!form.service.trim()) return 'Select the canary backend service.'
  if (!form.port.trim()) return 'Enter the backend port.'
  if (/^\d+$/.test(form.port.trim())) {
    const portCheck = validatePort(form.port.trim())
    if (!portCheck.valid) return portCheck.error
  } else if (!validateRFC1123Label(form.port.trim()).valid) {
    return 'Backend port must be a number or a port name.'
  }
  const host = hostIssue(form.host)
  if (host) return host
  if (!form.path.trim().startsWith('/')) return 'Path must start with "/".'
  if (!form.header && !form.cookie && !form.weight) return 'Enable at least one canary strategy.'
  if (form.header) {
    if (!form.headerKey.trim()) return 'Enter the request header name.'
    if (!TOKEN.test(form.headerKey.trim())) return 'Enter a valid HTTP header name.'
  }
  if (form.cookie) {
    if (!form.cookieKey.trim()) return 'Enter the cookie name.'
    if (!TOKEN.test(form.cookieKey.trim())) return 'Enter a valid cookie name.'
  }
  if (form.weight) {
    const w = form.weightValue.trim()
    if (!/^\d+$/.test(w) || Number(w) > 100) return 'Weight must be a whole number between 0 and 100.'
  }
  if (form.order.trim()) {
    const o = form.order.trim()
    if (!/^\d+$/.test(o) || Number(o) < 1 || Number(o) > 1000) return 'Order must be a whole number between 1 and 1000.'
  }
  // 新名字不能撞上命名空间里其它 Ingress（本次 apply 更新的除外）。
  const names = canaryNames(form, existingMatch, existingWeight)
  const updated = new Set([existingMatch?.metadata?.name, existingWeight?.metadata?.name].filter(Boolean))
  for (const n of names) {
    if (!updated.has(n) && (ingresses ?? []).some((ing: any) => ing?.metadata?.name === n)) {
      return 'This name is already used by another Ingress.'
    }
  }
  return undefined
}

function buildCanary(form: CanaryForm, namespace: string, existingMatch: any, existingWeight: any): Record<string, unknown>[] {
  const split = isSplit(form)
  const base = form.name.trim()
  const port = form.port.trim()
  const rule = {
    ...(form.host.trim() ? { host: form.host.trim() } : {}),
    http: {
      paths: [{
        path: form.path.trim(),
        pathType: form.pathType,
        backend: {
          service: {
            name: form.service.trim(),
            port: /^\d+$/.test(port) ? { number: Number(port) } : { name: port },
          },
        },
      }],
    },
  }
  const order = form.order.trim() ? { [`${P}order`]: String(Number(form.order.trim())) } : {}
  const ingress = (name: string, annotations: Record<string, string>) => ({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: { name, namespace, annotations: { [`${P}canary`]: 'true', ...annotations, ...order } },
    spec: { ingressClassName: form.ingressClassName.trim(), rules: [rule] },
  })
  const docs: Record<string, unknown>[] = []
  if (form.header || form.cookie) {
    docs.push(ingress(existingMatch?.metadata?.name ?? (split ? `${base}-match` : base), {
      ...(form.header ? {
        [`${P}canary-by-header`]: form.headerKey.trim(),
        ...(form.headerValue.trim() ? { [`${P}canary-by-header-value`]: form.headerValue.trim() } : {}),
      } : {}),
      ...(form.cookie ? { [`${P}canary-by-cookie`]: form.cookieKey.trim() } : {}),
    }))
  }
  if (form.weight) {
    docs.push(ingress(existingWeight?.metadata?.name ?? (split ? `${base}-weight` : base), {
      [`${P}canary-weight`]: String(Number(form.weightValue.trim())),
    }))
  }
  return docs
}

// 策略示意图：左侧请求源分流到 Canary（高亮）/ Stable（灰调）两个后端。
// Header/Cookie 在灰度支路标注命中条件，Weight 在干路画实时分流条与百分比。
// 纯展示图形（aria-hidden），语义由卡片 aria-label 与描述文案承载。
function StrategyDiagram({ kind, weight, condition }: { kind: 'header' | 'cookie' | 'weight'; weight: number; condition: string }) {
  const accent = 'var(--color-accent-text)'
  const border = 'var(--color-theme-border)'
  const elevated = 'var(--color-theme-elevated)'
  const base = 'var(--color-theme-base)'
  const secondary = 'var(--color-theme-text-secondary)'
  const tertiary = 'var(--color-theme-text-tertiary)'
  const tag = condition.length > 16 ? `${condition.slice(0, 15)}…` : condition
  const stableW = 72 * (100 - weight) / 100
  return (
    <svg viewBox="0 0 220 76" className="w-full" aria-hidden="true">
      {/* 请求源 */}
      <rect x="1" y="27" width="54" height="22" rx="5" fill={elevated} stroke={border} />
      <text x="28" y="41.5" textAnchor="middle" fontSize="8.5" fill={secondary}>Requests</text>
      {kind === 'weight' ? (
        <g>
          <line x1="55" y1="38" x2="72" y2="38" stroke={border} strokeWidth="1.3" />
          {/* 分流条：灰度占比实时跟随权重输入；百分比标在条上方，窄分段也放得下 */}
          <rect x="72" y="31" width="72" height="14" rx="3" fill={elevated} />
          {weight > 0 && <rect x={72 + stableW} y="31" width={72 - stableW} height="14" fill={accent} />}
          <rect x="72" y="31" width="72" height="14" rx="3" fill="none" stroke={border} />
          <text x={72 + stableW / 2} y="27" textAnchor="middle" fontSize="7" fill={secondary}>{`${100 - weight}%`}</text>
          <text x={72 + stableW + (72 - stableW) / 2} y="27" textAnchor="middle" fontSize="7" fill={accent}>{`${weight}%`}</text>
          <polyline points="144,38 152,17 162,17" fill="none" stroke={accent} strokeWidth="1.3" />
          <polyline points="144,38 152,59 162,59" fill="none" stroke={border} strokeWidth="1.3" />
        </g>
      ) : (
        <g>
          <line x1="55" y1="38" x2="74" y2="38" stroke={border} strokeWidth="1.3" />
          <circle cx="74" cy="38" r="2.2" fill={tertiary} />
          <polyline points="74,38 90,17 162,17" fill="none" stroke={accent} strokeWidth="1.3" />
          <polyline points="74,38 90,59 162,59" fill="none" stroke={border} strokeWidth="1.3" />
          {/* 命中条件为用户数据，不参与汉化 */}
          <g data-no-translate>
            <rect x="88" y="9" width="68" height="15" rx="7.5" fill={base} stroke={accent} strokeOpacity="0.5" />
            <text x="122" y="19.5" textAnchor="middle" fontSize="7.5" fill={accent}>{tag}</text>
          </g>
          <text x="122" y="55" textAnchor="middle" fontSize="7" fill={tertiary}>Other requests</text>
        </g>
      )}
      <polygon points="162,17 156,14 156,20" fill={accent} />
      <polygon points="162,59 156,56 156,62" fill={border} />
      {/* 灰度 / 正式后端 */}
      <rect x="164" y="6" width="55" height="22" rx="5" fill={accent} fillOpacity="0.12" stroke={accent} />
      <text x="191.5" y="20.5" textAnchor="middle" fontSize="8.5" fontWeight="600" fill={accent}>Canary</text>
      <rect x="164" y="48" width="55" height="22" rx="5" fill={elevated} stroke={border} />
      <text x="191.5" y="62.5" textAnchor="middle" fontSize="8.5" fill={secondary}>Stable</text>
    </svg>
  )
}

export function SetCanaryAction({ data, namespace, name, onOpenResource }: {
  /** The live workload object; the button hides for kinds without a pod template. */
  data: any
  namespace: string
  name: string
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  // workloadRef Rollout 解析到被引用 Deployment，其余负载直接用自身。
  const { target, viaRollout } = useWorkloadTarget(data, namespace)
  const podLabels = workloadPodLabels(target)
  const eligible = Boolean(podTemplate(target)) && !data?.metadata?.deletionTimestamp && !target?.metadata?.deletionTimestamp
  const services = useResources<any>('services', namespace, undefined, { enabled: eligible })
  const ingresses = useResources<any>('ingresses', namespace, 'networking.k8s.io', { enabled: eligible })
  const trafficServices = workloadTrafficServices(services.data ?? [], target)
  const service = eligible ? matchWorkloadService(trafficServices, podLabels) : undefined
  // 已路由到该工作负载 Service 的灰度 Ingress 即本次要编辑的对象（可能 match/weight 各一条）。
  const existing = eligible && service
    ? (ingresses.data ?? []).filter((ing: any) => isCanaryIng(ing) && ingServices(ing).includes(service.metadata?.name))
    : []
  if (!eligible) return null
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Canary release"
      className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
    >
      <Split className="w-3.5 h-3.5" />
      Canary
    </button>
    {open && (
      <SetCanaryDialog
        namespace={namespace}
        workloadName={target?.metadata?.name ?? name}
        services={trafficServices}
        service={service}
        ingresses={ingresses.data ?? []}
        existing={existing}
        viaRollout={viaRollout}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    )}
  </>
}

function SetCanaryDialog({ namespace, workloadName, services, service, ingresses, existing, viaRollout, onClose, onOpenResource }: {
  namespace: string
  workloadName: string
  services: any[]
  service: any
  ingresses: any[]
  existing: any[]
  viaRollout: boolean
  onClose: () => void
  onOpenResource: (resource: SelectedResource) => void
}) {
  const { connection } = useConnection()
  const [context] = useState(connection.context)
  const classes = useResources<any>('ingressclasses', undefined, 'networking.k8s.io')
  const existingMatch = existing.find((ing: any) => {
    const a = ing?.metadata?.annotations ?? {}
    return a[`${P}canary-by-header`] || a[`${P}canary-by-cookie`]
  })
  const existingWeight = existing.find((ing: any) => ing?.metadata?.annotations?.[`${P}canary-weight`] !== undefined)
  const baselines = baselineCandidates(ingresses)
  const [form, setForm] = useState<CanaryForm>(() => {
    const first = existing[0]
    if (first) {
      const anno = first.metadata?.annotations ?? {}
      const path = ingPaths(first).find((p: any) => p?.backend?.service?.name === service?.metadata?.name) ?? ingPaths(first)[0]
      const rule = (first.spec?.rules ?? []).find((r: any) => r?.http?.paths?.includes(path))
      const matchAnno = (existingMatch ?? first).metadata?.annotations ?? {}
      const weightAnno = (existingWeight ?? first).metadata?.annotations ?? {}
      const headerKey = matchAnno[`${P}canary-by-header`] ?? ''
      const cookieKey = matchAnno[`${P}canary-by-cookie`] ?? ''
      const weightValue = weightAnno[`${P}canary-weight`]
      return {
        name: existing.length === 1 ? first.metadata?.name ?? '' : `${workloadName}-canary`,
        baseline: baselines.find((ing: any) => (ing.spec?.rules ?? []).some((r: any) => (r.host ?? '') === (rule?.host ?? '')))?.metadata?.name ?? '',
        ingressClassName: first.spec?.ingressClassName ?? 'alb',
        host: rule?.host ?? '',
        path: path?.path ?? '/',
        pathType: PATH_TYPES.includes(path?.pathType) ? path.pathType : 'Prefix',
        service: path?.backend?.service?.name ?? service?.metadata?.name ?? '',
        port: String(path?.backend?.service?.port?.number ?? path?.backend?.service?.port?.name ?? ''),
        header: Boolean(headerKey),
        headerKey,
        headerValue: matchAnno[`${P}canary-by-header-value`] ?? '',
        cookie: Boolean(cookieKey),
        cookieKey,
        weight: weightValue !== undefined,
        weightValue: weightValue ?? '10',
        order: anno[`${P}order`] ?? '',
      }
    }
    // 新建：优先选后端不是当前工作负载的正式 ALB Ingress（当前工作负载即新版本）。
    const baseline = baselines.find((ing: any) => !ingServices(ing).includes(service?.metadata?.name)) ?? baselines[0]
    const rule = baseline?.spec?.rules?.[0]
    const path = rule?.http?.paths?.[0]
    return {
      name: `${workloadName}-canary`,
      baseline: baseline?.metadata?.name ?? '',
      ingressClassName: baseline?.spec?.ingressClassName ?? 'alb',
      host: rule?.host ?? '',
      path: path?.path ?? '/',
      pathType: PATH_TYPES.includes(path?.pathType) ? path.pathType : 'Prefix',
      service: service?.metadata?.name ?? '',
      port: service?.spec?.ports?.[0] ? String(service.spec.ports[0].port) : '',
      header: false,
      headerKey: '',
      headerValue: '',
      cookie: false,
      cookieKey: '',
      weight: true,
      weightValue: '10',
      order: '',
    }
  })
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestForm, setManifestForm] = useState<CanaryForm | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context
  const issue = formIssue(form, ingresses, existingMatch, existingWeight)

  const generate = (from: CanaryForm) => buildCanary(from, namespace, existingMatch, existingWeight).map((d) => yaml.stringify(d)).join('---\n')
  const review = () => {
    if (manifest !== null && manifestForm !== null) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      if (manifest !== generate(manifestForm)) { setReplace(true); return }
    }
    setManifest(generate(form))
    setManifestForm(form)
    setEditing(true)
  }
  const set = (patch: Partial<CanaryForm>) => setForm({ ...form, ...patch })
  // 切换正式 Ingress 时重新预填域名/路径/Class，灰度规则与其共享同一流量入口。
  const pickBaseline = (baselineName: string) => {
    const baseline = baselines.find((ing: any) => ing.metadata?.name === baselineName)
    const rule = baseline?.spec?.rules?.[0]
    const path = rule?.http?.paths?.[0]
    set({
      baseline: baselineName,
      ...(baseline ? {
        ingressClassName: baseline.spec?.ingressClassName ?? 'alb',
        host: rule?.host ?? '',
        path: path?.path ?? '/',
        pathType: PATH_TYPES.includes(path?.pathType) ? path.pathType : 'Prefix',
      } : {}),
    })
  }
  // 选灰度后端 Service 时带上其首个端口，与 Set Ingress 行为一致。
  const pickService = (serviceName: string) => {
    const svc = services.find((s: any) => s.metadata?.name === serviceName)
    const first = svc?.spec?.ports?.[0]
    set({ service: serviceName, port: first ? String(first.port) : '' })
  }
  const canarySvc = services.find((s: any) => s.metadata?.name === form.service)
  const baseline = baselines.find((ing: any) => ing.metadata?.name === form.baseline)
  const stableBackend = baseline ? ingPaths(baseline)[0]?.backend?.service : undefined
  // 选了正式 Ingress 时路由规则锁定为其 host+path 的镜像（ALB canary 按字面相等关联，
  // 不一致会静默失效）；多条规则用下拉选镜像哪条，仅自定义模式保留自由输入。
  const baselineRules: { host: string; path: string; pathType: PathType }[] = (baseline?.spec?.rules ?? []).flatMap((r: any) =>
    (r?.http?.paths ?? []).map((p: any) => ({ host: r?.host ?? '', path: p?.path ?? '/', pathType: (PATH_TYPES.includes(p?.pathType) ? p.pathType : 'Prefix') as PathType })))
  const mirroredRule = baselineRules.findIndex((r: { host: string; path: string; pathType: PathType }) => r.host === form.host.trim() && r.path === form.path.trim() && r.pathType === form.pathType)
  const pickRule = (i: number) => {
    const r = baselineRules[i]
    if (r) set({ host: r.host, path: r.path, pathType: r.pathType })
  }
  const names = canaryNames(form, existingMatch, existingWeight)
  const split = isSplit(form)
  const weightNum = /^\d+$/.test(form.weightValue.trim()) ? Math.min(Number(form.weightValue.trim()), 100) : 0
  const hasUpdate = Boolean(existingMatch || existingWeight)

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Canary release" subject={{ kind: 'Ingress', namespace, name: form.name || 'new canary' }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { setManifest(generate(form)); setManifestForm(form); setReplace(false); setEditing(true) }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode={hasUpdate ? 'apply' : 'create'}
    lockMode={!hasUpdate}
    title={hasUpdate ? 'Update canary release' : 'Canary release'}
    onCreated={(created) => onOpenResource({ kind: 'ingresses', namespace: created.namespace, name: created.name, group: 'networking.k8s.io' })}
  />

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : review}
    title={hasUpdate ? 'Update canary release' : 'Canary release'}
    subject={{ kind: 'Ingress', namespace, name: names.join(', ') || 'new canary' }}
    context={context || undefined}
    effect={hasUpdate
      ? 'Update the canary Ingresses routing to the Service of this workload, then review the exact manifest before anything is written.'
      : 'Create canary Ingresses for this workload, then review the exact manifest before anything is written.'}
    confirmLabel="Review manifest"
    incompleteReason={issue}
    notes={[
      'Canary strategies take effect in the order Header > Cookie > Weight.',
      ...(split ? ['Header/Cookie and Weight cannot share one Ingress, so two Ingresses are written.'] : []),
      'To retire the canary, delete its Ingress instead of setting canary to false, which would send it full traffic.',
      ...(viaRollout ? ['The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.'] : []),
    ]}
  >
    <div className="space-y-3">
      <TextField id="gw-canary-name" label="Canary Ingress name" value={form.name} onChange={(name) => set({ name })} placeholder={`${workloadName}-canary`} hint={split ? 'Two Ingresses are written with the suffixes -match and -weight.' : undefined} />
      <Field label="Namespace"><p className="mt-1 text-xs text-theme-text-primary">{namespace}</p></Field>
      <Field label="Baseline Ingress" hint="Host, path and class pre-fill from the production Ingress.">
        <select id="gw-canary-baseline" className={MINI} value={form.baseline} onChange={(e) => pickBaseline(e.target.value)}>
          <option value="">No baseline — custom rules</option>
          {baselines.map((ing: any) => <option key={ing.metadata?.name} value={ing.metadata?.name}>{ing.metadata?.name}</option>)}
        </select>
      </Field>
      {stableBackend && (
        <p className="text-xs text-theme-text-tertiary">
          Stable backend: <code className="text-theme-text-secondary">{`${stableBackend.name}:${stableBackend.port?.number ?? stableBackend.port?.name ?? ''}`}</code>
        </p>
      )}
      <SectionCard title="Canary backend" hint="Pre-filled from the Service that selects this workload.">
        <div className="grid gap-2 sm:grid-cols-2">
          <select aria-label="Canary service" className={MINI} value={form.service} onChange={(e) => pickService(e.target.value)}>
            <option value="">Select a service</option>
            {services.map((s: any) => <option key={s.metadata?.name} value={s.metadata?.name}>{s.metadata?.name}</option>)}
          </select>
          <input aria-label="Canary port" className={MINI} value={form.port} placeholder="80" list="gw-canary-ports" onChange={(e) => set({ port: e.target.value })} />
          <datalist id="gw-canary-ports">
            {(canarySvc?.spec?.ports ?? []).flatMap((p: any) => [
              <option key={`n${p.port}`} value={String(p.port)} />,
              ...(p.name ? [<option key={`s${p.name}`} value={p.name} />] : []),
            ])}
          </datalist>
        </div>
      </SectionCard>
      <SectionCard title="Routing rule" hint={baseline ? 'Locked to the baseline Ingress: the canary must mirror its host, path and class.' : 'Must share the host and path of the production Ingress.'}>
        {baseline ? (
          <>
            {baselineRules.length > 1 && (
              <Field label="Baseline rule">
                <select aria-label="Canary baseline rule" className={MINI} value={mirroredRule} onChange={(e) => pickRule(Number(e.target.value))}>
                  {mirroredRule < 0 && <option value={-1} disabled>Does not match the baseline</option>}
                  {baselineRules.map((r: { host: string; path: string; pathType: PathType }, i: number) => <option key={i} value={i}>{`${r.host || '*'} ${r.path} (${r.pathType})`}</option>)}
                </select>
              </Field>
            )}
            <div className="grid gap-2 sm:grid-cols-2">
              <Field label="Domain"><p className="mt-1 text-xs text-theme-text-primary">{form.host.trim() || '*'}</p></Field>
              <Field label="Ingress Class"><p className="mt-1 text-xs text-theme-text-primary">{form.ingressClassName}</p></Field>
              <Field label="Path"><p className="mt-1 text-xs text-theme-text-primary">{form.path}</p></Field>
              <Field label="Path type"><p className="mt-1 text-xs text-theme-text-primary">{form.pathType}</p></Field>
            </div>
            {mirroredRule < 0 && (
              <p className="text-xs text-theme-text-tertiary">The current rule matches no rule of the baseline Ingress, so the canary will not take effect.</p>
            )}
          </>
        ) : (
          <>
            <TextField id="gw-canary-host" label="Domain" value={form.host} onChange={(host) => set({ host })} placeholder="e.g. app.example.com · optional" />
            <div className="grid gap-2 sm:grid-cols-2">
              <input aria-label="Canary path" className={MINI} value={form.path} placeholder="/" onChange={(e) => set({ path: e.target.value })} />
              <select aria-label="Canary path type" className={MINI} value={form.pathType} onChange={(e) => set({ pathType: e.target.value as PathType })}>
                <option value="Prefix">Prefix match (Prefix)</option>
                <option value="Exact">Exact match (Exact)</option>
                <option value="ImplementationSpecific">Implementation-specific (ImplementationSpecific)</option>
              </select>
            </div>
            <TextField id="gw-canary-class" label="Ingress Class" value={form.ingressClassName} onChange={(ingressClassName) => set({ ingressClassName })} placeholder="alb" list="gw-canary-classes" />
            <datalist id="gw-canary-classes">
              {(classes.data ?? []).map((c: any) => <option key={c.metadata?.name} value={c.metadata?.name} />)}
            </datalist>
          </>
        )}
      </SectionCard>
      <SectionCard title="Canary strategies" hint="Priority: Header > Cookie > Weight.">
        <div className="grid gap-2 sm:grid-cols-3" role="group" aria-label="Canary strategies">
          {([
            ['header', 'Header', 'Route requests with a matching header to the canary.'],
            ['cookie', 'Cookie', 'Route requests with a matching cookie to the canary.'],
            ['weight', 'Weight', 'Split a percentage of all requests to the canary.'],
          ] as const).map(([key, label, desc]) => (
            <button
              key={key}
              type="button"
              aria-label={label}
              aria-pressed={form[key]}
              onClick={() => set({ [key]: !form[key] } as Partial<CanaryForm>)}
              className={`flex flex-col gap-1.5 rounded-lg border p-2.5 text-left transition-colors ${form[key] ? 'border-accent-text bg-accent-text/5' : 'border-theme-border hover:border-theme-text-tertiary'}`}
            >
              <span className={`flex items-center justify-between text-xs font-medium ${form[key] ? 'text-accent-text' : 'text-theme-text-primary'}`}>
                {label}
                <span className={`flex h-4 w-4 items-center justify-center rounded-full border ${form[key] ? 'border-accent-text bg-accent-text text-theme-base' : 'border-theme-border'}`}>
                  {form[key] && <Check className="h-3 w-3" />}
                </span>
              </span>
              <StrategyDiagram
                kind={key}
                weight={weightNum}
                condition={key === 'header'
                  ? `${form.headerKey.trim() || 'location'}: ${form.headerValue.trim() || 'always'}`
                  : `${form.cookieKey.trim() || 'canary'}=always`}
              />
              <span className="text-[11px] leading-snug text-theme-text-tertiary">{desc}</span>
            </button>
          ))}
        </div>
        {form.header && (
          <div className="grid gap-2 sm:grid-cols-2">
            <TextField id="gw-canary-header-key" label="Header name" value={form.headerKey} onChange={(headerKey) => set({ headerKey })} placeholder="location" />
            <TextField id="gw-canary-header-value" label="Header value" value={form.headerValue} onChange={(headerValue) => set({ headerValue })} placeholder="hz" hint="Without a value, always routes to the canary and never stays on the stable version." />
          </div>
        )}
        {form.cookie && (
          <TextField id="gw-canary-cookie-key" label="Cookie name" value={form.cookieKey} onChange={(cookieKey) => set({ cookieKey })} placeholder="canary" hint="Cookie value always routes to the canary and never stays on the stable version." />
        )}
        {form.weight && (
          <div>
            <div className="flex items-center gap-2">
              <input
                aria-label="Canary weight slider"
                type="range"
                min={0}
                max={100}
                value={weightNum}
                onChange={(e) => set({ weightValue: e.target.value })}
                className="flex-1 accent-blue-500"
              />
              <input
                aria-label="Canary weight percent"
                type="number"
                min={0}
                max={100}
                className={`${MINI} w-20 shrink-0`}
                value={form.weightValue}
                onChange={(e) => set({ weightValue: e.target.value })}
              />
              <span className="text-xs text-theme-text-secondary">%</span>
            </div>
            <p className="mt-1 text-xs text-theme-text-tertiary">Weight 0 removes the canary from the forwarding rule.</p>
          </div>
        )}
        {split && <p className="text-xs text-theme-text-tertiary">Header/Cookie and Weight are written as two separate Ingresses.</p>}
      </SectionCard>
      <SectionCard title="Traffic preview">
        <ul className="space-y-1 text-xs text-theme-text-secondary">
          {form.header && form.headerKey.trim() && (
            <li className="flex items-center gap-2">
              <span>Header</span>
              <code className="rounded border border-theme-border bg-theme-elevated px-1.5 py-0.5">{`${form.headerKey.trim()}: ${form.headerValue.trim() || 'always'}`}</code>
              <span>→</span>
              <span className="font-medium text-accent-text">Canary</span>
            </li>
          )}
          {form.cookie && form.cookieKey.trim() && (
            <li className="flex items-center gap-2">
              <span>Cookie</span>
              <code className="rounded border border-theme-border bg-theme-elevated px-1.5 py-0.5">{`${form.cookieKey.trim()}=always`}</code>
              <span>→</span>
              <span className="font-medium text-accent-text">Canary</span>
            </li>
          )}
          {form.weight ? (
            <li>
              <div className="flex items-center justify-between">
                <span>Other requests</span>
                <span>{`Stable ${100 - weightNum}% / Canary ${weightNum}%`}</span>
              </div>
              <div className="mt-1 flex h-2 overflow-hidden rounded-full border border-theme-border" aria-label="Traffic split">
                <div className="bg-theme-elevated" style={{ width: `${100 - weightNum}%` }} />
                <div className="bg-accent-text" style={{ width: `${weightNum}%` }} />
              </div>
            </li>
          ) : (
            <li className="flex items-center gap-2">
              <span>Other requests</span>
              <span>→</span>
              <span>Stable</span>
            </li>
          )}
        </ul>
        <p className="text-xs text-theme-text-tertiary">
          Ingresses to write: {names.map((n) => <code key={n} className="ml-1 rounded border border-theme-border bg-theme-elevated px-1.5 py-0.5 text-theme-text-secondary">{n}</code>)}
        </p>
      </SectionCard>
      <TextField id="gw-canary-order" label="Rule order" value={form.order} onChange={(order) => set({ order })} type="number" placeholder="10" hint="Optional rule order (1–1000), smaller takes precedence." />
    </div>
  </ActionConfirmDialog>
}