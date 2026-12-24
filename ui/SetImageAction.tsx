// 全屏概览 RuntimeCard 头部的 Set image 入口，网关补丁注入。
// 上游 Set image 按钮 + SetImageDialog 内联写在 ResourceActionsBar 里（未导出
// 成组件）；这里复用同一个 SetImageDialog 与同一套门控——host 已算好的
// workloadActionAccess.setImage 裁决优先，回落到 workloadWrites Radar ceiling
// 原因，行为与动作栏完全对齐。镜像加载/提交回调与裁决都由 host 经
// actionsBarProps 传入（补丁在 WorkloadView 层组装），本组件只管按钮与弹窗状态。
import { useState } from 'react'
import { Box } from 'lucide-react'
import {
  SetImageDialog, Tooltip, displayKindName,
  accessReasonCopy, isRadarAccessReason, radarCapabilityCopy,
  type AccessReason, type CeilingNeed, type ImpersonationCapability,
  type SelectedResource, type SetImageOwnership,
  type WorkloadImageInventory, type WorkloadImageUpdate,
} from '@skyhook-io/k8s-ui'

// 与 ResourceActionsBar 的 WORKLOAD_WRITE_KEYS 一致（上游私有 const，未导出）。
const WORKLOAD_WRITE_KEYS: Record<string, string> = {
  deployments: 'workloadWrites.deployments',
  statefulsets: 'workloadWrites.statefulSets',
  daemonsets: 'workloadWrites.daemonSets',
  rollouts: 'workloadWrites.rollouts',
}

export function SetImageAction({
  resource,
  data,
  onLoadImages,
  onSetImages,
  isSettingImages,
  imageOwnership,
  workloadActionAccess,
  capabilityReasons,
  capabilityNeeds,
  impersonation,
}: {
  resource: SelectedResource
  /** The live workload object. */
  data: any
  onLoadImages?: (params: { kind: string; namespace: string; name: string }) => Promise<WorkloadImageInventory>
  onSetImages?: (params: { kind: string; namespace: string; name: string; updates: WorkloadImageUpdate[] }) => Promise<unknown>
  isSettingImages?: boolean
  imageOwnership?: SetImageOwnership
  /** Per-action verdicts that override capabilityReasons (a Rollout's workloadRef). */
  workloadActionAccess?: Partial<Record<'setImage' | 'restart' | 'rollback', { allowed: boolean; reason?: AccessReason }>>
  capabilityReasons?: Record<string, AccessReason>
  capabilityNeeds?: Record<string, CeilingNeed>
  impersonation?: ImpersonationCapability
}) {
  const [showSetImage, setShowSetImage] = useState(false)
  // 与动作栏一致：host 未提供镜像通道或对象正在删除时不渲染。
  if (!onLoadImages || !onSetImages || data?.metadata?.deletionTimestamp) return null

  const kind = resource.kind.toLowerCase()
  const writeKey = WORKLOAD_WRITE_KEYS[kind]
  const workloadWriteBlocked = writeKey
    ? radarCapabilityCopy({ reasons: capabilityReasons, needs: capabilityNeeds, impersonation }, writeKey)
    : undefined
  const verdict = workloadActionAccess?.setImage
  const reason = verdict?.reason
  const setImageBlocked = verdict?.allowed
    ? undefined
    : (isRadarAccessReason(reason) ? accessReasonCopy(reason, impersonation) : undefined) ?? workloadWriteBlocked

  return (
    <>
      <Tooltip content={setImageBlocked} disabled={!setImageBlocked} delay={150}>
        <button
          type="button"
          onClick={() => setShowSetImage(true)}
          disabled={!!setImageBlocked}
          aria-label={setImageBlocked ? `Can't set image: ${setImageBlocked}` : undefined}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-theme-text-primary bg-theme-elevated hover:bg-theme-hover border border-theme-border rounded-md transition-colors disabled:text-theme-text-tertiary disabled:cursor-not-allowed disabled:hover:bg-theme-elevated"
        >
          <Box className="w-3 h-3" />
          Set image
        </button>
      </Tooltip>

      <SetImageDialog
        open={showSetImage}
        workloadLabel={`${displayKindName(resource.kind, data?.kind)} ${resource.namespace}/${resource.name}`}
        workloadName={resource.name}
        workloadResource={resource.kind}
        ownership={imageOwnership}
        pending={isSettingImages}
        onClose={() => setShowSetImage(false)}
        onLoad={() => onLoadImages({ kind: resource.kind, namespace: resource.namespace, name: resource.name })}
        onConfirm={(updates) => onSetImages({ kind: resource.kind, namespace: resource.namespace, name: resource.name, updates })}
      />
    </>
  )
}