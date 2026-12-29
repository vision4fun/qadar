// 工作负载动作栏的 "Hybrid Schedule" 入口（Canary 右侧，网关补丁注入）。
// 参考 ACK《为应用配置自定义弹性资源优先级调度》文档：
// https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/configure-priority-based-resource-scheduling
// 引导式创建/更新 ResourcePolicy（scheduling.alibabacloud.com/v1alpha1）：
// selector 取工作负载 Pod 模板标签，units 按序扩容、逆序缩容（BestEffort），
// ECS 单元按节点池/自定义标签圈定，ECI/ACS 单元做弹性兜底。工作负载本体零改动。
// 已存在 selector 命中该负载的 ResourcePolicy 时预填并走 apply 更新；表达不了
// 的存量形态（podLabels/maxResources/多键 selector 等）劝退到 YAML 编辑。
// 入口对 eligible 负载始终显示：集群未提供 ResourcePolicy CRD 时点击弹通知窗
// 劝联系管理员开通 ACK Pro 调度器，而不是隐藏入口（与 Rolling Update 同惯例）。
// 审查复用上游共享 CreateResourceDialog（服务端 dry-run）。radar 零修改。
import { useState } from 'react'
import { Boxes, ChevronDown, ChevronUp, Minus } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, ConfirmDialog } from '@skyhook-io/k8s-ui'
import { useResources } from '@radar-web/api/client'
import { useAPIResources } from '@radar-web/api/apiResources'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import type { SelectedResource } from '@radar-web/types'
import { AddButton, Field, SectionCard, TextField } from './deploymentFields'
import { podTemplate, workloadPodLabels } from './SetServiceAction'
import { useWorkloadTarget } from './workloadTarget'
import {
  DEFAULT_TIMEOUT, NODEPOOL_LABEL, OVERFLOW_POLICIES, RESOURCE_POLICY_GROUP,
  buildResourcePolicy, emptyUnit, findWorkloadPolicy, formFromPolicy, hybridScheduleIssue,
  poolOptions, type HybridScheduleForm, type HybridUnit, type NodePool, type OverflowPolicy, type UnitResource, type UnitSelection,
} from './hybridScheduleForm'

const MINI = 'w-full rounded-md border border-theme-border bg-theme-base px-2 py-1 text-xs text-theme-text-primary'

type Scenario = 'pools' | 'eci' | 'acs'

/** 场景模板 → 初始调度单元。节点池场景把发现的池按序铺开；兜底场景 ECS 先行。 */
function scenarioUnits(scenario: Scenario, pools: NodePool[]): HybridUnit[] {
  if (scenario === 'pools') {
    if (pools.length === 0) return [emptyUnit('ecs'), emptyUnit('ecs')]
    return pools.map((pool) => ({ ...emptyUnit('ecs'), poolId: pool.id }))
  }
  const first: HybridUnit = pools.length > 0
    ? { ...emptyUnit('ecs'), poolId: pools[0].id }
    : { ...emptyUnit('ecs'), selection: 'any' }
  return [first, emptyUnit(scenario === 'eci' ? 'eci' : 'acs')]
}

const RESOURCE_LABELS: Record<UnitResource, string> = { ecs: 'ECS node', eci: 'ECI elastic', acs: 'ACS serverless' }
const OVERFLOW_LABELS: Record<OverflowPolicy, string> = {
  LackResourceOrExceedMax: 'When the unit is full or out of resources',
  ExceedMax: 'Only when the unit reaches its max',
  TimeoutOrExceedMax: 'Wait for the unit, then overflow after a timeout',
  LackResourceAndNoTerminating: 'When full or empty and no Pod is terminating',
}

/** 预览行的单元摘要（用户数据，data-no-translate 保留原文）。 */
function unitSummary(unit: HybridUnit): string {
  const base = unit.resource === 'ecs'
    ? unit.selection === 'pool'
      ? `ECS · ${NODEPOOL_LABEL}=${unit.poolId.trim() || '?'}`
      : unit.selection === 'label'
        ? `ECS · ${unit.key.trim() || '?'}=${unit.value}`
        : 'ECS · any node'
    : unit.resource.toUpperCase()
  return unit.max.trim() ? `${base} · max ${unit.max.trim()}` : base
}

