// 工作负载动作栏的 "Autoscaling" 入口（Convert to Deployment 右侧，网关补丁注入）。
// 引导创建三种弹性伸缩方案：HPA（原生 autoscaling/v2，资源指标 + Prometheus
// 指标 + behavior 精细调节）、CronHPA（ACK 定时伸缩，与 HPA 共存时按官方兼容
// 方案把 scaleTargetRef 指向 HPA）、AHPA（ACK 弹性预测，默认 observer 只观察）。
// 入口对 eligible 负载始终显示：缺 CronHPA/AHPA CRD 时选中该方案给安装引导，
// 缺 metrics-adapter 聚合 API 时 Prometheus 指标行阻断审查并提示安装。
// 已存在指向本负载的同方案对象时反向预填并走 apply 更新，打开时默认选中
// 已有策略的方案；表达不了的形态劝退到 radar 原生 YAML 编辑。存量对象可经
// 确认弹窗走 radar 原生删除通道移除。审查复用 CreateResourceDialog。radar 零修改。
import { useState } from 'react'
import { Gauge, Minus, Trash2 } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, ConfirmDialog } from '@skyhook-io/k8s-ui'
import { useDeleteResource, useResources } from '@radar-web/api/client'
import { useAPIResources } from '@radar-web/api/apiResources'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import type { SelectedResource } from '@radar-web/types'
import { AddButton, CheckField, Field, KvEditor, SectionCard, TextField, updateRow } from './deploymentFields'
import {
  EXTERNAL_METRIC_NAMES, PODS_METRIC_NAMES, PROM_PRESETS, WEEKDAYS,
  ahpaIssue, behaviorPreset, buildAhpa, buildCronHpa, buildHpa, cronFromJob, cronIssue,
  defaultAhpaForm, defaultCronForm, defaultHpaForm, findWorkloadAhpa, findWorkloadCron,
  formFromAhpa, formFromCronHpa, formFromHpa, hpaIssue, workloadHpas,
  type AhpaForm, type AutoscalingScheme, type BehaviorPreset, type BehaviorSide,
  type CronForm, type CronJobRow, type HpaForm, type MetricRow,
} from './autoscalingForm'
import { rolloutWorkloadRef, useWorkloadTarget } from './workloadTarget'

// 不带 w-full：窄输入框须保持窄宽，避免撑破对话框卡片。
const MINI = 'rounded-md border border-theme-border bg-theme-base px-2 py-1 text-xs text-theme-text-primary'

const SCHEME_KIND: Record<AutoscalingScheme, { kind: string; plural: string; group: string }> = {
  hpa: { kind: 'HorizontalPodAutoscaler', plural: 'horizontalpodautoscalers', group: 'autoscaling' },
  cron: { kind: 'CronHorizontalPodAutoscaler', plural: 'cronhorizontalpodautoscalers', group: 'autoscaling.alibabacloud.com' },
  ahpa: { kind: 'AdvancedHorizontalPodAutoscaler', plural: 'advancedhorizontalpodautoscalers', group: 'autoscaling.alibabacloud.com' },
}

