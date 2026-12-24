// 工作负载动作栏的 "Rolling Update" 入口（Set Ingress 左侧，网关补丁注入）。
// 主形态为原地转换：把 Deployment 换成同名 Rollout（模板/选择器原样克隆，
// pod-template-hash 一致 → 认领现有 RS，Pod 零重启、Service/Ingress 零改动），
// canary steps 就位后下次变更按批推进、每批 pause 等人确认（promote）或到时
// 自动放行。转换编排见 convertToInPlace（orphan finalizer → 删 → 同名建）。
// 兼容形态：workloadRef 引用型 Rollout 仍可只编辑其 steps（update 模式），
// 或一键转为原地（convert 模式：转换被引用 Deployment 后删除引用型 Rollout）；
// 内联 Rollout（转换产物）详情页直接编辑自身 steps。Argo workloadRef 不支持
// StatefulSet，故 STS 不显示本入口。入口对 eligible 负载始终显示：集群未提供
// rollouts.argoproj.io CRD 时点击弹通知窗劝联系管理员安装，而不是隐藏入口。
// 审查复用上游共享 CreateResourceDialog（服务端 dry-run）；转换提交走基础
// 对话框 + 自定义 onApply 编排。radar 零修改。
import { useState } from 'react'
import { Layers, Minus } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, ConfirmDialog, CreateResourceDialog as ReviewDialog } from '@skyhook-io/k8s-ui'
import { fetchResourceList, fetchYamlSchemas, useApplyResource, useDeleteResource, usePreviewResources, useResources, useUpdateResource } from '@radar-web/api/client'
import { useAPIResources } from '@radar-web/api/apiResources'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { useCapabilitiesContext } from '@radar-web/contexts/CapabilitiesContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import type { SelectedResource } from '@radar-web/types'
import { AddButton, Field, SectionCard, TextField } from './deploymentFields'
import {
  DEFAULT_BATCHES, DEFAULT_PAUSE_SECONDS, batchPodCount, buildConvertedRollout, buildRollout, findWorkloadRollout,
  formFromSteps, rollingUpdateIssue, type RollingUpdateForm,
} from './rollingUpdateForm'
import { rolloutWorkloadRef, useWorkloadTarget } from './workloadTarget'
import { convertToInPlace } from './convertToInPlace'

// 不带 w-full：批次权重输入框须保持窄宽，避免撑破对话框卡片。
const MINI = 'rounded-md border border-theme-border bg-theme-base px-2 py-1 text-xs text-theme-text-primary'

