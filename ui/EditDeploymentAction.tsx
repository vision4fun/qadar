// 工作负载动作栏的 "Edit" 入口（Set Ingress 左侧，网关补丁注入）。
// 目标为 apps/v1 Deployment / StatefulSet / DaemonSet；workloadRef 形态的 Rollout 解析到
// 被引用的 Deployment 上编辑（Rollout 本体不改写）；内联模板 Rollout（原地
// 转换产物）直接编辑自身，canary 策略等 Rollout 专属配置原样保留。
// 与新建 Deployment 共用同一引导式表单（DeploymentFormBody）：从实时对象反向
// 预填（formFromDeployment），审查时把表单合并回实时对象（mergeDeployment）——
// 表单未覆盖的配置原样保留并在界面披露，选择器不可变、名称/命名空间锁定。
// StatefulSet 的 updateStrategy/serviceName/volumeClaimTemplates 不建模、原样保留。
// 审查仍复用上游共享 CreateResourceDialog（apply 模式 + 服务端 dry-run）。
// radar 零修改。
import { useState } from 'react'
import { Pencil } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, ConfirmDialog } from '@skyhook-io/k8s-ui'
import type { YamlPreviewResponse } from '@radar-web/api/client'
import { useConnection } from '@radar-web/context/ConnectionContext'
import type { ResourceRef } from '@radar-web/types'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import {
  deploymentKept, editIssue, formFromDeployment, mergeDeployment, type DeploymentForm, type FormWorkloadKind,
} from './deploymentForm'
import { DeploymentFormBody } from './DeploymentFormBody'
import { CHECKING_REPLICA_SCALERS, useReplicaScaling, useWorkloadTarget } from './workloadTarget'

export function EditDeploymentAction({ data, namespace, name, scalers }: {
  /** apps/v1 工作负载、workloadRef Rollout 和内联 Rollout 的实时对象。 */
  data: any
  namespace: string
  name: string
  scalers?: ResourceRef[]
}) {
  const [open, setOpen] = useState(false)
  const { target, viaRollout } = useWorkloadTarget(data, namespace)
  const kind = target?.kind
  const eligible = (((kind === 'Deployment' || kind === 'StatefulSet' || kind === 'DaemonSet') && target?.apiVersion === 'apps/v1')
    || (kind === 'Rollout' && target?.apiVersion === 'argoproj.io/v1alpha1'))
    && !data?.metadata?.deletionTimestamp && !target?.metadata?.deletionTimestamp
  if (!eligible) return null
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label={`Edit ${kind}`}
      className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
    >
      <Pencil className="w-3.5 h-3.5" />
      Edit
    </button>
    {open && <EditDeploymentDialog data={target} kind={kind} viaRollout={viaRollout} namespace={namespace} name={target?.metadata?.name ?? name} scalers={viaRollout ? undefined : scalers} onClose={() => setOpen(false)} />}
  </>
}