export function AutoscalingAction({ data, namespace, name, onOpenResource }: {
  /** The live workload object; the button renders for apps/v1 Deployments, StatefulSets and inline Rollouts. */
  data: any
  namespace: string
  name: string
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  const { target } = useWorkloadTarget(data, namespace)
  const isApps = target?.apiVersion === 'apps/v1' && (target?.kind === 'Deployment' || target?.kind === 'StatefulSet')
  const isInlineRollout = target?.apiVersion === 'argoproj.io/v1alpha1' && target?.kind === 'Rollout' && !rolloutWorkloadRef(target)
  const eligible = (isApps || isInlineRollout) && !data?.metadata?.deletionTimestamp && !target?.metadata?.deletionTimestamp
  const { data: apiResources } = useAPIResources()
  const served = (group: string, plural: string) => (apiResources ?? []).some((r: any) => r.group === group && r.name === plural)
  const cronServed = served('autoscaling.alibabacloud.com', 'cronhorizontalpodautoscalers')
  const ahpaServed = served('autoscaling.alibabacloud.com', 'advancedhorizontalpodautoscalers')
  const promServed = (apiResources ?? []).some((r: any) => r.group === 'custom.metrics.k8s.io' || r.group === 'external.metrics.k8s.io')
  const hpas = useResources<any>('horizontalpodautoscalers', namespace, 'autoscaling', { enabled: eligible })
  const cronhpas = useResources<any>('cronhorizontalpodautoscalers', namespace, 'autoscaling.alibabacloud.com', { enabled: eligible && cronServed })
  const ahpas = useResources<any>('advancedhorizontalpodautoscalers', namespace, 'autoscaling.alibabacloud.com', { enabled: eligible && ahpaServed })
  if (!eligible) return null
  const workloadName = target?.metadata?.name ?? name
  const hpaList = workloadHpas(hpas.data ?? [], target)
  const existingHpa = hpaList[0]
  const existingCron = findWorkloadCron(cronhpas.data ?? [], target, hpaList)
  const existingAhpa = findWorkloadAhpa(ahpas.data ?? [], target)
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Autoscaling"
      className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
    >
      <Gauge className="w-3.5 h-3.5" />
      Autoscaling
    </button>
    {open && (
      <AutoscalingDialog
        // 列表晚到时按存量对象名重挂载，保证预填与 create/apply 判定拿到数据。
        key={`${existingHpa?.metadata?.name ?? ''}|${existingCron?.metadata?.name ?? ''}|${existingAhpa?.metadata?.name ?? ''}`}
        target={target}
        namespace={namespace}
        workloadName={workloadName}
        hpas={hpas.data ?? []}
        cronhpas={cronhpas.data ?? []}
        ahpas={ahpas.data ?? []}
        hpaList={hpaList}
        existingHpa={existingHpa}
        existingCron={existingCron}
        existingAhpa={existingAhpa}
        cronServed={cronServed}
        ahpaServed={ahpaServed}
        promServed={promServed}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    )}
  </>
}

interface DialogProps {
  target: any
  namespace: string
  workloadName: string
  hpas: any[]
  cronhpas: any[]
  ahpas: any[]
  hpaList: any[]
  existingHpa: any
  existingCron: any
  existingAhpa: any
  cronServed: boolean
  ahpaServed: boolean
  promServed: boolean
  onClose: () => void
  onOpenResource: (resource: SelectedResource) => void
}

/** 审查快照：方案 + 三份表单 + 兼容 HPA 选择，重审查时比对是否手改过 YAML。 */
interface Snapshot { scheme: AutoscalingScheme; hpa: HpaForm; cron: CronForm; ahpa: AhpaForm; compat: string }

function AutoscalingDialog(props: DialogProps) {
  const { target, namespace, workloadName, hpas, cronhpas, ahpas, hpaList, existingHpa, existingCron, existingAhpa, cronServed, ahpaServed, promServed, onClose, onOpenResource } = props
  const { connection } = useConnection()
  const [context] = useState(connection.context)
  // 打开即落在已有策略的方案上（HPA 优先），表单初值来自其反向预填。
  const [scheme, setScheme] = useState<AutoscalingScheme>(existingHpa ? 'hpa' : existingCron ? 'cron' : existingAhpa ? 'ahpa' : 'hpa')
  const parsedHpa = existingHpa ? formFromHpa(existingHpa) : undefined
  const parsedCron = existingCron ? formFromCronHpa(existingCron) : undefined
  const parsedAhpa = existingAhpa ? formFromAhpa(existingAhpa) : undefined
  const [hpaForm, setHpaForm] = useState<HpaForm>(() => parsedHpa ?? defaultHpaForm(workloadName))
  const [cronForm, setCronForm] = useState<CronForm>(() => parsedCron ?? defaultCronForm(workloadName))
  const [ahpaForm, setAhpaForm] = useState<AhpaForm>(() => parsedAhpa ?? defaultAhpaForm(workloadName))
  const [compatHpaName, setCompatHpaName] = useState(hpaList[0]?.metadata?.name ?? '')
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestSnap, setManifestSnap] = useState<Snapshot | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const deleteResource = useDeleteResource()
  const contextChanged = context !== connection.context

  const isDeployment = target?.kind === 'Deployment'
  const missingDep = (scheme === 'cron' && !cronServed) || (scheme === 'ahpa' && !ahpaServed)
  const existing = scheme === 'hpa' ? existingHpa : scheme === 'cron' ? existingCron : existingAhpa
  const hasUpdate = Boolean(existing)
  const compatHpa = hpaList.find((hpa: any) => hpa?.metadata?.name === compatHpaName)
  const directCron = (cronhpas ?? []).find((cron: any) => {
    const ref = cron?.spec?.scaleTargetRef
    return ref?.kind === target?.kind && ref?.name === target?.metadata?.name
  })
  const issue = scheme === 'hpa'
    ? hpaIssue(hpaForm, hpas, existingHpa, Boolean(existingHpa && !parsedHpa), promServed)
    : scheme === 'cron'
      ? cronIssue(cronForm, cronhpas, existingCron, Boolean(existingCron && !parsedCron))
      : ahpaIssue(ahpaForm, ahpas, existingAhpa, Boolean(existingAhpa && !parsedAhpa))

  const snapshot = (): Snapshot => ({ scheme, hpa: hpaForm, cron: cronForm, ahpa: ahpaForm, compat: compatHpaName })
  const generate = (snap: Snapshot) => yaml.stringify(snap.scheme === 'hpa'
    ? buildHpa(snap.hpa, target, namespace, existingHpa)
    : snap.scheme === 'cron'
      ? buildCronHpa(snap.cron, target, namespace, existingCron, hpaList.find((hpa: any) => hpa?.metadata?.name === snap.compat))
      : buildAhpa(snap.ahpa, target, namespace, existingAhpa))
  const review = () => {
    const current = snapshot()
    if (manifest !== null && manifestSnap !== null) {
      if (JSON.stringify(current) === JSON.stringify(manifestSnap)) { setEditing(true); return }
      if (manifest !== generate(manifestSnap)) { setReplace(true); return }
    }
    setManifest(generate(current))
    setManifestSnap(current)
    setEditing(true)
  }
  const switchScheme = (next: AutoscalingScheme) => {
    setScheme(next)
    setManifest(null)
    setManifestSnap(null)
  }
  const setHpa = (patch: Partial<HpaForm>) => setHpaForm({ ...hpaForm, ...patch })
  const setCron = (patch: Partial<CronForm>) => setCronForm({ ...cronForm, ...patch })
  const setAhpa = (patch: Partial<AhpaForm>) => setAhpaForm({ ...ahpaForm, ...patch })
  const setJob = (index: number, patch: Partial<CronJobRow>) => setCron({ jobs: updateRow(cronForm.jobs, index, patch) })

  // 删除当前方案的存量对象：带 uid/resourceVersion 前置条件，成功后列表
  // 失效刷新，弹窗按存量名 key 重挂载回到新建态。
  const runDelete = async () => {
    if (!existing) return
    setDeleteError('')
    try {
      const result = await deleteResource.mutateAsync({
        kind: SCHEME_KIND[scheme].plural,
        group: SCHEME_KIND[scheme].group,
        namespace,
        name: existing.metadata?.name,
        uid: existing.metadata?.uid,
        resourceVersion: existing.metadata?.resourceVersion,
      })
      if (result.outcomeUnknown) {
        setDeleteError(result.observationError || 'Deletion outcome unknown; inspect the object before retrying.')
        return
      }
      setConfirmDelete(false)
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error))
    }
  }

  const activeName = (scheme === 'hpa' ? hpaForm.name : scheme === 'cron' ? cronForm.name : ahpaForm.name).trim()
  const schemeTitle = scheme === 'hpa' ? 'HPA' : scheme === 'cron' ? 'CronHPA' : 'AHPA'
  const replicas = target?.spec?.replicas ?? 1

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Autoscaling" subject={{ kind: SCHEME_KIND[scheme].kind, namespace, name: activeName || 'new autoscaler' }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { const current = snapshot(); setManifest(generate(current)); setManifestSnap(current); setReplace(false); setEditing(true) }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (confirmDelete && existing) {
    const cronTargetsHpa = scheme === 'hpa' && existingCron?.spec?.scaleTargetRef?.kind === 'HorizontalPodAutoscaler' && existingCron?.spec?.scaleTargetRef?.name === existing.metadata?.name
    return <ConfirmDialog
      open
      onClose={() => setConfirmDelete(false)}
      onConfirm={() => void runDelete()}
      variant="danger"
      isLoading={deleteResource.isPending}
      title={`Delete ${schemeTitle}?`}
      message={scheme === 'cron'
        ? 'Radar deletes the CronHPA and automatically clears any leftover ownership of the workload replica field when safe. This does not change the replica count or stop other autoscalers.'
        : 'The autoscaler object is deleted from the cluster. The workload keeps its current replicas and is no longer scaled automatically.'}
      confirmLabel="Delete"
    >
      <div className="space-y-2">
        <code data-no-translate className="block rounded border border-theme-border bg-theme-elevated px-2 py-1 text-xs text-theme-text-secondary">{`${SCHEME_KIND[scheme].kind} · ${namespace}/${existing.metadata?.name}`}</code>
        {cronTargetsHpa && <p className="text-xs text-amber-400">A CronHPA targets this HPA. Delete or repoint that CronHPA too, otherwise its scheduled jobs stop working.</p>}
        {deleteError && <p className="text-xs text-red-400">{deleteError}</p>}
      </div>
    </ConfirmDialog>
  }
  if (editing && manifest !== null) {
    return <CreateResourceDialog
      open
      onClose={onClose}
      onBack={(draft) => { setManifest(draft); setEditing(false) }}
      backLabel="Back to setup"
      initialYaml={manifest}
      initialMode={hasUpdate ? 'apply' : 'create'}
      lockMode={!hasUpdate}
      title={`${hasUpdate ? 'Update' : 'Create'} ${schemeTitle}`}
      onCreated={(created) => onOpenResource({ kind: SCHEME_KIND[scheme].plural, namespace: created.namespace, name: created.name, group: SCHEME_KIND[scheme].group })}
    />
  }

  const notes = missingDep
    ? scheme === 'cron'
      ? ['Ask your cluster administrator to install the ack-kubernetes-cronhpa-controller component, then reopen this dialog.']
      : ['Ask your cluster administrator to install the AHPA Controller component, then reopen this dialog.',
        'AHPA also needs the application-intelligence ConfigMap pointing at your Prometheus instance and at least 7 days of collected history.']
    : scheme === 'hpa'
      ? ['The autoscaler adjusts replicas between the minimum and maximum to keep the metrics near their targets.',
        ...(hasUpdate ? ['Reviewing updates this HorizontalPodAutoscaler.'] : []),
        ...(directCron ? ['A CronHPA targets this workload directly and may overwrite the replicas set by this HPA.'] : [])]
      : scheme === 'cron'
        ? compatHpa
          ? ['The CronHPA targets the HorizontalPodAutoscaler so scheduled scaling and metric scaling cooperate instead of overwriting each other.',
            'Scheduled target replicas raise or lower the min and max bounds of the HPA.']
          : ['Jobs set the workload replicas at the scheduled times.',
            ...(hasUpdate ? ['Reviewing updates this CronHorizontalPodAutoscaler.'] : [])]
        : ['AHPA learns from at least 7 days of Prometheus history before predictions become useful.',
          'Observer mode only records predictions, so switch to auto after the predictions look right.',
          ...(hpaList.length > 0 ? ['An HPA already scales this workload and running AHPA in auto mode at the same time can fight over replicas.'] : []),
          ...(hasUpdate ? ['Reviewing updates this AdvancedHorizontalPodAutoscaler.'] : [])]

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={missingDep || issue ? undefined : review}
    title="Autoscaling"
    subject={{ kind: SCHEME_KIND[scheme].kind, namespace, name: activeName || 'new autoscaler' }}
    context={context || undefined}
    effect={missingDep
      ? scheme === 'cron'
        ? 'Scheduled scaling needs the CronHPA controller, and this cluster does not serve the CronHorizontalPodAutoscaler CRD.'
        : 'Predictive scaling needs the AHPA controller, and this cluster does not serve the AdvancedHorizontalPodAutoscaler CRD.'
      : 'Set up automatic scaling for this workload, then review the exact manifest before anything is written.'}
    confirmLabel={missingDep ? 'Close' : 'Review manifest'}
    incompleteReason={missingDep ? undefined : issue}
    notes={notes}
  >
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2">
        {(['hpa', 'cron', 'ahpa'] as const).map((id) => {
          const title = id === 'hpa' ? 'HPA' : id === 'cron' ? 'CronHPA' : 'AHPA'
          const desc = id === 'hpa' ? 'Metric-driven scaling' : id === 'cron' ? 'Scheduled scaling' : 'Predictive scaling'
          const ready = id === 'hpa' || (id === 'cron' ? cronServed : ahpaServed)
          const disabled = id === 'ahpa' && !isDeployment
          const configured = id === 'hpa' ? Boolean(existingHpa) : id === 'cron' ? Boolean(existingCron) : Boolean(existingAhpa)
          const status = disabled ? 'Deployment only' : configured ? 'Configured' : id === 'hpa' ? 'Built in' : ready ? 'Ready' : 'Component missing'
          return (
            <button
              key={id}
              type="button"
              aria-label={title}
              aria-pressed={scheme === id}
              disabled={disabled}
              onClick={() => switchScheme(id)}
              className={`flex flex-col items-start gap-0.5 rounded-lg border p-2 text-left disabled:opacity-50 ${scheme === id ? 'border-accent-border bg-theme-elevated' : 'border-theme-border'}`}
            >
              <span className="text-xs font-semibold text-theme-text-primary">{title}</span>
              <span className="text-[11px] text-theme-text-tertiary">{desc}</span>
              <span className={`text-[11px] ${configured && !disabled ? 'text-emerald-400' : ready && !disabled ? 'text-theme-text-tertiary' : 'text-amber-400'}`}>{status}</span>
            </button>
          )
        })}
      </div>
      {missingDep ? (
        scheme === 'cron' ? (
          <Field label="Install guidance for the administrator">
            <p className="mt-1 text-xs text-theme-text-secondary">In the ACK console open the cluster, go to Components and install ack-kubernetes-cronhpa-controller.</p>
          </Field>
        ) : (
          <Field label="Prometheus data source for the administrator">
            <pre className="mt-1 overflow-auto rounded-md border border-theme-border bg-theme-well/50 p-2 text-xs text-theme-text-secondary">{`apiVersion: v1
kind: ConfigMap
metadata:
  name: application-intelligence
  namespace: kube-system
data:
  prometheusUrl: "<ARMS Prometheus HTTP API URL>"
  token: "<optional access token>"`}</pre>
          </Field>
        )
      ) : (
        <>
          <TextField id="gw-auto-name" label="Name" value={scheme === 'hpa' ? hpaForm.name : scheme === 'cron' ? cronForm.name : ahpaForm.name} onChange={(name) => (scheme === 'hpa' ? setHpa({ name }) : scheme === 'cron' ? setCron({ name }) : setAhpa({ name }))} placeholder={`${workloadName}-${scheme === 'hpa' ? 'hpa' : scheme === 'cron' ? 'cronhpa' : 'ahpa'}`} />
          <Field label="Namespace"><p className="mt-1 text-xs text-theme-text-primary">{namespace}</p></Field>
          <Field label="Workload" hint="The autoscaler drives the replicas of this workload through its scale subresource.">
            <p className="mt-1 text-xs text-theme-text-primary">{`${workloadName} · ${replicas} replicas`}</p>
          </Field>
          {existing && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-theme-border p-2">
              <span className="flex min-w-0 items-center gap-2 text-xs text-theme-text-secondary">
                Existing configuration
                <code data-no-translate className="truncate text-theme-text-primary">{existing.metadata?.name}</code>
              </span>
              <button
                type="button"
                aria-label={`Delete ${schemeTitle}`}
                onClick={() => { setDeleteError(''); setConfirmDelete(true) }}
                className="flex shrink-0 items-center gap-1 rounded-md border border-red-500/40 px-2 py-1 text-xs font-medium text-red-400 hover:bg-red-500/10"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </button>
            </div>
          )}
          {scheme === 'hpa' && <HpaSections form={hpaForm} set={setHpa} promServed={promServed} />}
          {scheme === 'cron' && (
            <CronSections
              form={cronForm} set={setCron} setJob={setJob}
              hpaList={hpaList} compatHpaName={compatHpaName} setCompatHpaName={setCompatHpaName}
              workloadName={workloadName}
            />
          )}
          {scheme === 'ahpa' && <AhpaSections form={ahpaForm} set={setAhpa} />}
        </>
      )}
    </div>
  </ActionConfirmDialog>
}

