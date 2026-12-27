// 全屏工作负载概览（RuntimeCard 头部）的快速扩缩容入口，网关补丁注入。
// 上游全屏 Overview 走 WorkloadOverviewTab/RuntimeCard，副本数只读；侧边栏
// drawer 的 WorkloadRenderer 才有 Scale 按钮。本组件复用同一套 k8s-ui 原语
// （ReplicaStepper / ReviewedActionDialog / useReviewedActionSession）与同一套
// 权限门控（命名空间 workloadWrites + canPatchWorkloadKind + HPA/KEDA 托管
// 阻断 + reviewed 审批模式），行为与 drawer 的 Scale 完全对齐；仅对 apps/v1
// Deployment/StatefulSet 渲染，其余 kind 返回 null。radar 零修改。
import { useEffect, useId, useRef, useState } from 'react'
import { Scale } from 'lucide-react'
import {
  DialogPortal, Tooltip,
  ReplicaStepper, ReviewedActionDialog, useReviewedActionSession,
  apiVersionToGroup,
  offeredWorkloadWrites, radarCapabilityCopy,
  type Relationships,
} from '@skyhook-io/k8s-ui'
import { canPatchWorkloadKind } from '@skyhook-io/k8s-ui/utils/bulk-workload-actions'
import { deriveResourceActionId, resolveReviewedActionMode } from '@skyhook-io/k8s-ui/utils/resource-actions'
import { resourceKey } from '@skyhook-io/k8s-ui/utils/resource-refs'
import { useProgressiveRefresh } from '@skyhook-io/k8s-ui/hooks/useProgressiveRefresh'
import { useQueryClient } from '@tanstack/react-query'
import { useReplicaScaling } from './workloadTarget'
import { useScaleWorkload } from '@radar-web/api/client'
import { useResourceActionAdapter } from '@radar-web/api/resourceActions'
import { useNamespacedCapabilities } from '@radar-web/contexts/CapabilitiesContext'

// 与 web 侧 WorkloadRenderer 包装层一致：scale 走 workload patch 权限。
const SCALE_WRITE_KEYS: Record<string, string> = {
  deployments: 'workloadWrites.deployments',
  statefulsets: 'workloadWrites.statefulSets',
}