export function HybridScheduleAction({ data, namespace, name, onOpenResource }: {
  /** DaemonSet 按节点布置 Pod，不参与弹性副本的混合算力调度。 */
  data: any
  namespace: string
  name: string
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  // workloadRef Rollout 解析到被引用 Deployment，其余负载直接用自身。
  const { target, viaRollout } = useWorkloadTarget(data, namespace)
  const eligible = target?.kind !== 'DaemonSet' && Boolean(podTemplate(target)) && !data?.metadata?.deletionTimestamp && !target?.metadata?.deletionTimestamp
  const { data: apiResources } = useAPIResources()
  const policyServed = (apiResources ?? []).some((r: any) => r.group === RESOURCE_POLICY_GROUP && r.name === 'resourcepolicies')
  if (!eligible) return null
  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Hybrid scheduling"
      className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg"
    >
      <Boxes className="w-3.5 h-3.5" />
      Hybrid Schedule
    </button>
    {open && (policyServed ? (
      <HybridScheduleDialog
        namespace={namespace}
        workloadName={target?.metadata?.name ?? name}
        podLabels={workloadPodLabels(target)}
        stateful={target?.kind === 'StatefulSet'}
        viaRollout={viaRollout}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    ) : (
      <ResourcePolicyMissingDialog namespace={namespace} workloadName={name} onClose={() => setOpen(false)} />
    ))}
  </>
}

// 集群未提供 ResourcePolicy CRD 时的通知窗：无 onConfirm，footer 只渲染 Close。
// ResourcePolicy 由 ACK Pro 调度器内置提供，无独立安装命令，劝联系管理员开通。
function ResourcePolicyMissingDialog({ namespace, workloadName, onClose }: { namespace: string; workloadName: string; onClose: () => void }) {
  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={undefined}
    title="Hybrid scheduling"
    subject={{ kind: 'ResourcePolicy', namespace, name: workloadName }}
    effect="Hybrid scheduling needs the ACK ResourcePolicy CRD, and this cluster does not serve it."
    confirmLabel="Close"
    notes={[
      'Ask your cluster administrator to enable the ACK scheduler on an ACK Pro cluster, then reopen this dialog.',
      'ECI units also need the ack-virtual-node component installed.',
    ]}
  >
    <Field label="Required API group">
      <p className="mt-1 text-xs text-theme-text-primary"><code data-no-translate>{`${RESOURCE_POLICY_GROUP}/v1alpha1`}</code></p>
    </Field>
  </ActionConfirmDialog>
}

function HybridScheduleDialog({ namespace, workloadName, podLabels, stateful, viaRollout, onClose, onOpenResource }: {
  namespace: string
  workloadName: string
  podLabels: Record<string, string>
  stateful: boolean
  viaRollout: boolean
  onClose: () => void
  onOpenResource: (resource: SelectedResource) => void
}) {
  const { connection } = useConnection()
  const [context] = useState(connection.context)
  // 对话框打开才取数：策略列表用于预填/撞名检查，节点列表用于发现节点池
  // （命名空间级用户 list-nodes 可能被拒，池发现失败时退化为手填池 ID）。
  const policies = useResources<any>('resourcepolicies', namespace, RESOURCE_POLICY_GROUP)
  const nodes = useResources<any>('nodes', undefined, undefined)
  const pools = poolOptions(nodes.data ?? [])
  const existing = findWorkloadPolicy(policies.data ?? [], podLabels)
  const parsed = existing ? formFromPolicy(existing) : undefined
  const unsupported = Boolean(existing) && parsed === undefined
  const [scenario, setScenario] = useState<Scenario>(() => (pools.length >= 2 ? 'pools' : 'eci'))
  const [form, setForm] = useState<HybridScheduleForm>(() => ({
    name: existing?.metadata?.name ?? `${workloadName}-hybrid`,
    units: parsed?.units ?? scenarioUnits(pools.length >= 2 ? 'pools' : 'eci', pools),
    overflow: parsed?.overflow ?? 'LackResourceOrExceedMax',
    timeout: parsed?.timeout ?? DEFAULT_TIMEOUT,
  }))
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestForm, setManifestForm] = useState<HybridScheduleForm | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context
  const issue = hybridScheduleIssue(form, policies.data ?? [], existing, unsupported, podLabels)
  const hasUpdate = Boolean(existing)
  const selector = existing?.spec?.selector ?? podLabels
  const lastUnitMax = form.units.length > 0 && form.units[form.units.length - 1].max.trim() !== ''

  const generate = (from: HybridScheduleForm) => yaml.stringify(buildResourcePolicy(from, namespace, podLabels, existing))
  const review = () => {
    if (manifest !== null && manifestForm !== null) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      if (manifest !== generate(manifestForm)) { setReplace(true); return }
    }
    setManifest(generate(form))
    setManifestForm(form)
    setEditing(true)
  }
  const set = (patch: Partial<HybridScheduleForm>) => setForm({ ...form, ...patch })
  const setUnit = (index: number, patch: Partial<HybridUnit>) => set({ units: form.units.map((u, i) => (i === index ? { ...u, ...patch } : u)) })
  const moveUnit = (index: number, delta: number) => {
    const units = [...form.units]
    const [unit] = units.splice(index, 1)
    units.splice(index + delta, 0, unit)
    set({ units })
  }
  const pickScenario = (next: Scenario) => {
    setScenario(next)
    set({ units: scenarioUnits(next, pools) })
  }

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Hybrid scheduling" subject={{ kind: 'ResourcePolicy', namespace, name: form.name || 'new policy' }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { setManifest(generate(form)); setManifestForm(form); setReplace(false); setEditing(true) }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode={hasUpdate ? 'apply' : 'create'}
    lockMode={!hasUpdate}
    title={hasUpdate ? 'Update hybrid scheduling' : 'Hybrid scheduling'}
    onCreated={(created) => onOpenResource({ kind: 'resourcepolicies', namespace: created.namespace, name: created.name, group: RESOURCE_POLICY_GROUP })}
  />

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : review}
    title={hasUpdate ? 'Update hybrid scheduling' : 'Hybrid scheduling'}
    subject={{ kind: 'ResourcePolicy', namespace, name: form.name.trim() || 'new policy' }}
    context={context || undefined}
    effect={hasUpdate
      ? 'Update the ResourcePolicy that selects this workload, then review the exact manifest before anything is written.'
      : 'Create a ResourcePolicy for this workload, then review the exact manifest before anything is written.'}
    confirmLabel="Review manifest"
    incompleteReason={issue}
    notes={[
      stateful
        ? 'StatefulSet scales down by Pod ordinal, not by resource unit. Verify storage can attach on the selected nodes.'
        : 'Scale-up fills units in order and scale-down removes Pods in reverse order on a best-effort basis.',
      'This policy conflicts with the pod-deletion-cost annotation.',
      'Existing Pods are not moved back when cheaper capacity returns.',
      ...(lastUnitMax ? ['The last unit has a max, so Pods beyond it stay Pending.'] : []),
      ...(viaRollout ? ['The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.'] : []),
    ]}
  >
    <div className="space-y-3">
      <TextField id="gw-hybrid-name" label="ResourcePolicy name" value={form.name} onChange={(name) => set({ name })} placeholder={`${workloadName}-hybrid`} />
      <Field label="Namespace"><p className="mt-1 text-xs text-theme-text-primary">{namespace}</p></Field>
      <Field label="Pod selector" hint="Pods of this workload are matched by these labels.">
        <div className="mt-1 flex flex-wrap gap-1" data-no-translate>
          {Object.entries(selector).map(([k, v]) => (
            <code key={k} className="rounded border border-theme-border bg-theme-elevated px-1.5 py-0.5 text-[11px] text-theme-text-secondary">{`${k}=${v}`}</code>
          ))}
        </div>
      </Field>
      {!hasUpdate && (
        <Field label="Scenario" hint="A starting layout for the units below.">
          <select aria-label="Hybrid scenario" className={MINI} value={scenario} onChange={(e) => pickScenario(e.target.value as Scenario)}>
            <option value="pools">Node pool priority</option>
            <option value="eci">ECS first, ECI burst</option>
            <option value="acs">ECS first, ACS burst</option>
          </select>
        </Field>
      )}
      <SectionCard title="Scheduling units" hint="Pods fill units from top to bottom.">
        <div className="space-y-2">
          {form.units.map((unit, index) => (
            <div key={index} className="space-y-2 rounded-lg border border-theme-border p-2.5">
              <div className="flex items-center gap-1">
                <span className="text-xs font-medium text-theme-text-primary">{`Unit ${index + 1}`}</span>
                <div className="ml-auto flex items-center gap-0.5">
                  <button type="button" aria-label={`Move unit ${index + 1} up`} disabled={index === 0} onClick={() => moveUnit(index, -1)} className="rounded p-1 text-theme-text-tertiary hover:text-theme-text-primary disabled:opacity-30">
                    <ChevronUp className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" aria-label={`Move unit ${index + 1} down`} disabled={index === form.units.length - 1} onClick={() => moveUnit(index, 1)} className="rounded p-1 text-theme-text-tertiary hover:text-theme-text-primary disabled:opacity-30">
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" aria-label={`Remove unit ${index + 1}`} onClick={() => set({ units: form.units.filter((_, i) => i !== index) })} className="rounded p-1 text-theme-text-tertiary hover:text-red-400">
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="Resource">
                  <select aria-label={`Unit resource ${index + 1}`} className={MINI} value={unit.resource} onChange={(e) => {
                    const resource = e.target.value as UnitResource
                    setUnit(index, { resource, selection: resource === 'ecs' ? 'pool' : 'any' })
                  }}>
                    {(Object.keys(RESOURCE_LABELS) as UnitResource[]).map((r) => <option key={r} value={r}>{RESOURCE_LABELS[r]}</option>)}
                  </select>
                </Field>
                <Field label="Max Pods" hint="Optional cap for this unit.">
                  <input aria-label={`Unit max ${index + 1}`} type="number" min={1} className={MINI} value={unit.max} placeholder="no limit" onChange={(e) => setUnit(index, { max: e.target.value })} />
                </Field>
              </div>
              {unit.resource === 'ecs' && (
                <>
                  <Field label="Nodes">
                    <select aria-label={`Unit node selection ${index + 1}`} className={MINI} value={unit.selection} onChange={(e) => setUnit(index, { selection: e.target.value as UnitSelection })}>
                      <option value="pool">Node pool</option>
                      <option value="label">Node label</option>
                      <option value="any">Any ECS node</option>
                    </select>
                  </Field>
                  {unit.selection === 'pool' && (
                    <Field label="Node pool">
                      <input aria-label={`Unit node pool ${index + 1}`} className={MINI} value={unit.poolId} placeholder="np…" list="gw-hybrid-pools" onChange={(e) => setUnit(index, { poolId: e.target.value })} />
                    </Field>
                  )}
                  {unit.selection === 'label' && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Field label="Label key">
                        <input aria-label={`Unit label key ${index + 1}`} className={MINI} value={unit.key} placeholder="paidtype" onChange={(e) => setUnit(index, { key: e.target.value })} />
                      </Field>
                      <Field label="Label value">
                        <input aria-label={`Unit label value ${index + 1}`} className={MINI} value={unit.value} placeholder="subscription" onChange={(e) => setUnit(index, { value: e.target.value })} />
                      </Field>
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
          <datalist id="gw-hybrid-pools">
            {pools.map((pool) => <option key={pool.id} value={pool.id}>{`${pool.name} · ${pool.count} nodes`}</option>)}
          </datalist>
          {pools.length === 0 && <p className="text-xs text-theme-text-tertiary">Node pools could not be listed, so enter the pool ID manually.</p>}
          <AddButton label="Add unit" onClick={() => set({ units: [...form.units, emptyUnit('ecs')] })} />
        </div>
      </SectionCard>
      <SectionCard title="Overflow policy" hint="When a Pod may try the next unit.">
        <select aria-label="Overflow policy" className={MINI} value={form.overflow} onChange={(e) => set({ overflow: e.target.value as OverflowPolicy })}>
          {OVERFLOW_POLICIES.map((policy) => <option key={policy} value={policy}>{OVERFLOW_LABELS[policy]}</option>)}
        </select>
        {form.overflow === 'TimeoutOrExceedMax' && (
          <TextField id="gw-hybrid-timeout" label="Wait timeout" value={form.timeout} onChange={(timeout) => set({ timeout })} placeholder="1m" hint="How long a Pod waits for this unit before trying the next one." />
        )}
      </SectionCard>
      <SectionCard title="Schedule preview">
        <ol className="space-y-1 text-xs text-theme-text-secondary">
          {form.units.map((unit, index) => (
            <li key={index} className="flex items-center gap-2">
              <span className="w-4 shrink-0 text-theme-text-tertiary">{`${index + 1}.`}</span>
              <code data-no-translate className="rounded border border-theme-border bg-theme-elevated px-1.5 py-0.5 text-theme-text-secondary">{unitSummary(unit)}</code>
            </li>
          ))}
        </ol>
        <p className="text-xs text-theme-text-tertiary">
          {stateful ? 'StatefulSet scales down by Pod ordinal, not by resource unit.' : 'Scale-down removes Pods in reverse order.'}
        </p>
        <p className="text-xs text-theme-text-tertiary">
          ResourcePolicy to write: <code className="ml-1 rounded border border-theme-border bg-theme-elevated px-1.5 py-0.5 text-theme-text-secondary">{form.name.trim() || 'new policy'}</code>
        </p>
      </SectionCard>
    </div>
  </ActionConfirmDialog>
}