export function RollingUpdateAction({ data, namespace, name, onOpenResource }: {
  /** The live workload object; the button renders for apps/v1 Deployments, workloadRef Rollouts and inline Rollouts. */
  data: any
  namespace: string
  name: string
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  // 内联 Rollout（原地转换产物）：编辑自身 steps；workloadRef Rollout 解析到被引用 Deployment。
  const inline = data?.kind === 'Rollout' && data?.apiVersion === 'argoproj.io/v1alpha1' && !rolloutWorkloadRef(data)
  const { target, viaRollout } = useWorkloadTarget(data, namespace)
  const eligible = ((target?.kind === 'Deployment' && target?.apiVersion === 'apps/v1') || inline)
    && !data?.metadata?.deletionTimestamp && !target?.metadata?.deletionTimestamp
  const { data: apiResources } = useAPIResources()
  const rolloutsServed = (apiResources ?? []).some((r: any) => r.group === 'argoproj.io' && r.name === 'rollouts')
  const rollouts = useResources<any>('rollouts', namespace, 'argoproj.io', { enabled: eligible && rolloutsServed })
  if (!eligible) return null
  // Rollout 详情页：被编辑的就是当前 Rollout 自身；Deployment 页：找引用它的 Rollout（转换时一并删除）。
  const referencing = viaRollout ? data : inline ? undefined : findWorkloadRollout(rollouts.data ?? [], name)
  const existing = viaRollout || inline ? data : referencing
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Rolling update"
      className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
    >
      <Layers className="w-3.5 h-3.5" />
      Rolling Update
    </button>
    {open && (rolloutsServed ? (
      <RollingUpdateDialog
        deployment={inline ? undefined : target}
        namespace={namespace}
        workloadName={inline ? name : target?.metadata?.name ?? name}
        rollouts={rollouts.data ?? []}
        existing={existing}
        referencing={referencing}
        inline={inline}
        defaultMode={viaRollout || inline ? 'update' : 'convert'}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    ) : (
      <RolloutsMissingDialog namespace={namespace} workloadName={name} onClose={() => setOpen(false)} />
    ))}
  </>
}

// 集群未装 Argo Rollouts 时的通知窗：无 onConfirm，footer 只渲染 Close。
// 安装命令放 pre（汉化护栏跳过），原文留给管理员直接复制。
function RolloutsMissingDialog({ namespace, workloadName, onClose }: { namespace: string; workloadName: string; onClose: () => void }) {
  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={undefined}
    title="Rolling update"
    subject={{ kind: 'Deployment', namespace, name: workloadName }}
    effect="Batched rolling updates need Argo Rollouts, and this cluster does not serve the Rollout CRD."
    confirmLabel="Close"
    notes={[
      'Ask your cluster administrator to install the Argo Rollouts controller, then reopen this dialog.',
      'Until then the Deployment keeps its native rolling update, which has no pause between batches.',
    ]}
  >
    <Field label="Install command for the administrator">
      <pre className="mt-1 overflow-auto rounded-md border border-theme-border bg-theme-well/50 p-2 text-xs text-theme-text-secondary">{`kubectl create namespace argo-rollouts
kubectl apply -n argo-rollouts -f https://github.com/argoproj/argo-rollouts/releases/latest/download/install.yaml`}</pre>
    </Field>
  </ActionConfirmDialog>
}

function RollingUpdateDialog({ deployment, namespace, workloadName, rollouts, existing, referencing, inline, defaultMode, onClose, onOpenResource }: {
  deployment: any
  namespace: string
  workloadName: string
  rollouts: any[]
  existing: any
  referencing: any
  inline: boolean
  defaultMode: 'update' | 'convert'
  onClose: () => void
  onOpenResource: (resource: SelectedResource) => void
}) {
  const { connection } = useConnection()
  const [context] = useState(connection.context)
  const [mode, setMode] = useState<'update' | 'convert'>(defaultMode)
  const canConvert = !inline && Boolean(deployment)
  const canUpdate = Boolean(existing)
  const parsed = existing ? formFromSteps(existing.spec?.strategy?.canary?.steps) : undefined
  const stepsUnsupported = Boolean(existing) && parsed === undefined
  const [form, setForm] = useState<RollingUpdateForm>(() => ({
    name: defaultMode === 'convert' ? workloadName : existing?.metadata?.name ?? `${workloadName}-rollout`,
    batches: parsed?.batches ?? [...DEFAULT_BATCHES],
    pauseMode: parsed?.pauseMode ?? 'manual',
    pauseSeconds: parsed?.pauseSeconds ?? DEFAULT_PAUSE_SECONDS,
  }))
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestForm, setManifestForm] = useState<RollingUpdateForm | null>(null)
  const [manifestMode, setManifestMode] = useState<'update' | 'convert' | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const [converting, setConverting] = useState(false)
  const applyResource = useApplyResource()
  const updateResource = useUpdateResource()
  const deleteResource = useDeleteResource()
  const previewResources = usePreviewResources()
  const { features } = useCapabilitiesContext()
  const contextChanged = context !== connection.context
  const isConvert = mode === 'convert'
  // 转换写入的名字锁定为 Deployment 名；引用型 Rollout 的 steps 表达不了不阻断转换（新对象用表单批次）。
  const issue = isConvert
    ? rollingUpdateIssue({ ...form, name: workloadName }, rollouts, undefined, false)
    : rollingUpdateIssue(form, rollouts, existing, stepsUnsupported)
  const replicas = (isConvert ? referencing?.spec?.replicas : existing?.spec?.replicas) ?? deployment?.spec?.replicas ?? 1
  const hasUpdate = Boolean(existing) && !isConvert

  const generate = (from: RollingUpdateForm, m: 'update' | 'convert') => yaml.stringify(m === 'convert'
    ? buildConvertedRollout(deployment, from, namespace, referencing)
    : buildRollout(from, deployment, namespace, existing))
  const review = () => {
    if (manifest !== null && manifestForm !== null && manifestMode === mode) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      if (manifest !== generate(manifestForm, mode)) { setReplace(true); return }
    }
    setManifest(generate(form, mode))
    setManifestForm(form)
    setManifestMode(mode)
    setEditing(true)
  }
  const set = (patch: Partial<RollingUpdateForm>) => setForm({ ...form, ...patch })
  const setBatch = (index: number, weight: string) => set({ batches: form.batches.map((w, i) => (i === index ? weight : w)) })
  const addBatch = () => {
    const last = Number(form.batches[form.batches.length - 1]) || 0
    set({ batches: [...form.batches, String(Math.min(100, last + 10))] })
  }
  const switchMode = (next: 'update' | 'convert') => {
    setMode(next)
    setForm({ ...form, name: next === 'convert' ? workloadName : existing?.metadata?.name ?? `${workloadName}-rollout` })
    setManifest(null)
    setManifestForm(null)
    setManifestMode(null)
  }
  const pauseText = form.pauseMode === 'timed' ? `pause ${Number(form.pauseSeconds.trim()) || 0}s` : 'pause until promoted'

  // 转换提交：dry-run 只预演 Rollout 清单；真实提交走幂等编排（扩回→orphan 删→同名建→删引用型）。
  const convertApply = async (params: { yaml: string; mode: 'apply' | 'create'; dryRun: boolean; force: boolean; reviewedResourceVersions?: Record<number, string>; reviewedContext?: string }) => {
    if (params.dryRun) return applyResource.mutateAsync(params)
    setConverting(true)
    try {
      return await convertToInPlace(
        { deployment, referencing, manifest: params.yaml, reviewedResourceVersions: params.reviewedResourceVersions, reviewedContext: params.reviewedContext },
        {
          update: (args) => updateResource.mutateAsync(args),
          remove: (args) => deleteResource.mutateAsync(args),
          apply: (args) => applyResource.mutateAsync(args),
          listDeployments: async (ns) => (await fetchResourceList<any>('deployments', { namespaces: [ns], group: 'apps' })).items,
          listReplicaSets: async (ns) => (await fetchResourceList<any>('replicasets', { namespaces: [ns], group: 'apps' })).items,
        },
      )
    } finally {
      setConverting(false)
    }
  }

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Rolling update" subject={{ kind: 'Rollout', namespace, name: isConvert ? workloadName : form.name || 'new rollout' }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { setManifest(generate(form, mode)); setManifestForm(form); setManifestMode(mode); setReplace(false); setEditing(true) }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) {
    if (isConvert) return <ReviewDialog
      open
      onClose={onClose}
      onBack={(draft) => { setManifest(draft); setEditing(false) }}
      backLabel="Back to setup"
      initialYaml={manifest}
      initialMode="create"
      lockMode
      title="Convert to in-place Rollout"
      onApply={convertApply}
      isApplying={converting || applyResource.isPending}
      onPreview={features?.yamlReview ? (params) => previewResources.mutateAsync(params) : undefined}
      isPreviewing={previewResources.isPending}
      previewError={previewResources.error?.message ?? null}
      schemaLoader={features?.yamlSchemas ? fetchYamlSchemas : undefined}
      onCreated={(created) => onOpenResource({ kind: 'rollouts', namespace: created.namespace, name: created.name, group: 'argoproj.io' })}
    />
    return <CreateResourceDialog
      open
      onClose={onClose}
      onBack={(draft) => { setManifest(draft); setEditing(false) }}
      backLabel="Back to setup"
      initialYaml={manifest}
      initialMode={hasUpdate ? 'apply' : 'create'}
      lockMode={!hasUpdate}
      title={hasUpdate ? 'Update rolling update' : 'Rolling update'}
      onCreated={(created) => onOpenResource({ kind: 'rollouts', namespace: created.namespace, name: created.name, group: 'argoproj.io' })}
    />
  }

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : review}
    title={isConvert ? 'Convert to in-place Rollout' : hasUpdate ? 'Update rolling update' : 'Rolling update'}
    subject={{ kind: 'Rollout', namespace, name: isConvert ? workloadName : form.name || 'new rollout' }}
    context={context || undefined}
    effect={isConvert
      ? 'Convert this Deployment to a Rollout with the same name and the batches below, then review the exact manifest before anything is written.'
      : 'Update the canary steps of this Rollout, then review the exact manifest before anything is written.'}
    confirmLabel="Review manifest"
    incompleteReason={issue}
    notes={[
      ...(isConvert ? [
        'The Deployment becomes a Rollout with the same name, selector and Pod template; running Pods are adopted, not restarted.',
        'Services and Ingresses keep working: they select Pods by label, and the labels do not change.',
        'Batches apply to your next change; the conversion itself does not roll the Pods.',
        ...(referencing ? [`The referencing Rollout "${referencing.metadata.name}" is removed after the conversion.`] : []),
      ] : [
        ...(!inline && referencing ? [
          'The Rollout references this Deployment (workloadRef) and takes over its rolling; the Deployment itself is not rewritten.',
          'As batches advance the referenced Deployment is scaled down progressively, and it is scaled back up if the rollout fails or is aborted.',
        ] : []),
        ...(hasUpdate ? ['Reviewing replaces the canary steps of this Rollout; other canary settings are kept.'] : []),
      ]),
      'Promote a paused batch from the topology or the revision history; abort rolls back to the stable version.',
      ...(form.pauseMode === 'timed' ? ['Timed pauses advance on their own; only manual pauses wait for a person.'] : []),
    ]}
  >
    <div className="space-y-3">
      {canConvert && canUpdate && (
        <Field label="Mode">
          <select aria-label="Rolling update mode" className={`${MINI} w-full`} value={mode} onChange={(e) => switchMode(e.target.value as 'update' | 'convert')}>
            <option value="convert">Convert to an in-place Rollout</option>
            <option value="update">Update the existing Rollout</option>
          </select>
        </Field>
      )}
      {isConvert ? (
        <Field label="Rollout name" hint="Same name as the Deployment; the workload kind changes to Rollout.">
          <p className="mt-1 text-xs text-theme-text-primary">{workloadName}</p>
        </Field>
      ) : (
        <TextField id="gw-rolling-name" label="Rollout name" value={form.name} onChange={(name) => set({ name })} placeholder={`${workloadName}-rollout`} />
      )}
      <Field label="Namespace"><p className="mt-1 text-xs text-theme-text-primary">{namespace}</p></Field>
      <Field label="Workload" hint={isConvert
        ? 'The Pod template is copied as-is so running Pods are adopted without restart.'
        : inline
          ? 'Only the canary steps change; everything else in this Rollout is kept.'
          : 'Replicas and selector are taken from this Deployment; its Pod template stays the single source.'}>
        <p className="mt-1 text-xs text-theme-text-primary">{`${workloadName} · ${replicas} replicas`}</p>
      </Field>
      <SectionCard title="Batches" hint="Each batch raises the share of new-version Pods, then pauses.">
        <div className="space-y-2">
          {form.batches.map((weight, index) => (
            <div key={index} className="flex items-center gap-2">
              <span className="w-16 shrink-0 text-xs text-theme-text-secondary">{`Batch ${index + 1}`}</span>
              <input
                aria-label={`Batch weight ${index + 1}`}
                type="number"
                min={1}
                max={100}
                className={`${MINI} w-24 shrink-0`}
                value={weight}
                onChange={(e) => setBatch(index, e.target.value)}
              />
              <span className="text-xs text-theme-text-secondary">%</span>
              <span className="whitespace-nowrap text-xs text-theme-text-tertiary">{`≈ ${batchPodCount(replicas, Number(weight) || 0)} of ${replicas} Pods`}</span>
              <button
                type="button"
                aria-label={`Remove batch ${index + 1}`}
                onClick={() => set({ batches: form.batches.filter((_, i) => i !== index) })}
                className="ml-auto shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <AddButton label="Add batch" onClick={addBatch} />
        </div>
      </SectionCard>
      <SectionCard title="Pause between batches" hint="Manual pauses wait for your confirmation; timed pauses advance on their own.">
        <select aria-label="Pause policy" className={`${MINI} w-full`} value={form.pauseMode} onChange={(e) => set({ pauseMode: e.target.value as RollingUpdateForm['pauseMode'] })}>
          <option value="manual">Wait for manual confirmation</option>
          <option value="timed">Auto-continue after a delay</option>
        </select>
        {form.pauseMode === 'timed' && (
          <TextField id="gw-rolling-pause-seconds" label="Pause duration (seconds)" type="number" value={form.pauseSeconds} onChange={(pauseSeconds) => set({ pauseSeconds })} placeholder="60" />
        )}
      </SectionCard>
      <SectionCard title="Release preview">
        <ul className="space-y-1 text-xs text-theme-text-secondary">
          {form.batches.map((weight, index) => (
            <li key={index}>{`Batch ${index + 1}: ${weight.trim() || '?'}% · ${pauseText}`}</li>
          ))}
          <li>After the last batch the Rollout completes to 100%.</li>
        </ul>
        <p className="text-xs text-theme-text-tertiary">
          Rollout to write: <code className="ml-1 rounded border border-theme-border bg-theme-elevated px-1.5 py-0.5 text-theme-text-secondary">{isConvert ? workloadName : form.name.trim() || 'new rollout'}</code>
        </p>
      </SectionCard>
    </div>
  </ActionConfirmDialog>
}