// ── HPA 分区 ────────────────────────────────────────────────────────

function ReplicaRange({ min, max, onMin, onMax }: { min: string; max: string; onMin: (v: string) => void; onMax: (v: string) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      <TextField id="gw-auto-min" label="Minimum replicas" type="number" value={min} onChange={onMin} placeholder="1" />
      <TextField id="gw-auto-max" label="Maximum replicas" type="number" value={max} onChange={onMax} placeholder="10" />
    </div>
  )
}

function metricTypeSwitch(row: MetricRow, type: MetricRow['type']): MetricRow {
  if (type === 'Resource') return { type: 'Resource', resource: 'cpu', utilization: '50' }
  const metric = row.type === 'Resource' ? '' : row.metric
  const targetValue = row.type === 'Resource' ? '' : row.targetValue
  if (type === 'Pods') return { type: 'Pods', metric, targetValue }
  return { type: 'External', metric, targetType: 'AverageValue', targetValue, labels: row.type === 'External' ? row.labels : [] }
}

function HpaSections({ form, set, promServed }: { form: HpaForm; set: (patch: Partial<HpaForm>) => void; promServed: boolean }) {
  const setMetric = (index: number, row: MetricRow) => set({ metrics: updateRow(form.metrics, index, row) })
  const hasPromRows = form.metrics.some((row) => row.type !== 'Resource')
  return (
    <>
      <ReplicaRange min={form.minReplicas} max={form.maxReplicas} onMin={(minReplicas) => set({ minReplicas })} onMax={(maxReplicas) => set({ maxReplicas })} />
      <SectionCard title="Metrics" hint="Resource metrics come from metrics-server while Prometheus metrics come from the metrics adapter.">
        <datalist id="gw-pods-metrics">{PODS_METRIC_NAMES.map((name) => <option key={name} value={name} />)}</datalist>
        <datalist id="gw-external-metrics">{EXTERNAL_METRIC_NAMES.map((name) => <option key={name} value={name} />)}</datalist>
        {form.metrics.map((row, index) => (
          <div key={index} className="space-y-2 rounded-md border border-theme-border p-2">
            <div className="flex items-center gap-2">
              <select aria-label={`Metric type ${index + 1}`} className={`${MINI} flex-1`} value={row.type} onChange={(e) => setMetric(index, metricTypeSwitch(row, e.target.value as MetricRow['type']))}>
                <option value="Resource">Resource</option>
                <option value="Pods">Pods (Prometheus)</option>
                <option value="External">External (Prometheus)</option>
              </select>
              <button type="button" aria-label={`Remove metric ${index + 1}`} onClick={() => set({ metrics: form.metrics.filter((_, i) => i !== index) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>
            {row.type === 'Resource' ? (
              <div className="flex items-center gap-2">
                <select aria-label={`Resource ${index + 1}`} className={`${MINI} flex-1`} value={row.resource} onChange={(e) => setMetric(index, { ...row, resource: e.target.value as 'cpu' | 'memory' })}>
                  <option value="cpu">CPU</option>
                  <option value="memory">Memory</option>
                </select>
                <input aria-label={`Utilization ${index + 1}`} type="number" min={1} max={100} className={`${MINI} w-24`} value={row.utilization} onChange={(e) => setMetric(index, { ...row, utilization: e.target.value })} />
                <span className="text-xs text-theme-text-secondary">%</span>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <input aria-label={`Metric name ${index + 1}`} list={row.type === 'Pods' ? 'gw-pods-metrics' : 'gw-external-metrics'} className={`${MINI} flex-1`} value={row.metric} placeholder="http_requests_per_second" spellCheck={false} data-no-translate onChange={(e) => setMetric(index, { ...row, metric: e.target.value })} />
                  {row.type === 'External' && (
                    <select aria-label={`Target type ${index + 1}`} className={`${MINI} w-32`} value={row.targetType} onChange={(e) => setMetric(index, { ...row, targetType: e.target.value as 'Value' | 'AverageValue' })}>
                      <option value="AverageValue">AverageValue</option>
                      <option value="Value">Value</option>
                    </select>
                  )}
                  <input aria-label={`Target value ${index + 1}`} className={`${MINI} w-28`} value={row.targetValue} placeholder="500m" spellCheck={false} onChange={(e) => setMetric(index, { ...row, targetValue: e.target.value })} />
                </div>
                {row.type === 'External' && (
                  <KvEditor rows={row.labels} onChange={(labels) => setMetric(index, { ...row, labels })} what={`Metric ${index + 1} label`} keyLabel="Label" valueLabel="Value" />
                )}
              </>
            )}
          </div>
        ))}
        <div className="flex items-center gap-3">
          <AddButton label="Add metric" onClick={() => set({ metrics: [...form.metrics, { type: 'Resource', resource: 'cpu', utilization: '50' }] })} />
          <select
            aria-label="Preset metric"
            className={MINI}
            value=""
            onChange={(e) => {
              const preset = PROM_PRESETS[Number(e.target.value)]
              if (preset) set({ metrics: [...form.metrics, structuredClone(preset.row)] })
            }}
          >
            <option value="">Insert a preset metric…</option>
            {PROM_PRESETS.map((preset, index) => <option key={index} value={index}>{preset.label}</option>)}
          </select>
        </div>
        {!promServed && hasPromRows && (
          <p className="text-xs text-amber-400">The metrics adapter API is not registered in this cluster, so Prometheus metrics cannot be served yet.</p>
        )}
      </SectionCard>
      <SectionCard title="Scaling behavior" hint="Tune how fast the autoscaler scales up and down.">
        <CheckField label="Tune scaling behavior" checked={form.behaviorEnabled} onChange={(behaviorEnabled) => set({ behaviorEnabled })} />
        {form.behaviorEnabled && (
          <>
            <select
              aria-label="Behavior preset"
              className={`${MINI} w-full`}
              value=""
              onChange={(e) => { if (e.target.value) set(behaviorPreset(e.target.value as BehaviorPreset)) }}
            >
              <option value="">Apply a behavior preset…</option>
              <option value="default">Default</option>
              <option value="fastUp">Fast scale-up</option>
              <option value="fastUpSlowDown">Fast scale-up, slow scale-down</option>
              <option value="noScaleDown">No scale-down</option>
            </select>
            <BehaviorSideEditor label="Scale-up" value={form.scaleUp} onChange={(scaleUp) => set({ scaleUp })} />
            <BehaviorSideEditor label="Scale-down" value={form.scaleDown} onChange={(scaleDown) => set({ scaleDown })} />
          </>
        )}
      </SectionCard>
    </>
  )
}

function BehaviorSideEditor({ label, value, onChange }: { label: string; value: BehaviorSide; onChange: (next: BehaviorSide) => void }) {
  return (
    <div className="space-y-2 rounded-md border border-theme-border p-2">
      <div className="flex items-center gap-2">
        <span className="w-20 shrink-0 text-xs font-medium text-theme-text-primary">{label}</span>
        <input aria-label={`${label} stabilization window`} type="number" min={0} max={3600} className={`${MINI} w-24`} value={value.stabilization} onChange={(e) => onChange({ ...value, stabilization: e.target.value })} />
        <span className="text-xs text-theme-text-tertiary">seconds</span>
        <select aria-label={`${label} select policy`} className={`${MINI} flex-1`} value={value.selectPolicy} onChange={(e) => onChange({ ...value, selectPolicy: e.target.value as BehaviorSide['selectPolicy'] })}>
          <option value="Max">Max</option>
          <option value="Min">Min</option>
          <option value="Disabled">Disabled</option>
        </select>
      </div>
      {value.selectPolicy !== 'Disabled' && (
        <>
          {value.policies.map((policy, index) => (
            <div key={index} className="flex items-center gap-2">
              <select aria-label={`${label} policy type ${index + 1}`} className={`${MINI} w-24`} value={policy.type} onChange={(e) => onChange({ ...value, policies: updateRow(value.policies, index, { type: e.target.value as 'Percent' | 'Pods' }) })}>
                <option value="Percent">Percent</option>
                <option value="Pods">Pods</option>
              </select>
              <input aria-label={`${label} policy value ${index + 1}`} type="number" min={1} className={`${MINI} w-20`} value={policy.value} onChange={(e) => onChange({ ...value, policies: updateRow(value.policies, index, { value: e.target.value }) })} />
              <span className="text-xs text-theme-text-tertiary">per</span>
              <input aria-label={`${label} policy period ${index + 1}`} type="number" min={1} max={1800} className={`${MINI} w-20`} value={policy.periodSeconds} onChange={(e) => onChange({ ...value, policies: updateRow(value.policies, index, { periodSeconds: e.target.value }) })} />
              <span className="text-xs text-theme-text-tertiary">s</span>
              <button type="button" aria-label={`Remove ${label} policy ${index + 1}`} onClick={() => onChange({ ...value, policies: value.policies.filter((_, i) => i !== index) })} className="ml-auto shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <AddButton label={`Add ${label} policy`} onClick={() => onChange({ ...value, policies: [...value.policies, { type: 'Pods', value: '4', periodSeconds: '60' }] })} />
        </>
      )}
    </div>
  )
}

// ── CronHPA 分区 ────────────────────────────────────────────────────

function CronSections({ form, set, setJob, hpaList, compatHpaName, setCompatHpaName, workloadName }: {
  form: CronForm
  set: (patch: Partial<CronForm>) => void
  setJob: (index: number, patch: Partial<CronJobRow>) => void
  hpaList: any[]
  compatHpaName: string
  setCompatHpaName: (name: string) => void
  workloadName: string
}) {
  return (
    <>
      {hpaList.length > 0 ? (
        <Field label="Compatible HPA" hint="With an HPA present the CronHPA targets it instead of the workload, so both scalers cooperate.">
          <select aria-label="Compatible HPA" className={`${MINI} mt-1 w-full`} value={compatHpaName} onChange={(e) => setCompatHpaName(e.target.value)}>
            {hpaList.map((hpa: any) => <option key={hpa.metadata.name} value={hpa.metadata.name}>{hpa.metadata.name}</option>)}
          </select>
        </Field>
      ) : (
        <Field label="Scale target"><p className="mt-1 text-xs text-theme-text-primary">{workloadName}</p></Field>
      )}
      <SectionCard title="Scheduled jobs" hint="Each job sets the target replicas at its scheduled times.">
        {form.jobs.map((job, index) => (
          <div key={index} className="space-y-2 rounded-md border border-theme-border p-2">
            <div className="flex items-center gap-2">
              <input aria-label={`Job name ${index + 1}`} className={`${MINI} flex-1`} value={job.name} placeholder="scale-up" onChange={(e) => setJob(index, { name: e.target.value })} />
              <input aria-label={`Target replicas ${index + 1}`} type="number" min={0} className={`${MINI} w-24`} value={job.targetSize} onChange={(e) => setJob(index, { targetSize: e.target.value })} />
              <button type="button" aria-label={`Remove job ${index + 1}`} onClick={() => set({ jobs: form.jobs.filter((_, i) => i !== index) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="flex items-center gap-2">
              <select aria-label={`Schedule mode ${index + 1}`} className={`${MINI} flex-1`} value={job.mode} onChange={(e) => setJob(index, { mode: e.target.value as CronJobRow['mode'] })}>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="hourly">Hourly</option>
                <option value="custom">Custom cron</option>
              </select>
              {(job.mode === 'daily' || job.mode === 'weekly') && (
                <input aria-label={`Time ${index + 1}`} type="time" className={`${MINI} w-28`} value={job.time} onChange={(e) => setJob(index, { time: e.target.value })} />
              )}
              {job.mode === 'weekly' && (
                <select aria-label={`Weekday ${index + 1}`} className={`${MINI} w-24`} value={job.weekday} onChange={(e) => setJob(index, { weekday: e.target.value })}>
                  {WEEKDAYS.map((day, i) => <option key={day} value={String(i)}>{day}</option>)}
                </select>
              )}
              {job.mode === 'hourly' && (
                <input aria-label={`Minute ${index + 1}`} type="number" min={0} max={59} className={`${MINI} w-20`} value={job.minute} onChange={(e) => setJob(index, { minute: e.target.value })} />
              )}
              {job.mode === 'custom' && (
                <input aria-label={`Cron expression ${index + 1}`} className={`${MINI} flex-1`} value={job.schedule} placeholder="0 0 9 * * *" spellCheck={false} data-no-translate onChange={(e) => setJob(index, { schedule: e.target.value })} />
              )}
            </div>
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs text-theme-text-secondary">
                <input aria-label={`Run once ${index + 1}`} type="checkbox" checked={job.runOnce} onChange={(e) => setJob(index, { runOnce: e.target.checked })} className="h-3.5 w-3.5 accent-blue-500" />
                Run once
              </label>
              <code data-no-translate className="rounded border border-theme-border bg-theme-elevated px-1.5 py-0.5 text-[11px] text-theme-text-secondary">{cronFromJob(job)}</code>
            </div>
          </div>
        ))}
        <AddButton label="Add job" onClick={() => set({ jobs: [...form.jobs, { name: `job-${form.jobs.length + 1}`, mode: 'daily', time: '18:00', weekday: '1', minute: '0', schedule: '0 0 18 * * *', targetSize: '1', runOnce: false }] })} />
      </SectionCard>
      <SectionCard title="Exclude dates" hint="Jobs are skipped on dates matching these cron expressions.">
        <CheckField label="Exclude dates" checked={form.excludeEnabled} onChange={(excludeEnabled) => set({ excludeEnabled })} />
        {form.excludeEnabled && (
          <>
            {form.excludeDates.map((date, index) => (
              <div key={index} className="flex items-center gap-2">
                <input aria-label={`Exclude date ${index + 1}`} className={`${MINI} flex-1`} value={date} placeholder="* * * 15 11 *" spellCheck={false} data-no-translate onChange={(e) => set({ excludeDates: form.excludeDates.map((d, i) => (i === index ? e.target.value : d)) })} />
                <button type="button" aria-label={`Remove exclude date ${index + 1}`} onClick={() => set({ excludeDates: form.excludeDates.filter((_, i) => i !== index) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                  <Minus className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            <AddButton label="Add exclude date" onClick={() => set({ excludeDates: [...form.excludeDates, ''] })} />
          </>
        )}
      </SectionCard>
    </>
  )
}

// ── AHPA 分区 ───────────────────────────────────────────────────────

function AhpaSections({ form, set }: { form: AhpaForm; set: (patch: Partial<AhpaForm>) => void }) {
  return (
    <>
      <ReplicaRange min={form.minReplicas} max={form.maxReplicas} onMin={(minReplicas) => set({ minReplicas })} onMax={(maxReplicas) => set({ maxReplicas })} />
      <Field label="Scaling strategy" hint="Observer records predictions without scaling while auto lets AHPA scale the workload.">
        <select aria-label="Scaling strategy" className={`${MINI} mt-1 w-full`} value={form.scaleStrategy} onChange={(e) => set({ scaleStrategy: e.target.value as AhpaForm['scaleStrategy'] })}>
          <option value="observer">Observer (no scaling)</option>
          <option value="auto">Auto (AHPA scales)</option>
          <option value="proactive">Proactive prediction only</option>
          <option value="reactive">Reactive prediction only</option>
        </select>
      </Field>
      <SectionCard title="Metrics" hint="AHPA predicts the resource demand from historical utilization.">
        {form.metrics.map((row, index) => (
          <div key={index} className="flex items-center gap-2">
            <select aria-label={`Resource ${index + 1}`} className={`${MINI} flex-1`} value={row.resource} onChange={(e) => set({ metrics: updateRow(form.metrics, index, { resource: e.target.value as 'cpu' | 'memory' }) })}>
              <option value="cpu">CPU</option>
              <option value="memory">Memory</option>
            </select>
            <input aria-label={`Utilization ${index + 1}`} type="number" min={1} max={100} className={`${MINI} w-24`} value={row.utilization} onChange={(e) => set({ metrics: updateRow(form.metrics, index, { utilization: e.target.value }) })} />
            <span className="text-xs text-theme-text-secondary">%</span>
            <button type="button" aria-label={`Remove metric ${index + 1}`} onClick={() => set({ metrics: form.metrics.filter((_, i) => i !== index) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
              <Minus className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        <AddButton label="Add metric" onClick={() => set({ metrics: [...form.metrics, { resource: 'memory', utilization: '60' }] })} />
      </SectionCard>
      <SectionCard title="Prediction" hint="The quantile controls how conservative the prediction is.">
        <TextField id="gw-ahpa-quantile" label="Prediction quantile (%)" type="number" value={form.quantile} onChange={(quantile) => set({ quantile })} placeholder="99" hint="Higher is more conservative, and 90 to 99 is recommended." />
        <TextField id="gw-ahpa-forward" label="Cold-start time (seconds)" type="number" value={form.scaleUpForward} onChange={(scaleUpForward) => set({ scaleUpForward })} placeholder="180" hint="Time for a new Pod to become Ready, so AHPA scales up ahead of demand." />
        <TextField id="gw-ahpa-stabilization" label="Scale-down cooldown (seconds)" type="number" value={form.stabilization} onChange={(stabilization) => set({ stabilization })} placeholder="300" />
      </SectionCard>
      <SectionCard title="Instance bounds" hint="Override the replica bounds during specific time windows.">
        <CheckField label="Time-based instance bounds" checked={form.boundsEnabled} onChange={(boundsEnabled) => set({ boundsEnabled })} />
        {form.boundsEnabled && (
          <>
            {form.bounds.map((row, index) => (
              <div key={index} className="flex items-center gap-2">
                <input aria-label={`Bounds cron ${index + 1}`} className={`${MINI} flex-1`} value={row.cron} placeholder="* 0-8 ? * MON-FRI" spellCheck={false} data-no-translate onChange={(e) => set({ bounds: updateRow(form.bounds, index, { cron: e.target.value }) })} />
                <input aria-label={`Bounds minimum ${index + 1}`} type="number" min={1} className={`${MINI} w-20`} value={row.minReplicas} onChange={(e) => set({ bounds: updateRow(form.bounds, index, { minReplicas: e.target.value }) })} />
                <input aria-label={`Bounds maximum ${index + 1}`} type="number" min={1} className={`${MINI} w-20`} value={row.maxReplicas} onChange={(e) => set({ bounds: updateRow(form.bounds, index, { maxReplicas: e.target.value }) })} />
                <button type="button" aria-label={`Remove bounds row ${index + 1}`} onClick={() => set({ bounds: form.bounds.filter((_, i) => i !== index) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                  <Minus className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            <AddButton label="Add bounds row" onClick={() => set({ bounds: [...form.bounds, { cron: '* 0-8 ? * MON-FRI', minReplicas: '1', maxReplicas: '10' }] })} />
          </>
        )}
      </SectionCard>
    </>
  )
}