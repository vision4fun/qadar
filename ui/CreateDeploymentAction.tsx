// Applications 页的「新建」入口：引导式创建 Deployment、StatefulSet 和 DaemonSet（
// 单页全配置：基本信息 / 容器配置（多容器）/ 高级配置同屏滚动）。
// 生成 manifest 后复用上游共享 CreateResourceDialog（strict create +
// 服务端 dry-run 审查），与 CNPG 创建集群同一模式；radar 仓库零修改，
// 由 ui/patches.ts 注入接线。表单模型见 deploymentForm，共享布局见
// DeploymentFormBody（编辑对话框 EditDeploymentAction 复用同一主体）。
import { useState } from 'react'
import { Plus } from 'lucide-react'
import { ActionConfirmDialog, ConfirmDialog } from '@skyhook-io/k8s-ui'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import type { SelectedResource } from '@radar-web/types'
import { APP_WORKLOADS, buildManifests, defaultForm, formIssue, type AppWorkloadKind, type DeploymentForm } from './deploymentForm'
import { DeploymentFormBody } from './DeploymentFormBody'

export function CreateDeploymentAction({ namespaces, onOpenResource }: {
  /** The view's namespace filter: a single selected namespace pre-fills the form. */
  namespaces: string[]
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Create application"
      className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-sm"
    >
      <Plus className="h-3.5 w-3.5" />
      Create
    </button>
    {open && (
      <CreateDeploymentDialog
        namespaces={namespaces}
        onClose={() => setOpen(false)}
        onCreated={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    )}
  </>
}

function CreateDeploymentDialog({ namespaces, onClose, onCreated }: {
  namespaces: string[]
  onClose: () => void
  onCreated: (resource: SelectedResource) => void
}) {
  const { connection } = useConnection()
  // Pin the context the form was opened against, like the CNPG create flow:
  // a switch mid-flow must not silently retarget the manifest.
  const [context] = useState(connection.context)
  const [kind, setKind] = useState<AppWorkloadKind>('Deployment')
  const [form, setForm] = useState<DeploymentForm>(() => defaultForm(namespaces.length === 1 ? namespaces[0] : ''))
  const [containerIndex, setContainerIndex] = useState(0)
  // manifest + the form snapshot that produced it. The YAML step may edit the
  // draft freely; regenerating from changed fields asks before discarding it.
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestSetup, setManifestSetup] = useState<{ form: DeploymentForm; kind: AppWorkloadKind } | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context

  const issue = formIssue(form, kind)
  const title = `Create ${kind}`
  const subject = { kind, namespace: form.namespace.trim(), name: form.name.trim() || 'new workload' }
  const replaceManifest = () => {
    if (issue) return
    setManifest(buildManifests(form, kind))
    setManifestSetup({ form, kind })
    setReplace(false)
    setEditing(true)
  }
  const review = () => {
    if (manifest !== null && manifestSetup !== null) {
      if (kind === manifestSetup.kind && JSON.stringify(form) === JSON.stringify(manifestSetup.form)) { setEditing(true); return }
      if (manifest !== buildManifests(manifestSetup.form, manifestSetup.kind)) { setReplace(true); return }
    }
    replaceManifest()
  }

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title={title} subject={subject} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={replaceManifest} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode="create"
    lockMode
    title={title}
    onCreated={(first, _submittedYaml: string, results: typeof first[] = [first]) => {
      const created = results.find((result) => result.kind === kind && (!result.apiVersion || result.apiVersion === 'apps/v1'))
      if (created) onCreated({ kind: APP_WORKLOADS[kind], namespace: created.namespace, name: created.name, group: 'apps' })
    }}
  />

  const set = (patch: Partial<DeploymentForm>) => setForm({ ...form, ...patch })

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : review}
    title="Create application"
    subject={subject}
    context={context || undefined}
    effect="Configure the workload, then review the exact manifest before anything is written."
    confirmLabel="Review manifest"
    incompleteReason={issue}
    notes={[
      'Existing resources will not be updated.',
      'Selector labels derive from the name. Anything the form does not cover stays editable in the YAML step.',
      ...(kind === 'StatefulSet' && form.governingServiceMode === 'create'
        ? ['The headless Service is created first. If the StatefulSet fails, the Service may already exist; reuse it on retry.'] : []),
    ]}
  >
    <DeploymentFormBody
      form={form}
      set={set}
      containerIndex={containerIndex}
      setContainerIndex={setContainerIndex}
      idPrefix="gw-create-deployment"
      workloadKind={kind}
      onWorkloadKindChange={setKind}
    />
  </ActionConfirmDialog>
}