function EditDeploymentDialog({ data, kind, viaRollout, namespace, name, scalers, onClose }: {
  data: any
  kind: FormWorkloadKind
  viaRollout: boolean
  namespace: string
  name: string
  scalers?: ResourceRef[]
  onClose: () => void
}) {
  const { connection } = useConnection()
  // Pin the context and the live object the form was opened against: a switch
  // or an external update mid-flow must not silently retarget the merge base.
  const [context] = useState(connection.context)
  const [base] = useState(data)
  const [form, setForm] = useState<DeploymentForm>(() => formFromDeployment(base))
  const [containerIndex, setContainerIndex] = useState(0)
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestForm, setManifestForm] = useState<DeploymentForm | null>(null)
  const [generatedManifest, setGeneratedManifest] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context
  const kept = deploymentKept(base)
  const hasReplicas = kind !== 'DaemonSet'
  const replicaScaling = useReplicaScaling(data, namespace, hasReplicas ? scalers : undefined, hasReplicas)
  const replicasManaged = hasReplicas && Boolean(replicaScaling.scalers)
  const currentReplicas = String(data.spec?.replicas ?? 1)
  const issue = replicaScaling.checking ? CHECKING_REPLICA_SCALERS : editIssue(base, replicasManaged ? { ...form, replicas: currentReplicas } : form)
  const buildManifest = (from: DeploymentForm) => yaml.stringify(mergeDeployment(base, from, {
    omitReplicas: replicasManaged || Number(from.replicas) === (base.spec?.replicas ?? 1),
  }))
  const replaceManifest = () => {
    const next = buildManifest(form)
    setManifest(next)
    setGeneratedManifest(next)
    setManifestForm(form)
    setEditing(true)
  }
  const review = () => {
    if (issue) return
    if (manifest !== null && manifestForm !== null && manifest !== generatedManifest) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      setReplace(true)
      return
    }
    replaceManifest()
  }
  const matches = (doc: { kind?: string; name?: string; namespace?: string; apiVersion?: string }) =>
    doc.kind === kind && doc.name === name && (!doc.namespace || doc.namespace === namespace)
    && (!doc.apiVersion || doc.apiVersion.split('/')[0] === base.apiVersion.split('/')[0])
  const targetReplicasIn = (draft: string) => yaml.parseAllDocuments(draft).flatMap((document) => {
    if (document.errors.length) return [] // 语法错误由原 YAML 编辑器呈现。
    const obj = document.toJS()
    if (!matches({ kind: obj?.kind, name: obj?.metadata?.name, namespace: obj?.metadata?.namespace, apiVersion: obj?.apiVersion })) return []
    return [{ document, hasReplicas: Boolean(obj.spec && Object.hasOwn(obj.spec, 'replicas')) }]
  })
  const validateManifest = (draft: string) => {
    if (replicaScaling.checking) throw new Error(CHECKING_REPLICA_SCALERS)
    if (replicasManaged && targetReplicasIn(draft).some(({ hasReplicas }) => hasReplicas)) {
      throw new Error('Remove spec.replicas from the manifest. Manage replicas on the autoscaling resource instead.')
    }
  }
  const validatePreview = ({ documents }: Pick<YamlPreviewResponse, 'documents'>, draft: string, preserveReplicas = false): string | undefined => {
    const targets = targetReplicasIn(draft)
    const previews = documents.filter(matches)
    const mustPreserve = preserveReplicas || targets.some(({ hasReplicas }) => !hasReplicas)
    const unverifiable = replicasManaged
      ? 'Cannot verify that this edit leaves autoscaled replicas unchanged.'
      : 'Cannot verify that this edit leaves replicas unchanged.'
    if (mustPreserve && previews.length !== targets.length) throw new Error(unverifiable)
    for (const doc of previews) {
      if (doc.status === 'rejected') {
        // 只转换单独的 /scale 副本归属冲突，其它错误仍由原审查界面呈现。
        if (!mustPreserve && !replicasManaged && /Apply failed with 1 conflict: conflict with "[^"\r\n]+" with subresource "scale"[^\r\n]*: \.spec\.replicas\s*$/.test(doc.error ?? '')) {
          throw new Error('Kubernetes rejected the replica change because another field manager owns spec.replicas. Use the workload’s Scale action to change replicas.')
        }
        continue
      }
      if (!mustPreserve) continue
      if (doc.status !== 'accepted' || doc.action !== 'update' || !doc.baselineYaml || !doc.predictedYaml || !doc.reviewedResourceVersion) {
        throw new Error(unverifiable)
      }
      const baseline = yaml.parse(doc.baselineYaml)?.spec?.replicas
      const predicted = yaml.parse(doc.predictedYaml)?.spec?.replicas
      if (baseline === predicted) continue
      if (replicasManaged) {
        throw new Error('This edit would change autoscaled replicas. Wait for the autoscaler to take over replicas, then review again.')
      }
      // Radar 独占该字段时，省略可能让 SSA 将其重置。仅对未手改的清单补回
      // dry-run 基线值，再重新预览；提交仍绑定第二次审查的资源版本。
      const target = targets[0]
      if (!preserveReplicas && draft === generatedManifest && documents.length === 1 && target && !target.hasReplicas
        && Number.isInteger(baseline) && baseline >= 0) {
        target.document.setIn(['spec', 'replicas'], baseline)
        return target.document.toString()
      }
      throw new Error('This edit would change replicas. Review again with the current replica count in the manifest.')
    }
  }
  // 校验回调由网关构建时注入的 CreateResourceDialog 适配层消费。
  const manifestGuards = hasReplicas ? { validateManifest, validatePreview } : {}
  const set = (patch: Partial<DeploymentForm>) => setForm({ ...form, ...patch })

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title={`Update ${kind}`} subject={{ kind, namespace, name }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { if (!issue) { setReplace(false); replaceManifest() } }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode="apply"
    lockMode
    {...manifestGuards}
    title={`Update ${kind}`}
    onCreated={() => onClose()}
  />

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : review}
    title={`Update ${kind}`}
    subject={{ kind, namespace, name }}
    context={context || undefined}
    effect={`Update this ${kind} with the settings below, then review the exact manifest before anything is written.`}
    confirmLabel="Review manifest"
    incompleteReason={issue}
    notes={[
      'The selector is immutable and stays unchanged.',
      'Settings the form does not cover are kept as-is; edit them in the YAML step.',
      ...(viaRollout ? ['The Rollout references this Deployment (workloadRef) — the edit applies to the Deployment, not the Rollout.'] : []),
      ...(kind === 'Rollout' ? ['Canary steps and other Rollout settings stay unchanged; this edit updates the Pod template and workload fields.'] : []),
    ]}
  >
    <DeploymentFormBody
      form={form}
      set={set}
      containerIndex={containerIndex}
      setContainerIndex={setContainerIndex}
      idPrefix="gw-edit-deployment"
      kept={kept}
      workloadKind={kind}
      replicaLock={replicaScaling.reason ? { value: currentReplicas, reason: replicaScaling.reason } : undefined}
    />
  </ActionConfirmDialog>
}