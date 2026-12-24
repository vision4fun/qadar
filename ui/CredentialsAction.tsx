// Applications 页头部「Credentials」入口：Create 按钮旁的凭据管理弹窗
// （列表 / 创建 / 编辑 / 删除 / 看值），从 Settings → Credentials 整体挪来。
// 分级可见不变：值仅超管可见；ops 可增删改但看不到值，readonly 只见键名。
// 命名空间跟随应用页当前过滤（单选时预选，弹窗内仍可切换），与创建 Deployment 一致。
// 外壳直接用 DialogPortal（管理面板无单一资源 subject，不套 ActionConfirmDialog）；
// 面板内的创建 / 编辑对话框同样 portal 到 body，DOM 序在后自然盖在上层，
// Escape 由 DialogPortal 的顶层判定只关最上面一层。
// 仅在 capabilities.multiClusterGateway 下渲染，由 ui/patches.ts 注入
// ApplicationsView 的 headerActions；radar 仓库零修改。
import { useId, useState } from 'react'
import { KeyRound, X } from 'lucide-react'
import { DialogPortal } from '@skyhook-io/k8s-ui'
import { useCapabilitiesContext } from '@radar-web/contexts/CapabilitiesContext'
import { GatewayCredentialsPanel } from './GatewayCredentials'

export function CredentialsAction({ namespaces }: {
  /** 视图的命名空间过滤：单选时预选凭据面板的命名空间，与 CreateDeploymentAction 同一契约。 */
  namespaces: string[]
}) {
  const capabilities = useCapabilitiesContext()
  if (!capabilities?.multiClusterGateway) return null
  return <CredentialsActionBody initialNamespace={namespaces.length === 1 ? namespaces[0] : ''} />
}

function CredentialsActionBody({ initialNamespace }: { initialNamespace: string }) {
  const [open, setOpen] = useState(false)
  const titleId = useId()
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Credentials"
      className="btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-sm"
    >
      <KeyRound className="h-3.5 w-3.5" />
      Credentials
    </button>
    {open && (
      <DialogPortal open onClose={() => setOpen(false)} className="w-full max-w-xl" ariaLabelledBy={titleId}>
        <div className="flex shrink-0 items-start gap-3 border-b border-theme-border p-4">
          <div className="min-w-0 flex-1">
            <h3 id={titleId} className="text-lg font-semibold text-theme-text-primary">Credentials</h3>
            <p className="mt-0.5 text-xs text-theme-text-tertiary">
              Secrets that inject environment variables into workloads. Super admins see values; everyone else sees keys only.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Close"
            className="rounded p-1 text-theme-text-secondary hover:bg-theme-elevated hover:text-theme-text-primary"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 max-h-[70vh] overflow-y-auto p-4">
          <GatewayCredentialsPanel active={open} initialNamespace={initialNamespace} />
        </div>
        <div className="flex shrink-0 items-center justify-end border-t border-theme-border p-4">
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-lg px-4 py-2 text-sm font-medium text-theme-text-secondary transition-colors hover:bg-theme-elevated hover:text-theme-text-primary"
          >
            Close
          </button>
        </div>
      </DialogPortal>
    )}
  </>
}