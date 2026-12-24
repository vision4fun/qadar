// 网关前端补丁清单：构建期由 vite transform 钩子应用到纯净上游源码，
// radar 仓库本身零修改。每条 find 必须在目标文件中恰好命中一次，
// 否则构建立即报错——上游演进改了锚点时第一时间暴露，而不是静默丢功能。
//
// 组件 import 走 '@gw' 别名（指向本目录），由 vite.config.gateway.ts 定义。
// file 路径相对 radar 仓库根目录。

export interface SourcePatch {
  file: string
  find: string
  replace: string
}

export const gatewayPatches: SourcePatch[] = [
  // ── web/src/App.tsx：顶栏 ScopePill 内按 capability 替换集群切换器 ──
  {
    file: 'web/src/App.tsx',
    find: `import { ContextSwitcher } from './components/ContextSwitcher'
`,
    replace: `import { ContextSwitcher } from './components/ContextSwitcher'
import { GatewayClusterSwitcher } from '@gw/GatewayClusterSwitcher'
`,
  },
  {
    file: 'web/src/App.tsx',
    find: `              <ContextSwitcher ref={contextSwitcherRef} variant="segment" />`,
    replace: `              {/* Behind the multicluster gateway, cluster scope is a navigation
                  between sibling instances — the in-process context switch is
                  operator-locked there, so the gateway's list replaces it. */}
              {capabilities?.multiClusterGateway
                ? <GatewayClusterSwitcher variant="segment" />
                : <ContextSwitcher ref={contextSwitcherRef} variant="segment" />}`,
  },

  // ── web/src/components/nav/PrimaryNavRail.tsx：Applications 提升到第二位 ──
  // 网关形态下应用视图是日常主入口，排在 Home 之后、Resources 之前。
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `  { view: "home", icon: Home, label: "Home" },
  { view: "resources", icon: List, label: "Resources" },
  { view: "issues", icon: AlertTriangle, label: "Issues" },
  { view: "topology", icon: Network, label: "Topology" },
  { view: "applications", icon: Boxes, label: "Applications" },`,
    replace: `  { view: "home", icon: Home, label: "Home" },
  { view: "applications", icon: Boxes, label: "Applications" },
  { view: "resources", icon: List, label: "Resources" },
  { view: "issues", icon: AlertTriangle, label: "Issues" },
  { view: "topology", icon: Network, label: "Topology" },`,
  },

  // ── web/src/components/settings/SettingsDialog.tsx：Multi-Cluster 设置页接线 ──
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot,`,
    replace: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server,`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `import { MyPermissionsContent } from './MyPermissionsDialog'
`,
    replace: `import { MyPermissionsContent } from './MyPermissionsDialog'
import { GatewayClustersSettings, useGatewayAdminMe } from '@gw/GatewayClustersSettings'
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  const capabilities = useCapabilitiesContext()
  const { data: settingsCluster } = useClusterInfo()
`,
    replace: `  const capabilities = useCapabilitiesContext()
  // Multi-Cluster is super-admin-only: the gateway's /api/admins/me decides
  // membership (radar_mc_admins), not the child's capabilities.
  const gatewayAdminMe = useGatewayAdminMe(Boolean(capabilities?.multiClusterGateway))
  const { data: settingsCluster } = useClusterInfo()
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `    { id: 'advanced', label: 'Advanced', icon: SlidersHorizontal, ownerOnly: true, dirty: advancedDirty },
`,
    replace: `    { id: 'advanced', label: 'Advanced', icon: SlidersHorizontal, ownerOnly: true, dirty: advancedDirty },
    // Gateway-injected sections sit at the bottom of the nav, separated from
    // the upstream ones by a divider (see the sidebar map patch below).
    { id: 'clusters', label: 'Multi-Cluster', icon: Server, ownerOnly: false, dirty: false },
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled))`,
    replace: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {!configData && !['overview', 'perms', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
    replace: `            {!configData && !['overview', 'perms', 'clusters', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {operatorManaged && section !== 'perms' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
    replace: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {/* Connection — Cluster + Server merged */}`,
    replace: `            {/* Multi-Cluster — gateway-only cluster adoption, applied live (no save footer) */}
            <div className={clsx(section !== 'clusters' && 'hidden')} role="tabpanel" inert={section !== 'clusters' || undefined}>
              <div className="mb-1">
                <h3 className="text-base font-semibold text-theme-text-primary">Multi-Cluster</h3>
                <p className="mt-0.5 text-xs text-theme-text-tertiary">
                  Clusters served by the multi-cluster gateway. Changes apply immediately — no restart.
                </p>
              </div>
              <div className="mt-3">
                <GatewayClustersSettings active={section === 'clusters'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
  },

  // ── web/src/components/settings/settings-state.ts：section id 联合类型 ──
  {
    file: 'web/src/components/settings/settings-state.ts',
    find: `  | 'perms'
`,
    replace: `  | 'perms'
  | 'clusters'
`,
  },

  // ── Settings → Access：user–project–namespace 授权管理页 ──
  // 补丁按序应用，本组锚点使用上方 Multi-Cluster 补丁应用后的文本。
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server,`,
    replace: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server, Users,`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `import { GatewayClustersSettings, useGatewayAdminMe } from '@gw/GatewayClustersSettings'
`,
    replace: `import { GatewayClustersSettings, useGatewayAdminMe } from '@gw/GatewayClustersSettings'
import { GatewayAccessSettings } from '@gw/GatewayAccessSettings'
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `    { id: 'clusters', label: 'Multi-Cluster', icon: Server, ownerOnly: false, dirty: false },
`,
    replace: `    { id: 'clusters', label: 'Multi-Cluster', icon: Server, ownerOnly: false, dirty: false },
    // Gateway-only, super-admin-only: projects and namespace grants.
    { id: 'access', label: 'Access', icon: Users, ownerOnly: false, dirty: false },
`,
  },
  {
    // 侧栏导航：网关注入段（Multi-Cluster / Access）前加一条横线，
    // 与上游设置项区分；非超管时 clusters 被 filter 掉，横线随之不渲染。
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {navItems.map((i) => (
              <NavItem
                key={i.id}
                item={i}
                active={section === i.id}
                disabled={i.ownerOnly && !operatorManaged && !canAtLeast('owner')}
                onSelect={() => setSection(i.id)}
              />
            ))}`,
    replace: `            {navItems.map((i) => (
              <div key={i.id}>
                {i.id === 'clusters' && <div role="separator" className="mx-2.5 my-2 border-t border-theme-border" />}
                <NavItem
                  item={i}
                  active={section === i.id}
                  disabled={i.ownerOnly && !operatorManaged && !canAtLeast('owner')}
                  onSelect={() => setSection(i.id)}
                />
              </div>
            ))}`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
    replace: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)) && (item.id !== 'access' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {!configData && !['overview', 'perms', 'clusters', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
    replace: `            {!configData && !['overview', 'perms', 'clusters', 'access', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
    replace: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'access' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `              <div className="mt-3">
                <GatewayClustersSettings active={section === 'clusters'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
    replace: `              <div className="mt-3">
                <GatewayClustersSettings active={section === 'clusters'} />
              </div>
            </div>

            {/* Access — gateway-only authorization management, applied live (no save footer) */}
            <div className={clsx(section !== 'access' && 'hidden')} role="tabpanel" inert={section !== 'access' || undefined}>
              <div className="mb-1">
                <h3 className="text-base font-semibold text-theme-text-primary">Access</h3>
                <p className="mt-0.5 text-xs text-theme-text-tertiary">
                  Projects, namespace grants and per-user access. Changes reconcile cluster RBAC immediately — no restart.
                </p>
              </div>
              <div className="mt-3">
                <GatewayAccessSettings active={section === 'access'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
  },
  {
    file: 'web/src/components/settings/settings-state.ts',
    find: `  | 'perms'
  | 'clusters'
`,
    replace: `  | 'perms'
  | 'clusters'
  | 'access'
`,
  },

  // ── Settings → Image registry：阿里云 ACR 镜像仓库独立配置页 ──
  // 从 Multi-Cluster 页尾部拆出，仅超管可见；补丁按序应用，
  // 本组锚点使用上方 Access 补丁应用后的文本。
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server, Users,`,
    replace: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server, Users, Container,`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `import { GatewayAccessSettings } from '@gw/GatewayAccessSettings'
`,
    replace: `import { GatewayAccessSettings } from '@gw/GatewayAccessSettings'
import { GatewayAcrSettings } from '@gw/GatewayAcrSettings'
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `    { id: 'access', label: 'Access', icon: Users, ownerOnly: false, dirty: false },
`,
    replace: `    { id: 'access', label: 'Access', icon: Users, ownerOnly: false, dirty: false },
    // Gateway-only, super-admin-only: Aliyun ACR connection for image suggestions.
    { id: 'acr', label: 'Image registry', icon: Container, ownerOnly: false, dirty: false },
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)) && (item.id !== 'access' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
    replace: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)) && (item.id !== 'access' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)) && (item.id !== 'acr' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {!configData && !['overview', 'perms', 'clusters', 'access', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
    replace: `            {!configData && !['overview', 'perms', 'clusters', 'access', 'acr', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'access' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
    replace: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'access' && section !== 'acr' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `              <div className="mt-3">
                <GatewayAccessSettings active={section === 'access'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
    replace: `              <div className="mt-3">
                <GatewayAccessSettings active={section === 'access'} />
              </div>
            </div>

            {/* Image registry — gateway-only ACR connection, applied live (no save footer) */}
            <div className={clsx(section !== 'acr' && 'hidden')} role="tabpanel" inert={section !== 'acr' || undefined}>
              <div className="mb-1">
                <h3 className="text-base font-semibold text-theme-text-primary">Image registry</h3>
                <p className="mt-0.5 text-xs text-theme-text-tertiary">
                  Aliyun Container Registry (ACR) connection for image suggestions. Changes apply immediately — no restart.
                </p>
              </div>
              <div className="mt-3">
                <GatewayAcrSettings active={section === 'acr'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
  },
  {
    file: 'web/src/components/settings/settings-state.ts',
    find: `  | 'perms'
  | 'clusters'
  | 'access'
`,
    replace: `  | 'perms'
  | 'clusters'
  | 'access'
  | 'acr'
`,
  },

  // ── HomeView：生产集群双人审批队列卡片（全体网关用户可见）──
  // 审批直接上首页：组件自带 multiClusterGateway 门控与“无待办不渲染”，
  // 此处无条件插入 HomeTop 之后、Issues 双栏之前，独立 Radar 下零变化。
  {
    file: 'web/src/components/home/HomeView.tsx',
    find: `import { HomeSections } from './HomeSections'
`,
    replace: `import { HomeSections } from './HomeSections'
import { GatewayApplyRequests } from '@gw/GatewayApplyRequests'
`,
  },
  {
    file: 'web/src/components/home/HomeView.tsx',
    find: `        {/* Issues on the left, the cards beside them.`,
    replace: `        <GatewayApplyRequests active />

        {/* Issues on the left, the cards beside them.`,
  },

  // ── packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx：──
  // ── confirm 策略二次确认门：reviewed apply 落地前本人确认目标清单 ──
  // dual 策略由网关服务端拦截（403 approval_required），此处只管 confirm。
  // 策略 hook 自带独立 query key；独立 Radar 下查询不启用，行为零变化。
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `import { formatApplyError } from '../../utils/k8s-errors'
`,
    replace: `import { formatApplyError } from '../../utils/k8s-errors'
import { useProductionPolicy } from '@gw/productionPolicy'
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `  const titleId = useId()
  const [yaml, setYaml] = useState(initialYaml)
`,
    replace: `  const titleId = useId()
  const productionPolicy = useProductionPolicy()
  const [yaml, setYaml] = useState(initialYaml)
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `  const handleApplyReviewed = useCallback(async () => {
    if (!preview) return
    setError(null)
`,
    replace: `  const handleApplyReviewed = useCallback(async () => {
    if (!preview) return
    // Production "confirm" policy: the operator must acknowledge the exact
    // targets before the reviewed write leaves for the cluster.
    if (productionPolicy.policy === 'confirm') {
      const targets = preview.documents.map(d =>
        \`\${d.kind ?? 'Resource'} \${d.namespace ? \`\${d.namespace}/\` : ''}\${d.name ?? '?'}\`)
      if (!(await productionPolicy.ask(targets))) return
    }
    setError(null)
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `  }, [preview, onApply, onPreview, finishApply, recoverPartialCreate])`,
    replace: `  }, [preview, onApply, onPreview, finishApply, recoverPartialCreate, productionPolicy])`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `      <ConfirmDialog
        open={pendingImport !== null}
`,
    replace: `      <ConfirmDialog
        open={productionPolicy.pending !== null}
        onClose={() => productionPolicy.settle(false)}
        onConfirm={() => productionPolicy.settle(true)}
        variant="warning"
        title="Production cluster — confirm this write"
        message={\`Cluster "\${productionPolicy.clusterName}" is marked production. Confirm the resources below before applying.\`}
        details={(productionPolicy.pending ?? []).join('\\n')}
        confirmLabel="Confirm & apply"
      />
      <ConfirmDialog
        open={pendingImport !== null}
`,
  },

  // ── web/src/components/home/MCPSetupDialog.tsx：MCP 弹窗内置令牌管理 ──
  // 令牌管理的唯一入口（不进 Settings）：网关形态下 MCP 客户端需要 PAT，
  // 此弹窗正是配置客户端的入口，在 Endpoint 与接入指南之间插入凭据段
  // （仅 multiClusterGateway 下渲染；超管额外看到全量令牌概览）。
  {
    file: 'web/src/components/home/MCPSetupDialog.tsx',
    find: `import { copyText } from '@skyhook-io/k8s-ui/utils/clipboard'
`,
    replace: `import { copyText } from '@skyhook-io/k8s-ui/utils/clipboard'
import { GatewayMcpTokens } from '@gw/GatewayMcpTokens'
import { useCapabilitiesContext } from '../../contexts/CapabilitiesContext'
`,
  },
  {
    file: 'web/src/components/home/MCPSetupDialog.tsx',
    find: `  const dialogRef = useRef<HTMLDivElement>(null)
`,
    replace: `  const dialogRef = useRef<HTMLDivElement>(null)
  const capabilities = useCapabilitiesContext()
`,
  },
  {
    file: 'web/src/components/home/MCPSetupDialog.tsx',
    find: `          {/* Setup instructions */}
`,
    replace: `          {/* Credentials — gateway-only: MCP clients authenticate with a PAT */}
          {capabilities?.multiClusterGateway && (
            <div className="space-y-2">
              <GatewayMcpTokens open={open} mcpUrl={mcpUrl} />
            </div>
          )}

          {/* Setup instructions */}
`,
  },

  // ── web/src/components/applications/ApplicationsView.tsx：头部新建 Deployment 与凭据管理入口 ──
  {
    file: 'web/src/components/applications/ApplicationsView.tsx',
    find: `import { WorkloadRevisionsButton } from "../workload/WorkloadRevisionsButton";
`,
    replace: `import { WorkloadRevisionsButton } from "../workload/WorkloadRevisionsButton";
import { CreateDeploymentAction } from "@gw/CreateDeploymentAction";
import { CredentialsAction } from "@gw/CredentialsAction";
`,
  },
  {
    file: 'web/src/components/applications/ApplicationsView.tsx',
    find: `          onSelect={selectApp}
          headerActions={freshness}
          loading
`,
    replace: `          onSelect={selectApp}
          headerActions={<><CreateDeploymentAction namespaces={namespaces} onOpenResource={onOpenResource} /><CredentialsAction namespaces={namespaces} />{freshness}</>}
          loading
`,
  },
  {
    file: 'web/src/components/applications/ApplicationsView.tsx',
    find: `        onSelect={selectApp}
        headerActions={freshness}
      />
`,
    replace: `        onSelect={selectApp}
        headerActions={<><CreateDeploymentAction namespaces={namespaces} onOpenResource={onOpenResource} /><CredentialsAction namespaces={namespaces} />{freshness}</>}
      />
`,
  },

  // ── packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx：Set image 左侧的 Service 引导入口插槽 ──
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  // Port forward render prop (injected by platform)
  renderPortForward?: (props: { type: 'pod' | 'service'; namespace: string; name: string; className?: string }) => React.ReactNode
`,
    replace: `  // Guided Deployment editor (gateway host), rendered left of Set Ingress.
  editDeploymentAction?: React.ReactNode
  // Guided canary release (gateway host), rendered left of Set Ingress.
  setCanaryAction?: React.ReactNode
  // Guided hybrid scheduling via ACK ResourcePolicy (gateway host), rendered right of Canary.
  hybridScheduleAction?: React.ReactNode
  // Guided batched rolling update via Argo Rollouts (gateway host), rendered left of Set Ingress.
  rollingUpdateAction?: React.ReactNode
  // Revert an inline Rollout to a Deployment (gateway host), rendered right of Rolling Update.
  convertToDeploymentAction?: React.ReactNode
  // Guided autoscaling (HPA/CronHPA/AHPA, gateway host), rendered right of Convert to Deployment.
  autoscalingAction?: React.ReactNode
  // Guided Ingress editor (gateway host), rendered left of Set Service.
  setIngressAction?: React.ReactNode
  // Guided Service editor (gateway host), rendered left of Set image.
  setServiceAction?: React.ReactNode

  // Port forward render prop (injected by platform)
  renderPortForward?: (props: { type: 'pod' | 'service'; namespace: string; name: string; className?: string }) => React.ReactNode
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `onLoadImages, onSetImages, isSettingImages, imageOwnership,`,
    replace: `onLoadImages, onSetImages, isSettingImages, imageOwnership, setServiceAction, setIngressAction, setCanaryAction, hybridScheduleAction, rollingUpdateAction, convertToDeploymentAction, autoscalingAction, editDeploymentAction,`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `          {onLoadImages && onSetImages && !data?.metadata?.deletionTimestamp && (
            <Tooltip content={setImageBlocked} disabled={!setImageBlocked} delay={150}>
              <button
                onClick={() => setShowSetImage(true)}`,
    replace: `          {editDeploymentAction}
          {setCanaryAction}
          {hybridScheduleAction}
          {rollingUpdateAction}
          {convertToDeploymentAction}
          {autoscalingAction}
          {setIngressAction}
          {setServiceAction}
          {onLoadImages && onSetImages && !data?.metadata?.deletionTimestamp && (
            <Tooltip content={setImageBlocked} disabled={!setImageBlocked} delay={150}>
              <button
                onClick={() => setShowSetImage(true)}`,
  },

  // ── packages/k8s-ui/src/components/shared/SetImageDialog.tsx：ACR 镜像级联选择 ──
  // 网关形态下每容器改两行布局（第一行容器名 + Current image，第二行
  // New image 输入框独占整行），输入框替换为级联 combobox：聚焦展开
  // 命名空间→仓库→tag 三列面板（随选随取），点 tag 写入该容器草稿，
  // 也接受全自定义输入。enabled={!disabled} 保证提交中不取数。
  // 独立 Radar（无 /c/<name> 前缀）或未配置 ACR 时退化为普通输入框。
  {
    file: 'packages/k8s-ui/src/components/shared/SetImageDialog.tsx',
    find: `import { clsx } from 'clsx'
`,
    replace: `import { AcrImagePicker } from '@gw/AcrImagePicker'
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/SetImageDialog.tsx',
    find: `        <div className="hidden grid-cols-[minmax(100px,0.6fr)_minmax(0,1fr)_minmax(0,1.2fr)] gap-3 border-b border-theme-border bg-theme-base px-3 py-2 text-[11px] font-medium text-theme-text-tertiary sm:grid">
          <span>Name</span>
          <span>Current image</span>
          <span>New image</span>
        </div>
`,
    replace: '',
  },
  {
    file: 'packages/k8s-ui/src/components/shared/SetImageDialog.tsx',
    find: `              <div
                key={key}
                className="grid gap-2 px-3 py-3 sm:grid-cols-[minmax(100px,0.6fr)_minmax(0,1fr)_minmax(0,1.2fr)] sm:items-center sm:gap-3"
              >
                <div className="min-w-0 font-mono text-xs font-medium text-theme-text-primary">
                  {container.name}
                </div>
                <div className="min-w-0">
                  <div className="break-all font-mono text-[11px] text-theme-text-tertiary">
                    {container.image}
                  </div>
                  {currentChanged && (
                    <Badge severity="warning" size="sm" className="mt-1">
                      Changed in cluster
                    </Badge>
                  )}
                </div>
                <input
                  type="text"
                  value={drafts[key] ?? container.image}
                  onChange={(event) => onChange(container, event.target.value)}
                  disabled={disabled}
                  aria-label={\`New image for \${container.name}\`}
                  aria-invalid={empty || undefined}
                  spellCheck={false}
                  className={clsx(
                    'min-w-0 rounded-md border bg-theme-field px-2.5 py-2 font-mono text-xs text-theme-text-primary outline-none focus:ring-1 disabled:opacity-50',
                    empty
                      ? 'border-red-500/60 focus:border-red-500 focus:ring-red-500'
                      : 'border-theme-border focus:border-skyhook-500 focus:ring-skyhook-500',
                  )}
                />
              </div>`,
    replace: `              <div key={key} className="grid gap-2 px-3 py-3">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-mono text-xs font-medium text-theme-text-primary">
                    {container.name}
                  </span>
                  <span className="text-[11px] text-theme-text-tertiary">Current image</span>
                  <span className="min-w-0 break-all font-mono text-[11px] text-theme-text-tertiary">
                    {container.image}
                  </span>
                  {currentChanged && (
                    <Badge severity="warning" size="sm">
                      Changed in cluster
                    </Badge>
                  )}
                </div>
                <div className="min-w-0">
                  <span className="text-[11px] font-medium text-theme-text-tertiary">New image</span>
                  <AcrImagePicker
                    className="mt-1"
                    value={drafts[key] ?? container.image}
                    onChange={(image) => onChange(container, image)}
                    enabled={!disabled}
                    disabled={disabled}
                    invalid={empty}
                    ariaLabel={\`New image for \${container.name}\`}
                  />
                </div>
              </div>`,
  },

  // ── web/src/components/workload/WorkloadView.tsx：应用内视图接线 Set Service ──
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `import { supportsWorkloadRevisions, WorkloadRevisionsButton } from './WorkloadRevisionsButton'
`,
    replace: `import { supportsWorkloadRevisions, WorkloadRevisionsButton } from './WorkloadRevisionsButton'
import { SetServiceAction } from '@gw/SetServiceAction'
import { SetIngressAction } from '@gw/SetIngressAction'
import { SetCanaryAction } from '@gw/SetCanaryAction'
import { HybridScheduleAction } from '@gw/HybridScheduleAction'
import { RollingUpdateAction } from '@gw/RollingUpdateAction'
import { ConvertToDeploymentAction } from '@gw/ConvertToDeploymentAction'
import { AutoscalingAction } from '@gw/AutoscalingAction'
import { EditDeploymentAction } from '@gw/EditDeploymentAction'
import { GatewayNodeLabelsAction } from '@gw/GatewayNodeLabelsAction'
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `  const actionsBarProps = useMemo(
    () => ({
      ...baseActionsBarProps,
`,
    replace: `  const actionsBarProps = useMemo(
    () => ({
      ...baseActionsBarProps,
      editDeploymentAction: <EditDeploymentAction data={resource} namespace={namespace} name={name} />,
      setCanaryAction: <SetCanaryAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
      hybridScheduleAction: <HybridScheduleAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
      rollingUpdateAction: <RollingUpdateAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
      convertToDeploymentAction: <ConvertToDeploymentAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
      autoscalingAction: <AutoscalingAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
      setIngressAction: <SetIngressAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
      setServiceAction: <SetServiceAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
      nodeLabelsAction: <GatewayNodeLabelsAction node={name} />,
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `    [
      baseActionsBarProps,
      loadImagesWithTargetOwnership,
      submitAndOpenRun,
      imageOwnership,
      onCompareTo,
      onCompareAcrossClusters,
    ],
  )`,
    replace: `    [
      baseActionsBarProps,
      loadImagesWithTargetOwnership,
      submitAndOpenRun,
      imageOwnership,
      onCompareTo,
      onCompareAcrossClusters,
      resource,
      namespace,
      name,
      navigateToResource,
    ],
  )`,
  },

  // ── packages/k8s-ui/src/components/workload/WorkloadView.tsx：──
  // ── 全屏概览卡片式动作布局 ──
  // 上游全屏 Overview（WorkloadOverviewTab/RuntimeCard）副本数只读，Scale 只做在
  // drawer 的 WorkloadRenderer 里。网关把 Scale + Set image 收进 Runtime 卡片头部，
  // Canary/Ingress/Service 收进 Serving configuration 卡片头部；顶部 tab strip
  // 动作栏仅对 replicated 概览（deployments/statefulsets/daemonsets）让出这些
  // 入口，其余 kind（rollouts/jobs 等）与 drawer 动作栏保持上游原样。
  // 懒加载：k8s-ui 根 barrel 会静态带上 WorkloadView，eager import 会把网关
  // 取数模块拉进所有引用 barrel 的测试的模块图（其 client mock 只有部分导出），
  // 故用 lazy+Suspense。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `import type { ScalerDiagnosis } from '../resources/renderers/WorkloadRenderer'
`,
    replace: `import type { ScalerDiagnosis } from '../resources/renderers/WorkloadRenderer'
import { lazy, Suspense, createContext, useContext } from 'react'
const ScaleWorkloadAction = lazy(() => import('@gw/ScaleWorkloadAction').then((m) => ({ default: m.ScaleWorkloadAction })))
const SetImageAction = lazy(() => import('@gw/SetImageAction').then((m) => ({ default: m.SetImageAction })))
// 全屏概览卡片动作插槽：WorkloadView 层组装，WorkloadOverviewTab 经 context
// 消费，避免穿透 InfoTab 逐层加 props。
const GatewayOverviewCardActionsContext = createContext<{ runtime?: ReactNode; serving?: ReactNode } | null>(null)
`,
  },
  // RuntimeCard 签名：extraAction 插槽（Set image 入口）。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  relationships,
  onNavigate,
  onSwitchToLogs,
}: {
`,
    replace: `  relationships,
  onNavigate,
  onSwitchToLogs,
  extraAction,
}: {
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  relationships?: Relationships
  onNavigate?: NavigateToResource
  onSwitchToLogs?: () => void
}) {
`,
    replace: `  relationships?: Relationships
  onNavigate?: NavigateToResource
  onSwitchToLogs?: () => void
  /** Gateway slot: Set image entry rendered beside Scale (host-built, lazy). */
  extraAction?: ReactNode
}) {
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `    <OverviewCard
      title="Runtime"
      icon={Boxes}
      action={onSwitchToLogs && (
        <button type="button" onClick={onSwitchToLogs} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
          <Terminal className="h-3.5 w-3.5" />
          Logs
        </button>
      )}
    >`,
    replace: `    <OverviewCard
      title="Runtime"
      icon={Boxes}
      action={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {/* Gateway-only: quick Scale + Set image beside Logs, mirroring the drawer's
              WorkloadRenderer / ResourceActionsBar controls (same capability gating). */}
          <Suspense fallback={null}>
            <ScaleWorkloadAction data={resource} apiKind={apiKind} namespace={namespace} relationships={relationships} />
          </Suspense>
          {extraAction}
          {onSwitchToLogs && (
            <button type="button" onClick={onSwitchToLogs} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
              <Terminal className="h-3.5 w-3.5" />
              Logs
            </button>
          )}
        </div>
      }
    >`,
  },
  // WorkloadView 层组装卡片动作 + 顶部动作栏让出入口（仅 replicated 概览）。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  const actionsBarPropsForState = resourceGone ? undefined : effectiveActionsBarProps
`,
    replace: `  const actionsBarPropsForState = resourceGone ? undefined : effectiveActionsBarProps
  // Gateway: the fullscreen replicated overview moves Set image into the Runtime card
  // and Canary/Ingress/Service into the Serving configuration card; the tab strip bar
  // keeps them for every other kind, and the drawer bar is untouched.
  const gatewayOverviewCardsActive = !resourceGone &&
    isRuntimeWorkloadOverviewKind(selectedResource.kind, selectedResource.group) &&
    runtimeOverviewShape(selectedResource.kind) === 'replicated'
  const gatewayBarProps = gatewayOverviewCardsActive && actionsBarPropsForState
    ? { ...actionsBarPropsForState, setCanaryAction: undefined, setIngressAction: undefined, setServiceAction: undefined, onLoadImages: undefined, onSetImages: undefined }
    : actionsBarPropsForState
  const gatewayCardActions = gatewayOverviewCardsActive && actionsBarPropsForState
    ? {
        runtime: actionsBarPropsForState.onLoadImages && actionsBarPropsForState.onSetImages && !resource?.metadata?.deletionTimestamp
          ? (
              <Suspense fallback={null}>
                <SetImageAction
                  resource={selectedResource}
                  data={resource}
                  onLoadImages={actionsBarPropsForState.onLoadImages}
                  onSetImages={actionsBarPropsForState.onSetImages}
                  isSettingImages={actionsBarPropsForState.isSettingImages}
                  imageOwnership={actionsBarPropsForState.imageOwnership}
                  workloadActionAccess={actionsBarPropsForState.workloadActionAccess}
                  capabilityReasons={actionsBarPropsForState.capabilityReasons}
                  capabilityNeeds={actionsBarPropsForState.capabilityNeeds}
                  impersonation={actionsBarPropsForState.impersonation}
                />
              </Suspense>
            )
          : undefined,
        serving: (
          <>
            {actionsBarPropsForState.setCanaryAction}
            {actionsBarPropsForState.setIngressAction}
            {actionsBarPropsForState.setServiceAction}
          </>
        ),
      }
    : null
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `      tabStripEnd={<ResourceActionsBar key={actionsBarKey} resource={selectedResource} data={resource} hideLogs {...actionsBarPropsForState} leadingActions={workspaceHeader ? headerActions : undefined} />}
`,
    replace: `      tabStripEnd={<ResourceActionsBar key={actionsBarKey} resource={selectedResource} data={resource} hideLogs {...gatewayBarProps} leadingActions={workspaceHeader ? headerActions : undefined} />}
`,
  },
  // context 传递卡片动作给 WorkloadOverviewTab（跳过 InfoTab 的 props 层）。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `            <SummaryOwnsDiagnosisContext.Provider value={effectiveTab === 'spec' && Boolean(expandedSummary)}>
            <InfoTab
`,
    replace: `            <SummaryOwnsDiagnosisContext.Provider value={effectiveTab === 'spec' && Boolean(expandedSummary)}>
            <GatewayOverviewCardActionsContext.Provider value={gatewayCardActions}>
            <InfoTab
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `            />
            </SummaryOwnsDiagnosisContext.Provider>
`,
    replace: `            />
            </GatewayOverviewCardActionsContext.Provider>
            </SummaryOwnsDiagnosisContext.Provider>
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  const apiKind = kindToPluralWithGroup(selectedResource.kind, selectedResource.group ?? '')
`,
    replace: `  const apiKind = kindToPluralWithGroup(selectedResource.kind, selectedResource.group ?? '')
  const gatewayCardActions = useContext(GatewayOverviewCardActionsContext)
`,
  },
  // Serving configuration 卡片：replicated 概览常驻（尚无 Service/Ingress 时
  // 创建入口也在这里），action 区承载 Canary/Ingress/Service。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `    const servingCard = showServingPath ? (
      <ServingConfigurationCard
        groups={servingRelationshipGroups}
        details={servingResources}
        renderPortAction={renderServicePortAction}
        renderPortPanel={renderServicePortPanel}
        onNavigate={onNavigate}
        onSwitchToTopology={onSwitchToTopology}
      />
    ) : null
`,
    replace: `    const servingCard = showServingPath || gatewayCardActions?.serving ? (
      <ServingConfigurationCard
        groups={servingRelationshipGroups}
        details={servingResources}
        renderPortAction={renderServicePortAction}
        renderPortPanel={renderServicePortPanel}
        onNavigate={onNavigate}
        onSwitchToTopology={onSwitchToTopology}
        extraAction={gatewayCardActions?.serving}
      />
    ) : null
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `        relationships={relationships}
        onNavigate={onNavigate}
        onSwitchToLogs={onSwitchToLogs}
      />
    )
`,
    replace: `        relationships={relationships}
        onNavigate={onNavigate}
        onSwitchToLogs={onSwitchToLogs}
        extraAction={gatewayCardActions?.runtime}
      />
    )
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `function ServingConfigurationCard({
  groups,
  details = [],
  renderPortAction,
  renderPortPanel,
  onNavigate,
  onSwitchToTopology,
}: {
  groups: RelationshipGroup[]
  details?: ServingResourceDetail[]
  renderPortAction?: (props: ServicePortRenderProps) => ReactNode
  renderPortPanel?: (props: ServicePortRenderProps) => ReactNode
  onNavigate?: NavigateToResource
  onSwitchToTopology?: () => void
}) {
`,
    replace: `function ServingConfigurationCard({
  groups,
  details = [],
  renderPortAction,
  renderPortPanel,
  onNavigate,
  onSwitchToTopology,
  extraAction,
}: {
  groups: RelationshipGroup[]
  details?: ServingResourceDetail[]
  renderPortAction?: (props: ServicePortRenderProps) => ReactNode
  renderPortPanel?: (props: ServicePortRenderProps) => ReactNode
  onNavigate?: NavigateToResource
  onSwitchToTopology?: () => void
  /** Gateway slot: Canary/Ingress/Service entries (host-built). */
  extraAction?: ReactNode
}) {
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `      title="Serving configuration"
      icon={Network}
      action={onSwitchToTopology && (
        <button type="button" onClick={onSwitchToTopology} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
          <GitBranch className="h-3.5 w-3.5" />
          Topology
        </button>
      )}
`,
    replace: `      title="Serving configuration"
      icon={Network}
      action={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {extraAction}
          {onSwitchToTopology && (
            <button type="button" onClick={onSwitchToTopology} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
              <GitBranch className="h-3.5 w-3.5" />
              Topology
            </button>
          )}
        </div>
      }
`,
  },
  // Serving 卡片常驻后的空态文案（上游仅有 serving 关系时才渲染该卡片）。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  const pathDetail =
    entrypointCount > 0 && serviceCount > 0
`,
    replace: `  const pathDetail =
    serviceCount === 0 && entrypointCount === 0
      ? 'No Service or entry point targets this workload yet.'
      : entrypointCount > 0 && serviceCount > 0
`,
  },
  // 空态徽标改 'Not exposed'：词典里 'None' 已译作分组语义的“不分组”，撞义。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  return { label: 'No serving path detected', badge: 'None', severity: 'neutral' }
`,
    replace: `  return { label: 'No serving path detected', badge: 'Not exposed', severity: 'neutral' }
`,
  },

  // ── web/src/components/capacity/CapacityOverview.tsx：命名空间配额面板 ──
  // 网关限定：用户可见命名空间的 ResourceQuota 用量 + 扩容申请/超管审批。
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `import { ClusterSchedulingCard } from "./ClusterSchedulingCard";
`,
    replace: `import { ClusterSchedulingCard } from "./ClusterSchedulingCard";
import { GatewayCapacityGate, GatewayNamespaceQuotas } from "@gw/GatewayNamespaceQuotas";
`,
  },
  {
    // 命名空间级用户过不了服务端 list-nodes 门禁，overview 主体不渲染；
    // 早退块（loading/403）外套网关 wrapper，让配额面板对这类用户仍可见。
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `    if (blocked) return blocked;`,
    replace: `    if (blocked) return <GatewayCapacityGate>{blocked}</GatewayCapacityGate>;`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `      <NodeGroupsSection
        showScaleDown={showScaleDown}`,
    replace: `      {/* Gateway-only: the caller's namespaces, their ResourceQuota usage and
          the expansion ask/review workflow (standalone Radar renders nothing). */}
      <GatewayNamespaceQuotas />

      <NodeGroupsSection
        showScaleDown={showScaleDown}`,
  },

  // ── packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx：──
  // ── Node 动作条 Cordon 旁的标签管理插槽 ──
  // nodeLabelsAction 由 WorkloadView 传入（GatewayNodeLabelsAction，组件自带
  // 网关+超管门控），仅在核心 Node 的动作区、Cordon/Drain 之间渲染；
  // 独立 Radar 不传该插槽，零变化。
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  // Node operations (cordon/uncordon/drain)
  canNodeWrite?: boolean
`,
    replace: `  // Node operations (cordon/uncordon/drain)
  canNodeWrite?: boolean
  /** Gateway-only slot: the super admin's node label editor, rendered beside Cordon. */
  nodeLabelsAction?: React.ReactNode
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  onCordonNode, isCordoningNode,
  onUncordonNode, isUncordoningNode,
`,
    replace: `  onCordonNode, isCordoningNode,
  onUncordonNode, isUncordoningNode,
  nodeLabelsAction,
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `              {onDrainNode && (
`,
    replace: `              {nodeLabelsAction}

              {onDrainNode && (
`,
  },

  // ── packages/k8s-ui/src/components/resources/ResourcesView.tsx：──
  // ── Nodes 页批量打标 + 默认 namespace 归属列 ──
  // 超管在批量操作条 Delete 旁对选中节点批量设置/移除标签（组件自带
  // capability+超管门控，独立 Radar 渲染为空）；单节点编辑在详情页动作条
  // Cordon 旁（ResourceActionsBar 插槽）。同时把 namespace 归属 label 的值
  // 种子为默认自定义列（列头 namespace 保留英文不译，可排序/筛选，
  // 用户移除后不再种子），复用上游自定义 label 列的渲染/排序/筛选轨道。
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `import { ColumnPickerList } from './ColumnPickerList'
`,
    replace: `import { ColumnPickerList } from './ColumnPickerList'
import { GatewayBulkNodeLabels } from '@gw/GatewayBulkNodeLabels'
import { seedNodeNamespaceColumn } from '@gw/nodeLabelColumn'
`,
  },
  {
    // 种子列的列头直接用键名 namespace（产品约定：此列不翻译）。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `    key: customColumnKey(d),
    label: d.path,
`,
    replace: `    key: customColumnKey(d),
    // Gateway: the seeded node namespace-ownership column reads as namespace.
    label: d.source === 'label' && d.path === 'namespace' ? 'namespace' : d.path,
`,
  },
  {
    // 列设置加载接缝：核心 Node 种子 namespace 归属列；saved.known 里
    // 出现过该 key 说明用户主动移除过，尊重其选择。isStaleDefaults 判定
    // 仍用原始 savedCustom，不受种子影响。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `    const savedCustom = sanitizeCustomColumnDefs(saved?.custom)
    setCustomColumns(savedCustom)
`,
    replace: `    const savedCustom = sanitizeCustomColumnDefs(saved?.custom)
    // Gateway: surface the node namespace-ownership label as a default column.
    const effectiveCustom = seedNodeNamespaceColumn(savedCustom, selectedKind.name, selectedKind.group, saved?.known)
    setCustomColumns(effectiveCustom)
`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `    const effective = [...extras, ...kindColumns, ...savedCustom.map(buildCustomColumn)]
`,
    replace: `    const effective = [...extras, ...kindColumns, ...effectiveCustom.map(buildCustomColumn)]
`,
  },
  {
    // 批量打标落点：批量操作条 Delete 之前，仅核心 Node 渲染；选中项取
    // checkedItems（勾选 ∩ 当前可见，与批量删除同一口径）。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `            {onBulkDelete && (
`,
    replace: `            {/* Gateway-only: bulk node labeling beside Delete (standalone Radar renders nothing). */}
            {selectedKind.name.toLowerCase() === 'nodes' && !selectedKind.group && (
              <GatewayBulkNodeLabels nodes={checkedItems.map(r => r.metadata?.name ?? '').filter(Boolean)} />
            )}
            {onBulkDelete && (
`,
  },
  // 归属列的 'namespace' 保留英文不译（仅此一列）：词典里
  // 'namespace'/'Namespace' 另有全局词条不能动，用 l10n 既有的
  // data-no-translate 跳过契约按列 key 定点包住（含 title 属性通道）。
  // 列头保护放在两个渲染分支（Tooltip/无 Tooltip）的共同祖先 div 上——
  // 自定义列恒带 tooltip，走的是点状下划线那条分支。
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `                        <div className="flex items-center gap-1 overflow-hidden">\n`,
    replace: `                        <div className="flex items-center gap-1 overflow-hidden" data-no-translate={col.key === 'label:namespace' || undefined}>\n`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `<span className="text-xs font-medium text-theme-text-secondary">{col.label}</span>`,
    replace: `<span className="text-xs font-medium text-theme-text-secondary">{col.key === 'label:namespace' ? <span data-no-translate>{col.label}</span> : col.label}</span>`,
  },
  {
    // 列筛选下拉里的候选值同样是标识符（仅归属列定点保护，
    // 其余列的 Running 等状态值仍需翻译）。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `                                      <span className="truncate" title={value}>{value}</span>
                                      <span className="text-theme-text-disabled shrink-0 ml-auto">({count})</span>
`,
    replace: `                                      <span className="truncate" title={value} data-no-translate={col.key === 'label:namespace' || undefined}>{value}</span>
                                      <span className="text-theme-text-disabled shrink-0 ml-auto">({count})</span>
`,
  },
  {
    // 自定义列（label/annotation）单元格值是机器标识符（如 namespace 归属值），
    // 不进翻译通道；contents wrapper 不改变上游截断布局。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `      return <TruncatedText text={v} className="text-sm text-theme-text-secondary" />\n`,
    replace: `      return <span data-no-translate className="contents"><TruncatedText text={v} className="text-sm text-theme-text-secondary" /></span>\n`,
  },
  {
    // label/selector/tag 芯片的键值都是机器标识符：键名单独成文本节点，
    // 会被词典全局词条误译（'namespace' → '个命名空间'），整 chip 跳过。
    file: 'packages/k8s-ui/src/components/ui/drawer-components.tsx',
    find: `    <span className="badge bg-theme-elevated text-theme-text-secondary">
      {k}={v}
    </span>
`,
    replace: `    <span className="badge bg-theme-elevated text-theme-text-secondary" data-no-translate>
      {k}={v}
    </span>
`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ColumnPickerList.tsx',
    find: `                <span className={clsx(
                  'text-sm truncate',
                  col.key === 'name' ? 'text-theme-text-tertiary' : 'text-theme-text-primary'
                )} title={col.tooltip || col.label}>
`,
    replace: `                <span className={clsx(
                  'text-sm truncate',
                  col.key === 'name' ? 'text-theme-text-tertiary' : 'text-theme-text-primary'
                )} title={col.tooltip || col.label} data-no-translate={col.key === 'label:namespace' || undefined}>
`,
  },

  // ── packages/k8s-ui/src/types/core.ts：capability 可选类型字段 ──
  {
    file: 'packages/k8s-ui/src/types/core.ts',
    find: `  configManagement?: 'local' | 'operator' | 'cloud'
`,
    replace: `  configManagement?: 'local' | 'operator' | 'cloud'
  /** Behind a multicluster gateway that owns login and cluster switching. Injected by the gateway proxy, absent from standalone Radar. */
  multiClusterGateway?: boolean
`,
  },

  // ── 拓扑图灰度标识：Ingress canary 注解 join 到节点与边 ──
  // 服务端拓扑节点 Data 不含 annotations，宿主侧在 topologyWithAudit 接缝
  // 读 Ingress 列表注入 canarySummary/canaryDetails 与 routes-to 边标签；
  // K8sResourceNode 渲染 Canary 徽标（悬浮明细）与字幕后缀（灰度方式）。
  // Resources / Network Flow 两种视图共用同一 builder 节点 id，均生效。
  {
    file: 'web/src/App.tsx',
    find: `import { buildAuditSeverityMap } from './utils/auditBadges'
`,
    replace: `import { buildAuditSeverityMap } from './utils/auditBadges'
import { useCanaryIngresses, withCanaryTopology } from '@gw/canaryTopology'
`,
  },
  {
    file: 'web/src/App.tsx',
    find: `  const topologyWithAudit = useMemo((): Topology | null => {
    if (!filteredTopology) return null
    if (auditSeverityMap.size === 0) return filteredTopology
    return {
      ...filteredTopology,
      nodes: filteredTopology.nodes.map(node => {
        const counts = auditSeverityMap.get(node.data.auditKey as string)
        if (!counts) return node
        return { ...node, data: { ...node.data, auditDanger: counts.danger, auditWarning: counts.warning, auditMessages: counts.messages } }
      }),
    }
  }, [filteredTopology, auditSeverityMap])`,
    replace: `  // Ingress canary annotations (ALB / nginx) don't ride the topology payload,
  // so join them client-side from the Ingress list while the Topology screen
  // is open: badge + subtitle on the canary Ingress, policy label on its
  // outgoing routes-to edges (both Resources and Network Flow views).
  const canaryIngresses = useCanaryIngresses(namespaces, mainView === 'topology')
  const topologyWithAudit = useMemo((): Topology | null => {
    if (!filteredTopology) return null
    const withAudit = auditSeverityMap.size === 0 ? filteredTopology : {
      ...filteredTopology,
      nodes: filteredTopology.nodes.map(node => {
        const counts = auditSeverityMap.get(node.data.auditKey as string)
        if (!counts) return node
        return { ...node, data: { ...node.data, auditDanger: counts.danger, auditWarning: counts.warning, auditMessages: counts.messages } }
      }),
    }
    return withCanaryTopology(withAudit, canaryIngresses.data)
  }, [filteredTopology, auditSeverityMap, canaryIngresses.data])`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/K8sResourceNode.tsx',
    find: `  const trafficRole = nodeData.trafficRole as 'canary' | 'stable' | 'active' | 'preview' | undefined
`,
    replace: `  const trafficRole = nodeData.trafficRole as 'canary' | 'stable' | 'active' | 'preview' | undefined
  // Ingress canary release (ALB / nginx canary annotations), joined onto the
  // node client-side by the gateway host: the summary rides the subtitle, the
  // policy details the badge hover.
  const canarySummary = kind === 'Ingress' ? (nodeData.canarySummary as string | undefined) : undefined
  const canaryDetails = Array.isArray(nodeData.canaryDetails) ? (nodeData.canaryDetails as string[]) : []
`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/K8sResourceNode.tsx',
    find: `              {trafficRole && (
`,
    replace: `              {canarySummary && (
                <Tooltip
                  content={
                    canaryDetails.length > 0 ? (
                      <div className="space-y-0.5">
                        {canaryDetails.map((line) => <div key={line}>{line}</div>)}
                      </div>
                    ) : 'Canary release'
                  }
                  position="right"
                >
                  <Badge tone="accent1" size="sm" className="!text-[9px] !px-1 !py-0.5 normal-case tracking-normal cursor-help">
                    Canary
                  </Badge>
                </Tooltip>
              )}
              {trafficRole && (
`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/K8sResourceNode.tsx',
    find: `    case "Ingress":
      return (nodeData.hostname as string) || "No host";`,
    replace: `    case "Ingress": {
      const host = (nodeData.hostname as string) || "No host";
      const canary = nodeData.canarySummary as string | undefined;
      return canary ? \`\${host} • \${canary}\` : host;
    }`,
  },
  {
    // 拓扑边标签去白底的作用域类名：qadar-theme.css 据此隐藏 React Flow
    // 默认白色标签底矩形（--xy-edge-label-background-color-default: #ffffff），
    // 改主题文字色 + 页底光晕。Live Traffic 图自带 inline 深色标签不受影响。
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `      <ReactFlow
        nodes={nodes}
        edges={edges}`,
    replace: `      <ReactFlow
        className="topology-react-flow"
        nodes={nodes}
        edges={edges}`,
  },

  // ── 拓扑「按域名」分组：同域名 Ingress 组合显示 ──
  // 固定形态：紧凑竖排的真实节点卡片（逐卡独立点击），不可折叠/切换级别
  // （组头三按钮与左下角全局级别按钮在 host 模式隐藏，布局谓词豁免 host）。
  // 纯函数在 ui/hostGrouping.ts；仅 Ingress 参与分组。
  {
    file: 'packages/k8s-ui/src/types/core.ts',
    find: `export type GroupingMode = 'none' | 'namespace' | 'app' | 'label'`,
    replace: `export type GroupingMode = 'none' | 'namespace' | 'app' | 'label' | 'host'`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `import { nodeActivity, nodeChanging } from '../../utils/node-activity'
`,
    replace: `import { nodeActivity, nodeChanging } from '../../utils/node-activity'
import { hostGroupKey } from '@gw/hostGrouping'
`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `  if (groupingMode === 'app') {
    return getAppLabel(node)
  }

  return null
}`,
    replace: `  if (groupingMode === 'app') {
    return getAppLabel(node)
  }

  // By Domain: only Ingress groups by its first rule host; other kinds stay loose.
  if (groupingMode === 'host') {
    return hostGroupKey(node)
  }

  return null
}`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `    } else if (groupingMode === 'app') {
      // Use propagated label if available, otherwise direct label
      groupKey = propagatedAppLabels?.get(node.id) || getAppLabel(node)
    }`,
    replace: `    } else if (groupingMode === 'app') {
      // Use propagated label if available, otherwise direct label
      groupKey = propagatedAppLabels?.get(node.id) || getAppLabel(node)
    } else if (groupingMode === 'host') {
      groupKey = hostGroupKey(node)
    }`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `    } else if (primary.kind === 'KnativeService') {
      subtitle = d.ready ? 'Ready' : 'Not Ready'
    }`,
    replace: `    } else if (primary.kind === 'KnativeService') {
      subtitle = d.ready ? 'Ready' : 'Not Ready'
    } else if (primary.kind === 'Ingress') {
      // By Domain card grid: the canary policy (host-joined) reads better than
      // repeating the domain, which is already the group's title.
      subtitle = (d.canarySummary as string) || (d.hostname as string) || ''
    }`,
  },
  {
    // host 组紧凑容器内边距：头部预留 78 = 头部世界高 70（70*scale 与子节点
    // -70*(1-scale) 偏移之和恒为 70，见 TopologyGraph updateZoomOffset）+ 8 缝隙；
    // 左右/底部贴边包裹 300px 宽的 Ingress 卡片。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `// Reduced padding when header is hidden (single namespace view)
const GROUP_PADDING_NO_HEADER = {
  top: 30,
  left: 30,
  bottom: 30,
  right: 30,
}`,
    replace: `// Reduced padding when header is hidden (single namespace view)
const GROUP_PADDING_NO_HEADER = {
  top: 30,
  left: 30,
  bottom: 30,
  right: 30,
}

// By Domain compact container: cards hug the sides and stack tightly; the top
// reservation keeps the counter-scaled header clear of the first card.
const HOST_GROUP_PADDING = {
  top: 78,
  left: 12,
  bottom: 12,
  right: 12,
}`,
  },
  {
    // host 组宽度贴卡片（300 + 左右 12），不再撑到 500 留大片右侧空白。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `        const minWidth = Math.max(500, groupKey.length * 16 + 200)`,
    replace: `        const minWidth = groupingMode === 'host'
          ? Math.max(240, ...groupChildren.map(c => c.width)) + HOST_GROUP_PADDING.left + HOST_GROUP_PADDING.right
          : Math.max(500, groupKey.length * 16 + 200)`,
  },
  {
    // host 组内竖排间距 10（上游 40）：同层 Ingress 卡片紧凑堆叠。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `          layoutOptions: {
            'elk.padding': \`[left=\${GROUP_PADDING.left}, top=\${GROUP_PADDING.top}, right=\${GROUP_PADDING.right}, bottom=\${GROUP_PADDING.bottom}]\`,
            'elk.algorithm': 'layered',
            'elk.direction': 'RIGHT',
            'elk.spacing.nodeNode': '40',
            'elk.layered.spacing.nodeNodeBetweenLayers': '85',
            'elk.layered.spacing.edgeNodeBetweenLayers': '25',
            'elk.nodeSize.minimum': \`(\${minWidth}, 100)\`,
          },`,
    replace: `          layoutOptions: {
            'elk.padding': groupingMode === 'host'
              ? \`[left=\${HOST_GROUP_PADDING.left}, top=\${HOST_GROUP_PADDING.top}, right=\${HOST_GROUP_PADDING.right}, bottom=\${HOST_GROUP_PADDING.bottom}]\`
              : \`[left=\${GROUP_PADDING.left}, top=\${GROUP_PADDING.top}, right=\${GROUP_PADDING.right}, bottom=\${GROUP_PADDING.bottom}]\`,
            'elk.algorithm': 'layered',
            'elk.direction': 'RIGHT',
            'elk.spacing.nodeNode': groupingMode === 'host' ? '10' : '40',
            'elk.layered.spacing.nodeNodeBetweenLayers': '85',
            'elk.layered.spacing.edgeNodeBetweenLayers': '25',
            'elk.nodeSize.minimum': \`(\${minWidth}, 100)\`,
          },`,
  },
  {
    // host 组永不折叠：ELK 节点放置与 buildEdges 边重定向共用此谓词，
    // 豁免后无论 level state / smart-default 怎么说都保持展开竖排。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `): boolean {
  if (collapsedGroups.has(groupId)) return true`,
    replace: `): boolean {
  // By Domain groups are a fixed compact card stack — never collapse.
  if (groupId.startsWith('group-host-')) return false
  if (collapsedGroups.has(groupId)) return true`,
  },
  {
    // GroupNode 拿到的 displayLevel 也恒为 topology（state 里即使被写入
    // chip/cardGrid 也不生效），保证渲染分支与放置谓词一致。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `      const displayLevel: GroupDisplayLevel = groupLevels?.get(group.groupId) || (group.isCollapsed ? 'chip' : 'topology')`,
    replace: `      const displayLevel: GroupDisplayLevel = group.groupId.startsWith('group-host-')
        ? 'topology'
        : groupLevels?.get(group.groupId) || (group.isCollapsed ? 'chip' : 'topology')`,
  },
  {
    // host 组头不渲染 Collapse / Workload cards / Full topology 三按钮。
    file: 'packages/k8s-ui/src/components/topology/GroupNode.tsx',
    find: `            <div className="shrink-0 ml-2">{levelControls}</div>
          </div>
        )}
      </div>
    </>
  )
})`,
    replace: `            {type !== 'host' && <div className="shrink-0 ml-2">{levelControls}</div>}
          </div>
        )}
      </div>
    </>
  )
})`,
  },
  {
    // host 模式左下角全局级别按钮组（Collapse all / All cards / Expand all）
    // 整体隐藏：域名组固定形态，无可切换对象。
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `          {groupingMode !== 'none' && (`,
    replace: `          {groupingMode !== 'none' && groupingMode !== 'host' && (`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/internet-groups.ts',
    find: `  if (groupMode === 'none') return { nodes, edges }`,
    replace: `  // By Domain keeps the single Internet node: its edges to each collapsed
  // host group dedupe to one arrow per domain downstream.
  if (groupMode === 'none' || groupMode === 'host') return { nodes, edges }`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `import { splitInternetByGroup } from './internet-groups'
`,
    replace: `import { splitInternetByGroup } from './internet-groups'
import { hostDefaultLevels } from '@gw/hostGrouping'
`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `  const hasAppliedSmartDefaultRef = useRef(false)`,
    replace: `  const hasAppliedSmartDefaultRef = useRef(false)
  // By Domain: whether the combined-card default levels were seeded this host-mode session
  const hasAppliedHostDefaultRef = useRef(false)`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `      savedPositionsRef.current.clear() // Clear on context switch / topology reset
      hasAppliedSmartDefaultRef.current = false
      return`,
    replace: `      savedPositionsRef.current.clear() // Clear on context switch / topology reset
      hasAppliedSmartDefaultRef.current = false
      hasAppliedHostDefaultRef.current = false
      return`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `      setGroupLevels(new Map())
      hasAppliedSmartDefaultRef.current = false`,
    replace: `      setGroupLevels(new Map())
      hasAppliedSmartDefaultRef.current = false
      hasAppliedHostDefaultRef.current = false`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `    prevStructureRef.current = structureKey

    // Smart default: start all namespace groups as chips for large clusters.`,
    replace: `    prevStructureRef.current = structureKey

    // By Domain: same-host Ingresses open as one compact vertical card stack
    // per domain (expanded topology level — each card keeps its own click).
    // Seeds once per host-mode session; the layout predicate additionally
    // exempts host groups so no path can collapse them.
    // Leaving the mode re-arms so re-entering starts combined again.
    if (groupingMode !== 'host') {
      hasAppliedHostDefaultRef.current = false
    } else if (!hasAppliedHostDefaultRef.current) {
      const levels = hostDefaultLevels(workingNodes)
      if (levels.size > 0) {
        hasAppliedHostDefaultRef.current = true
        savedPositionsRef.current.clear()
        setGroupLevels(levels)
        return
      }
    }

    // Smart default: start all namespace groups as chips for large clusters.`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `      if (!hasAnyExpandedGroup && groupingMode !== 'none') {`,
    replace: `      // By Domain only collapses the Ingress groups; the rest of the graph is
      // ungrouped and live, so its edges (incl. the single Internet arrow) stay.
      if (!hasAnyExpandedGroup && groupingMode !== 'none' && groupingMode !== 'host') {`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyControls.tsx',
    find: `    { value: 'app', label: 'By App Label' },
  ]`,
    replace: `    { value: 'app', label: 'By App Label' },
    { value: 'host', label: 'By Domain' },
  ]`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/GroupNode.tsx',
    find: `  type: 'namespace' | 'app' | 'label'`,
    replace: `  type: 'namespace' | 'app' | 'label' | 'host'`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/GroupNode.tsx',
    find: `import { Box, Hand, LayoutGrid, Loader2, Maximize2, Minus, Tag, Workflow, XCircle } from 'lucide-react'`,
    replace: `import { Box, Globe, Hand, LayoutGrid, Loader2, Maximize2, Minus, Tag, Workflow, XCircle } from 'lucide-react'`,
  },
  {
    // host 组外观：Globe 图标 + 复用 app 组配色（域名分组与按应用同属逻辑聚合）。
    file: 'packages/k8s-ui/src/components/topology/GroupNode.tsx',
    find: `  const getIcon = () => {
    switch (type) {
      case 'namespace':
        return Box
      case 'app':
      case 'label':
        return Tag
      default:
        return Box
    }
  }

  const getBorderStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { border: '2px solid var(--group-border-namespace)' }
      case 'app':
        return { border: '2px solid var(--group-border-app)' }
      case 'label':
        return { border: '2px solid var(--group-border-label)' }
      default:
        return { border: '2px solid var(--border-default)' }
    }
  }

  const getHeaderBgStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { backgroundColor: 'var(--group-header-namespace)' }
      case 'app':
        return { backgroundColor: 'var(--group-header-app)' }
      case 'label':
        return { backgroundColor: 'var(--group-header-label)' }
      default:
        return { backgroundColor: 'var(--bg-hover)' }
    }
  }

  const getLabelStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { color: 'var(--group-label-namespace)' }
      case 'app':
        return { color: 'var(--group-label-app)' }
      case 'label':
        return { color: 'var(--group-label-label)' }
      default:
        return { color: 'var(--text-secondary)' }
    }
  }

  const getIconStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { color: 'var(--group-icon-namespace)' }
      case 'app':
        return { color: 'var(--group-icon-app)' }
      case 'label':
        return { color: 'var(--group-icon-label)' }
      default:
        return { color: 'var(--text-secondary)' }
    }
  }`,
    replace: `  const getIcon = () => {
    switch (type) {
      case 'namespace':
        return Box
      case 'host':
        return Globe
      case 'app':
      case 'label':
        return Tag
      default:
        return Box
    }
  }

  const getBorderStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { border: '2px solid var(--group-border-namespace)' }
      case 'app':
      case 'host':
        return { border: '2px solid var(--group-border-app)' }
      case 'label':
        return { border: '2px solid var(--group-border-label)' }
      default:
        return { border: '2px solid var(--border-default)' }
    }
  }

  const getHeaderBgStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { backgroundColor: 'var(--group-header-namespace)' }
      case 'app':
      case 'host':
        return { backgroundColor: 'var(--group-header-app)' }
      case 'label':
        return { backgroundColor: 'var(--group-header-label)' }
      default:
        return { backgroundColor: 'var(--bg-hover)' }
    }
  }

  const getLabelStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { color: 'var(--group-label-namespace)' }
      case 'app':
      case 'host':
        return { color: 'var(--group-label-app)' }
      case 'label':
        return { color: 'var(--group-label-label)' }
      default:
        return { color: 'var(--text-secondary)' }
    }
  }

  const getIconStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { color: 'var(--group-icon-namespace)' }
      case 'app':
      case 'host':
        return { color: 'var(--group-icon-app)' }
      case 'label':
        return { color: 'var(--group-icon-label)' }
      default:
        return { color: 'var(--text-secondary)' }
    }
  }`,
  },

  // ── 引导式网络策略（ACK NetworkPolicy / GlobalNetworkPolicy）──────────────
  // 工作负载动作栏 "Set Network Policy"（Set Service 左侧）+ 拓扑工具栏
  // "Network Policy" 全局向导。审查走 CreateResourceDialog apply/create。
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  // Guided Service editor (gateway host), rendered left of Set image.
  setServiceAction?: React.ReactNode
`,
    replace: `  // Guided Service editor (gateway host), rendered left of Set image.
  setServiceAction?: React.ReactNode
  // Guided network policy editor (gateway host), rendered left of Set image.
  setNetworkPolicyAction?: React.ReactNode
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `autoscalingAction, editDeploymentAction,`,
    replace: `autoscalingAction, editDeploymentAction, setNetworkPolicyAction,`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `          {setServiceAction}
`,
    replace: `          {setServiceAction}
          {setNetworkPolicyAction}
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `import { SetServiceAction } from '@gw/SetServiceAction'
`,
    replace: `import { SetServiceAction } from '@gw/SetServiceAction'
import { SetNetworkPolicyAction } from '@gw/CreateNetworkPolicyAction'
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `setServiceAction: <SetServiceAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
`,
    replace: `setServiceAction: <SetServiceAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
      setNetworkPolicyAction: <SetNetworkPolicyAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} />,
`,
  },
  // 拓扑工具栏：TopologyCanvas 新增 networkPolicyAction 插槽，App 传入全局向导。
  {
    file: 'web/src/components/topology/TopologyCanvas.tsx',
    find: `import { useState, type Dispatch, type SetStateAction } from 'react'`,
    replace: `import { useState, type Dispatch, type SetStateAction, type ReactNode } from 'react'`,
  },
  {
    file: 'web/src/components/topology/TopologyCanvas.tsx',
    find: `  connectionState?: FreshnessConnection
}`,
    replace: `  connectionState?: FreshnessConnection
  /** Guided network policy creation (gateway host), rendered beside the topology controls. */
  networkPolicyAction?: ReactNode
}`,
  },
  {
    file: 'web/src/components/topology/TopologyCanvas.tsx',
    find: `  connectionState,
}: TopologyCanvasProps) {`,
    replace: `  connectionState,
  networkPolicyAction,
}: TopologyCanvasProps) {`,
  },
  {
    file: 'web/src/components/topology/TopologyCanvas.tsx',
    find: `            <TopologyControls
              viewMode={topologyMode}
              onViewModeChange={onTopologyModeChange}
              groupingMode={groupingMode}
              onGroupingModeChange={onGroupingModeChange}
              showNoGrouping={hasNamespaceFilter}
              showPolicyEffect={showPolicyEffect}
              onShowPolicyEffectChange={onShowPolicyEffectChange}
              showFleetMode={showFleetMode}
              onNavigateToTraffic={onNavigateToTraffic}
              leadingSlot={
                <FreshnessControl
                  mode="auto"
                  paused={topologyPaused}
                  connectionState={connectionState}
                />
              }
            />`,
    replace: `            <div className="pointer-events-auto flex items-center gap-2 phone:flex-wrap">
            {networkPolicyAction}
            <TopologyControls
              viewMode={topologyMode}
              onViewModeChange={onTopologyModeChange}
              groupingMode={groupingMode}
              onGroupingModeChange={onGroupingModeChange}
              showNoGrouping={hasNamespaceFilter}
              showPolicyEffect={showPolicyEffect}
              onShowPolicyEffectChange={onShowPolicyEffectChange}
              showFleetMode={showFleetMode}
              onNavigateToTraffic={onNavigateToTraffic}
              leadingSlot={
                <FreshnessControl
                  mode="auto"
                  paused={topologyPaused}
                  connectionState={connectionState}
                />
              }
            />
            </div>`,
  },
  {
    file: 'web/src/App.tsx',
    find: `import { useCanaryIngresses, withCanaryTopology } from '@gw/canaryTopology'
`,
    replace: `import { useCanaryIngresses, withCanaryTopology } from '@gw/canaryTopology'
import { CreateNetworkPolicyAction } from '@gw/CreateNetworkPolicyAction'
`,
  },
  {
    file: 'web/src/App.tsx',
    find: `                connectionState={connection.state}
              />`,
    replace: `                connectionState={connection.state}
                networkPolicyAction={<CreateNetworkPolicyAction namespaces={namespaces} onOpenResource={navigateToResource} />}
              />`,
  },

  // ── ACK 成本源标签：网关注入的 Cost V2 数据带 source:"ack" ──
  // 上游 costSourceLabel 把非 kubecost 一律标为 "OpenCost metrics"，会误标
  // ACK 数据； freshness/窗口标签同理把非 kubecost 硬编为 1h，ACK 的 1d
  // fallback 窗口需要如实呈现。CostDataSource 类型不含 'ack'，用 as string
  // 比较避开 TS 字面量无重叠报错（tsc 跑在补丁前纯净源码上，双保险）。
  {
    file: 'web/src/components/cost/source.ts',
    find: `export function costSourceLabel(source?: CostDataSource): string {
  return costSourcePreferenceLabel(source === 'kubecost' ? 'kubecost' : 'prometheus')
}`,
    replace: `export function costSourceLabel(source?: CostDataSource): string {
  if ((source as string) === 'ack') return 'ACK cost suite'
  return costSourcePreferenceLabel(source === 'kubecost' ? 'kubecost' : 'prometheus')
}`,
  },
  {
    file: 'web/src/components/cost/WorkloadCostTab.tsx',
    find: `window={source === 'kubecost' ? currentWindow : undefined}`,
    replace: `window={source === 'kubecost' || (source as string) === 'ack' ? currentWindow : undefined}`,
  },
  {
    file: 'web/src/components/cost/WorkloadCostTab.tsx',
    find: `{costSourceLabel(source)} &middot; {costFreshnessLabel(source, source === 'kubecost' ? currentWindow : '1h', currentQuery.data?.dataThrough)}.{' '}`,
    replace: `{costSourceLabel(source)} &middot; {costFreshnessLabel(source, source === 'kubecost' || (source as string) === 'ack' ? currentWindow : '1h', currentQuery.data?.dataThrough)}.{' '}`,
  },

  // ── ACK 成本权重快速调整：成本视图标签行右端（仅网关超管 + adapter 已安装）──
  // CostViewTabs 为 available/unavailable 两分支共用，注入这里一次覆盖两处；
  // ml-auto 把入口推到标签行右端。组件自带门控，不满足条件渲染为空。
  {
    file: 'web/src/components/cost/CostViewTabs.tsx',
    find: `import { NavTab, NavTabs } from '../ui/NavTabs'
`,
    replace: `import { NavTab, NavTabs } from '../ui/NavTabs'
import { GatewayCostWeightsAction } from '@gw/GatewayCostWeightsAction'
`,
  },
  {
    file: 'web/src/components/cost/CostViewTabs.tsx',
    find: `      <NavTab link={RightsizingScanLink} active={rightsizing}>
        Rightsizing
      </NavTab>
    </NavTabs>`,
    replace: `      <NavTab link={RightsizingScanLink} active={rightsizing}>
        Rightsizing
      </NavTab>
      <div className="ml-auto pr-1">
        <GatewayCostWeightsAction />
      </div>
    </NavTabs>`,
  },
]

// ── 可选补丁组：隐藏上游社区/推广入口 ─────────────────────────────
// 侧边栏「更新动态 / 社区」、顶栏 GitHub star 按钮、Diagnostics 报告页的
// Ask in Slack / Report Bug，以及 omnibar 与 About 里的同义入口。
// 由构建期环境变量 RADAR_HIDE_COMMUNITY 控制（build.sh 默认开启，
// RADAR_HIDE_COMMUNITY=0 ./build.sh 可还原上游行为）。
// 只移除渲染入口，不动函数/导入定义：tsc 跑在补丁前的纯净源码上，
// 补丁后残留的未引用代码由 esbuild 树摇清理。
export const hideCommunityPatches: SourcePatch[] = [
  // 侧边栏：更新动态 / 社区（两个 prop 本身可选，不传即不渲染）
  {
    file: 'web/src/App.tsx',
    find: `          whatsNew={whatsNewStatus.available ? { unread: whatsNewStatus.unread, onOpen: openWhatsNew } : undefined}`,
    replace: `          whatsNew={undefined}`,
  },
  {
    file: 'web/src/App.tsx',
    find: `          communityUrl={COMMUNITY_SLACK_URL}`,
    replace: `          communityUrl={undefined}`,
  },
  // 顶栏：GitHub star 按钮（连同对 api.github.com 的 star 数请求一起移除）
  {
    file: 'web/src/App.tsx',
    find: `          <div className="hidden @min-[1100px]:block">
            <GitHubStarButton />
          </div>
`,
    replace: '',
  },
  // omnibar 命令面板：What's new / Community 两条命令
  {
    file: 'web/src/App.tsx',
    find: `            onShowDiagnostics={() => setShowDiagnostics(true)}
            onShowWhatsNew={whatsNewStatus.available ? openWhatsNew : undefined}
            showGPUs={showGPUsInNav}
            onOpenCommunity={() => openExternal(COMMUNITY_SLACK_URL)}`,
    replace: `            onShowDiagnostics={() => setShowDiagnostics(true)}
            onShowWhatsNew={undefined}
            showGPUs={showGPUsInNav}
            onOpenCommunity={undefined}`,
  },
  // Diagnostics 报告页：Ask in Slack（communityUrl 置空即不渲染）
  {
    file: 'web/src/App.tsx',
    find: `communityUrl={embedded ? undefined : COMMUNITY_SLACK_URL}`,
    replace: `communityUrl={undefined}`,
  },
  // About 弹窗：What's new 入口
  {
    file: 'web/src/App.tsx',
    find: `            onShowWhatsNew={whatsNewStatus.available ? openWhatsNew : undefined}
            onReportIssue={() => { setDiagnosticsFocus(undefined); setShowDiagnostics(true) }}`,
    replace: `            onShowWhatsNew={undefined}
            onReportIssue={() => { setDiagnosticsFocus(undefined); setShowDiagnostics(true) }}`,
  },
  // Diagnostics 报告页：Report Bug 按钮
  {
    file: 'web/src/components/ui/DiagnosticsOverlay.tsx',
    find: `          <button
            onClick={openBugReport}
            disabled={!data}
            className={clsx(
              'flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
              reportOpened
                ? 'bg-green-500/20 text-green-400'
                : 'bg-theme-elevated text-theme-text-secondary hover:text-theme-text-primary hover:bg-theme-elevated/80'
            )}
          >
            {reportOpened ? <Check className="w-3.5 h-3.5" /> : <ExternalLink className="w-3.5 h-3.5" />}
            {reportOpened ? 'Opened!' : 'Report Bug'}
          </button>
`,
    replace: '',
  },
]

// ── 品牌补丁组：Qadar（网关构建恒应用）──────────────────────────
// 左上角品牌区：logo 换为 ui/qadar-logo.svg（阿里云式橙色括号 + 雷达扫描弧），
// 名称 Radar → Qadar，副标 by Skyhook → Based on Radar（CSS uppercase 呈现；
// 声明基于上游 Radar 二次开发，Skyhook 归因短语因副标宽度放不下而去掉）。
// 只改侧栏 BrandRow；About/Settings/浏览器标题等其余上游品牌面不动。
export const brandPatches: SourcePatch[] = [
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `import { assetUrl } from "@skyhook-io/k8s-ui";
`,
    replace: `import { assetUrl } from "@skyhook-io/k8s-ui";
import qadarLogo from "@gw/qadar-logo.svg";
`,
  },
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `const radarLogoUrl = assetUrl("/images/radar/radar-icon.svg");`,
    replace: `const radarLogoUrl = qadarLogo;`,
  },
  // logo 容器底色随新标识改橙色系（原为上游雷达的青绿系）
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `          <span className="relative w-7 h-7 rounded-lg overflow-hidden bg-emerald-500/10 border border-emerald-500/20">`,
    replace: `          <span className="relative w-7 h-7 rounded-lg overflow-hidden bg-orange-500/10 border border-orange-500/20">`,
  },
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `        aria-label="Radar — go to home"`,
    replace: `        aria-label="Qadar — go to home"`,
  },
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `          <span className="font-semibold text-[15px] tracking-tight text-theme-text-primary">
            Radar
          </span>`,
    replace: `          <span className="font-semibold text-[15px] tracking-tight text-theme-text-primary">
            Qadar
          </span>`,
  },
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `          <span className="text-[9px] mt-0.5 tracking-wide uppercase text-theme-text-tertiary">
            by Skyhook
          </span>`,
    replace: `          <span className="text-[9px] mt-0.5 tracking-wide uppercase text-theme-text-tertiary">
            Based on Radar
          </span>`,
  },
  // 浅色视图环境色：ui/qadar-theme.css 经 main.tsx 在 index.css 之后引入，
  // cascade 覆盖背景 token 并启用 .app-canvas 渐变装饰层（上游 variables.css
  // 明约的 consumer override 接缝）。不能直接补 CSS 源码：rolldown-vite 的
  // transform 钩子收到的是 lightningcss 编译后的 CSS（import 已内联、空白
  // 已归一），源码锚点不可靠；TS 模块锚点则稳定。
  {
    file: 'web/src/main.tsx',
    find: `import './index.css'
`,
    replace: `import './index.css'
import '@gw/qadar-theme.css'
`,
  },
]