export function ScaleWorkloadAction({ data, apiKind, namespace, relationships }: {
  /** The live workload object; the button renders for apps/v1 Deployments and StatefulSets. */
  data: any
  /** Plural lowercase kind, as RuntimeCard receives it (deployments/statefulsets). */
  apiKind: string
  namespace: string
  relationships?: Relationships
}) {
  const queryClient = useQueryClient()
  const scaleMutation = useScaleWorkload()
  const resourceActionAdapter = useResourceActionAdapter()
  const nsCaps = useNamespacedCapabilities(namespace)

  const metadata = data?.metadata || {}
  const spec = data?.spec || {}
  const group = apiVersionToGroup(data?.apiVersion)
  const isScalableKind = apiKind === 'deployments' || apiKind === 'statefulsets'
  const eligible = isScalableKind && group === 'apps' && !metadata.deletionTimestamp

  // Scale patches the workload, the verb workloadWrites checks. A write the
  // Radar ceiling refuses stays offered, so Scale shows disabled with the
  // reason instead of hiding like the user's own denial.
  const canScale = !nsCaps.workloadWritesPending &&
    canPatchWorkloadKind({ name: apiKind, group }, offeredWorkloadWrites(nsCaps.workloadWrites, nsCaps))
  // Until the namespace answer arrives, the cluster-wide reasons would wrongly
  // disable a Scale the namespace allows.
  const scaleDeniedReason = nsCaps.workloadWritesPending || !SCALE_WRITE_KEYS[apiKind]
    ? undefined
    : radarCapabilityCopy(nsCaps, SCALE_WRITE_KEYS[apiKind])

  const replicaScaling = useReplicaScaling(data, namespace, relationships?.scalers, eligible && canScale)
  const isScaleBlocked = Boolean(replicaScaling.reason)
  const scaleActionId = deriveResourceActionId({ kind: apiKind, apiVersion: data?.apiVersion, verb: 'scale' })
  const scaleMode = resolveReviewedActionMode(resourceActionAdapter, scaleActionId)
  const scaleUnknown = scaleMode === 'unknown'
  // canScale's presence is the permission signal, as for the drawer's onScale.
  const hasScaleAction = eligible && canScale
  const scaleDisabledReason = replicaScaling.reason ?? scaleDeniedReason ?? (scaleUnknown
    ? (resourceActionAdapter?.blockedReason ?? "Checking this cluster's Radar…")
    : undefined)
  const isScalable = hasScaleAction && !scaleDisabledReason

  // Scale dialog state — mirrors the drawer WorkloadRenderer's session wiring.
  const currentReplicas: number = spec.replicas ?? 1
  const targetLocator = resourceKey(group, apiKind, metadata.namespace ?? '', metadata.name ?? '')
  const targetIdentity = `${targetLocator}/${metadata.uid ?? ''}`
  const scaleSession = useReviewedActionSession(
    resourceActionAdapter,
    !eligible || isScaleBlocked ? null : targetIdentity,
    !eligible || isScaleBlocked ? null : targetLocator,
  )
  const [legacyScaleTarget, setLegacyScaleTarget] = useState<string | null>(null)
  const [targetReplicas, setTargetReplicas] = useState(currentReplicas)
  const [scaleBaseline, setScaleBaseline] = useState(currentReplicas)
  const targetReplicasRef = useRef(currentReplicas)
  const [scaledTo, setScaledTo] = useState<number | null>(null)
  const titleId = useId()

  const showLegacyScaleDialog = legacyScaleTarget === targetIdentity && !isScaleBlocked

  // Clear scaledTo once the backend data catches up
  useEffect(() => {
    if (scaledTo !== null && spec.replicas === scaledTo) {
      setScaledTo(null)
    }
  }, [spec.replicas, scaledTo])

  // The fullscreen resource query shares the drawer's ['resource', kind, ns, name]
  // key prefix; keep polling it while the controller applies the new replica count.
  useProgressiveRefresh(scaledTo !== null, () => {
    queryClient.invalidateQueries({ queryKey: ['resource', apiKind, metadata.namespace, metadata.name] })
  })

  const updateTargetReplicas = (next: number) => {
    const clamped = Math.min(10000, Math.max(0, next))
    targetReplicasRef.current = clamped
    setTargetReplicas(clamped)
    if (scaleSession.draft) {
      if (clamped === scaleBaseline) {
        scaleSession.clearPreview({ replicas: clamped })
      } else {
        scaleSession.repreview({ replicas: clamped })
      }
    }
  }

  const handleLegacyScale = async () => {
    if (isScaleBlocked || !hasScaleAction) return
    try {
      await scaleMutation.mutateAsync({
        kind: apiKind,
        namespace: metadata.namespace,
        name: metadata.name,
        replicas: targetReplicas,
      })
      setScaledTo(targetReplicas)
      setLegacyScaleTarget(null)
    } catch {
      // Stay on the dialog if scale failed
    }
  }

  const openScaleDialog = () => {
    if (scaleDisabledReason) return
    setScaleBaseline(currentReplicas)
    targetReplicasRef.current = currentReplicas
    setTargetReplicas(currentReplicas)
    if (scaleMode === 'd4' && scaleActionId) {
      scaleSession.start({
        identity: targetIdentity,
        actionId: scaleActionId,
        kind: apiKind,
        subjectKind: apiKind === 'statefulsets' ? 'StatefulSet' : 'Deployment',
        namespace: metadata.namespace ?? '',
        name: metadata.name ?? '',
        uid: metadata.uid,
        parameters: { replicas: currentReplicas },
        title: `Scale ${metadata.name ?? ''}`,
        fallbackEffect: `Set desired replicas from ${currentReplicas} to ${currentReplicas}.`,
        confirmLabel: 'Apply',
        pendingLabel: 'Scaling...',
        deferPreview: true,
        onCompleted: () => setScaledTo(targetReplicasRef.current),
      })
      return
    }
    setLegacyScaleTarget(targetIdentity)
  }

  if (!eligible) return null

  const renderReplicaStepper = (disabled: boolean) => (
    <ReplicaStepper value={targetReplicas} current={currentReplicas} disabled={disabled} onChange={updateTargetReplicas} />
  )

  return (
    <>
      {isScalable ? (
        <button
          type="button"
          onClick={openScaleDialog}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-theme-text-primary bg-theme-elevated hover:bg-theme-hover border border-theme-border rounded-md transition-colors"
        >
          <Scale className="w-3 h-3" />
          Scale
        </button>
      ) : hasScaleAction && scaleDisabledReason ? (
        <Tooltip content={scaleDisabledReason}>
          <button
            type="button"
            disabled
            aria-label={!isScaleBlocked && scaleDeniedReason ? `Can't scale: ${scaleDeniedReason}` : scaleDisabledReason}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-theme-text-tertiary bg-theme-elevated border border-theme-border rounded-md cursor-not-allowed"
          >
            <Scale className="w-3 h-3" />
            Scale
          </button>
        </Tooltip>
      ) : null}

      {/* Scale Dialog */}
      <ReviewedActionDialog
        session={scaleSession}
        adapter={resourceActionAdapter}
        fallbackEffect={`Set desired replicas from ${currentReplicas} to ${targetReplicas}.`}
        disruptive={targetReplicas === 0}
        incompleteReason={targetReplicas === scaleBaseline ? 'Choose a different replica count' : undefined}
      >
        <div className="space-y-2">{renderReplicaStepper(scaleSession.isExecuting)}</div>
      </ReviewedActionDialog>

      <DialogPortal ariaLabelledBy={titleId} open={showLegacyScaleDialog} onClose={() => setLegacyScaleTarget(null)} className="w-80 p-4">
        <h3 id={titleId} className="text-sm font-medium text-theme-text-primary mb-4">
          Scale {metadata.name}
        </h3>
        <div className="space-y-4 mb-4">{renderReplicaStepper(false)}</div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setLegacyScaleTarget(null)}
            className="flex-1 px-3 py-2 text-sm text-theme-text-secondary hover:text-theme-text-primary bg-theme-elevated hover:bg-theme-hover border border-theme-border rounded-lg transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleLegacyScale}
            disabled={scaleMutation.isPending || targetReplicas === currentReplicas}
            className="flex-1 px-3 py-2 text-sm btn-brand disabled:cursor-not-allowed rounded-lg"
          >
            {scaleMutation.isPending ? 'Scaling...' : 'Apply'}
          </button>
        </div>
      </DialogPortal>
    </>
  )
}