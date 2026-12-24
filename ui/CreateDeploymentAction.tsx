// Applications 页的"新建"入口：引导式创建 Deployment（ACK 控制台配置项同款，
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
import { buildManifests, defaultForm, formIssue, type DeploymentForm } from './deploymentForm'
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
      aria-label="Create Deployment"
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
  const [form, setForm] = useState<DeploymentForm>(() => defaultForm(namespaces.length === 1 ? namespaces[0] : ''))
  const [containerIndex, setContainerIndex] = useState(0)
  // manifest + the form snapshot that produced it. The YAML step may edit the
  // draft freely; regenerating from changed fields asks before discarding it.
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestForm, setManifestForm] = useState<DeploymentForm | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context

  const issue = formIssue(form)
  const review = () => {
    if (manifest !== null && manifestForm !== null) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      if (manifest !== buildManifests(manifestForm)) { setReplace(true); return }
    }
    setManifest(buildManifests(form))
    setManifestForm(form)
    setEditing(true)
  }

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Create Deployment" subject={{ kind: 'Deployment', namespace: form.namespace, name: form.name || 'new deployment' }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { setManifest(buildManifests(form)); setManifestForm(form); setReplace(false); setEditing(true) }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode="create"
    lockMode
    title="Create Deployment"
    onCreated={(created) => {
      if (created.kind === 'Deployment') onCreated({ kind: 'deployments', namespace: created.namespace, name: created.name, group: 'apps' })
    }}
  />

  const set = (patch: Partial<DeploymentForm>) => setForm({ ...form, ...patch })

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : review}
    title="Create Deployment"
    subject={{ kind: 'Deployment', namespace: form.namespace.trim(), name: form.name.trim() || 'new deployment' }}
    context={context || undefined}
    effect="Create a Deployment with the settings below, then review the exact manifest before anything is written."
    confirmLabel="Review manifest"
    incompleteReason={issue}
    notes={[
      'An existing Deployment will not be updated.',
      'Selector labels derive from the name. Anything the form does not cover stays editable in the YAML step.',
    ]}
  >
    <DeploymentFormBody
      form={form}
      set={set}
      containerIndex={containerIndex}
      setContainerIndex={setContainerIndex}
      idPrefix="gw-create-deployment"
    />
  </ActionConfirmDialog>
}