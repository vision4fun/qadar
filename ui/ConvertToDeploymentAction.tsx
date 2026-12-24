// 工作负载动作栏的 "To Deployment" 入口（Rolling Update 右侧，网关补丁注入）。
// 反向原地转换：把内联模板型 Rollout（正向转换产物）换回同名 Deployment——
// 模板/选择器原样克隆，旧 RS 补 pod-template-hash 后被 Deployment 控制器认领，
// Pod 零重启、Service/Ingress 零改动；canary steps/pause/trafficRouting 丢弃，
// strategy 换原生 RollingUpdate（25% surge / 25% unavailable）。编排见
// convertToDeployment（探针取 hash → 补标签 → orphan finalizer → 删 → 同名建）。
// workloadRef 引用型 Rollout 不显示本入口（其 Pod 属于被引用 Deployment，
// 直接删 Rollout 即可，无需转换）。审查复用基础 k8s-ui CreateResourceDialog
// （服务端 dry-run）+ 自定义 onApply 编排。radar 零修改。
import { useState } from 'react'
import { Undo2 } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, CreateResourceDialog as ReviewDialog } from '@skyhook-io/k8s-ui'
import { fetchResourceList, fetchYamlSchemas, useApplyResource, useDeleteResource, usePreviewResources, useUpdateResource } from '@radar-web/api/client'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { useCapabilitiesContext } from '@radar-web/contexts/CapabilitiesContext'
import type { SelectedResource } from '@radar-web/types'
import { Field } from './deploymentFields'
import { rolloutWorkloadRef } from './workloadTarget'
import { buildConvertedDeployment, convertToDeployment } from './convertToDeployment'

export function ConvertToDeploymentAction({ data, namespace, onOpenResource }: {
  /** The live workload object; the button renders only for inline-template Rollouts. */
  data: any
  namespace: string
  name: string
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  const inline = data?.kind === 'Rollout' && data?.apiVersion === 'argoproj.io/v1alpha1' && !rolloutWorkloadRef(data)
  const eligible = inline && !data?.metadata?.deletionTimestamp
  if (!eligible) return null
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Convert to Deployment"
      className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
    >
      <Undo2 className="w-3.5 h-3.5" />
      To Deployment
    </button>
    {open && (
      <ConvertToDeploymentDialog
        rollout={data}
        namespace={namespace}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    )}
  </>
}

function ConvertToDeploymentDialog({ rollout, namespace, onClose, onOpenResource }: {
  rollout: any
  namespace: string
  onClose: () => void
  onOpenResource: (resource: SelectedResource) => void
}) {
  const { connection } = useConnection()
  const [context] = useState(connection.context)
  const name = rollout?.metadata?.name
  const replicas = rollout?.spec?.replicas ?? 1
  const [manifest, setManifest] = useState<string>(() => yaml.stringify(buildConvertedDeployment(rollout, namespace)))
  const [reviewing, setReviewing] = useState(false)
  const [converting, setConverting] = useState(false)
  const applyResource = useApplyResource()
  const updateResource = useUpdateResource()
  const deleteResource = useDeleteResource()
  const previewResources = usePreviewResources()
  const { features } = useCapabilitiesContext()
  const contextChanged = context !== connection.context
  // 发布中途（双活跃 RS）转换会按名字前缀补标签误认领旧版本 RS，先劝退。
  const phase = rollout?.status?.phase
  const issue = phase === 'Progressing' || phase === 'Paused'
    ? 'This Rollout is mid-release; finish or abort the rollout before converting it back to a Deployment.'
    : undefined

  // 转换提交：dry-run 只预演 Deployment 清单；真实提交走幂等编排（探针→补标签→orphan 删→同名建）。
  const convertApply = async (params: { yaml: string; mode: 'apply' | 'create'; dryRun: boolean; force: boolean; reviewedResourceVersions?: Record<number, string>; reviewedContext?: string }) => {
    if (params.dryRun) return applyResource.mutateAsync(params)
    setConverting(true)
    try {
      return await convertToDeployment(
        { rollout, manifest: params.yaml, reviewedResourceVersions: params.reviewedResourceVersions, reviewedContext: params.reviewedContext },
        {
          update: (args) => updateResource.mutateAsync(args),
          remove: (args) => deleteResource.mutateAsync(args),
          apply: (args) => applyResource.mutateAsync(args),
          listRollouts: async (ns) => (await fetchResourceList<any>('rollouts', { namespaces: [ns], group: 'argoproj.io' })).items,
          listReplicaSets: async (ns) => (await fetchResourceList<any>('replicasets', { namespaces: [ns], group: 'apps' })).items,
        },
      )
    } finally {
      setConverting(false)
    }
  }

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Convert to Deployment" subject={{ kind: 'Deployment', namespace, name }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (reviewing) return <ReviewDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setReviewing(false) }}
    backLabel="Back"
    initialYaml={manifest}
    initialMode="create"
    lockMode
    title="Convert to Deployment"
    onApply={convertApply}
    isApplying={converting || applyResource.isPending}
    onPreview={features?.yamlReview ? (params) => previewResources.mutateAsync(params) : undefined}
    isPreviewing={previewResources.isPending}
    previewError={previewResources.error?.message ?? null}
    schemaLoader={features?.yamlSchemas ? fetchYamlSchemas : undefined}
    onCreated={(created) => onOpenResource({ kind: 'deployments', namespace: created.namespace, name: created.name, group: 'apps' })}
  />

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : () => setReviewing(true)}
    title="Convert to Deployment"
    subject={{ kind: 'Deployment', namespace, name }}
    context={context || undefined}
    effect="Convert this Rollout back to a Deployment with the same name, then review the exact manifest before anything is written."
    confirmLabel="Review manifest"
    incompleteReason={issue}
    notes={[
      'The Rollout becomes a Deployment with the same name, selector and Pod template; running Pods are adopted, not restarted.',
      'Services and Ingresses keep working: they select Pods by label, and the labels do not change.',
      'Canary batches, pauses and traffic routing are dropped; the Deployment uses native rolling updates.',
      'The conversion itself does not roll the Pods; the new strategy applies to your next change.',
    ]}
  >
    <div className="space-y-3">
      <Field label="Namespace"><p className="mt-1 text-xs text-theme-text-primary">{namespace}</p></Field>
      <Field label="Workload" hint="The Pod template is copied as-is so running Pods are adopted without restart.">
        <p className="mt-1 text-xs text-theme-text-primary">{`${name} · ${replicas} replicas`}</p>
      </Field>
    </div>
  </ActionConfirmDialog>
}