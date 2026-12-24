// 工作负载动作栏的 "Edit" 入口（Set Ingress 左侧，网关补丁注入）。
// 目标为 apps/v1 Deployment / StatefulSet；workloadRef 形态的 Rollout 解析到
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
import { useConnection } from '@radar-web/context/ConnectionContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import {
  deploymentKept, editIssue, formFromDeployment, mergeDeployment, type DeploymentForm,
} from './deploymentForm'
import { DeploymentFormBody } from './DeploymentFormBody'
import { useWorkloadTarget } from './workloadTarget'

export function EditDeploymentAction({ data, namespace, name }: {
  /** The live workload object; the button renders for apps/v1 Deployments/StatefulSets, workloadRef Rollouts and inline Rollouts. */
  data: any
  namespace: string
  name: string
}) {
  const [open, setOpen] = useState(false)
  const { target, viaRollout } = useWorkloadTarget(data, namespace)
  const kind = target?.kind
  const eligible = (((kind === 'Deployment' || kind === 'StatefulSet') && target?.apiVersion === 'apps/v1')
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
    {open && <EditDeploymentDialog data={target} kind={kind} viaRollout={viaRollout} namespace={namespace} name={target?.metadata?.name ?? name} onClose={() => setOpen(false)} />}
  </>
}

function EditDeploymentDialog({ data, kind, viaRollout, namespace, name, onClose }: {
  data: any
  kind: 'Deployment' | 'StatefulSet' | 'Rollout'
  viaRollout: boolean
  namespace: string
  name: string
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
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context
  const kept = deploymentKept(base)
  const issue = editIssue(base, form)

  const generate = (from: DeploymentForm) => yaml.stringify(mergeDeployment(base, from))
  const review = () => {
    if (manifest !== null && manifestForm !== null) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      if (manifest !== generate(manifestForm)) { setReplace(true); return }
    }
    setManifest(generate(form))
    setManifestForm(form)
    setEditing(true)
  }
  const set = (patch: Partial<DeploymentForm>) => setForm({ ...form, ...patch })

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title={`Update ${kind}`} subject={{ kind, namespace, name }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { setManifest(generate(form)); setManifestForm(form); setReplace(false); setEditing(true) }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode="apply"
    lockMode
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
    />
  </ActionConfirmDialog>
}