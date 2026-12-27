// 引导式网络策略创建（ACK 文档《在ACK集群使用网络策略》《使用ACK GlobalNetworkPolicy》）。
// 两个入口：拓扑工具栏 "Network Policy"（全局向导，自选命名空间/工作负载）与
// 工作负载动作栏 "Set Network Policy"（预填当前负载 Pod 标签，认领存量策略走 apply）。
// 向导 = 场景模板卡 + 可编辑 ingress/egress 规则表；审查复用上游共享
// CreateResourceDialog（服务端 dry-run + 网关生产写保护/审批自动继承）。radar 零修改。
// ACK GlobalNetworkPolicy（network.alibabacloud.com/v1beta2，Poseidon 提供）按
// "常显 + 缺失解释" 决策：CRD 未提供时仍可选，但给安装指引并拦截审查。
import { useState } from 'react'
import { Shield, Minus } from 'lucide-react'
import yaml from 'yaml'
import { ActionConfirmDialog, ConfirmDialog } from '@skyhook-io/k8s-ui'
import { useNamespaces, useResources } from '@radar-web/api/client'
import { useAPIResources } from '@radar-web/api/apiResources'
import { useConnection } from '@radar-web/context/ConnectionContext'
import { CreateResourceDialog } from '@radar-web/components/shared/CreateResourceDialog'
import type { SelectedResource } from '@radar-web/types'
import { AddButton, CheckField, KvEditor, MINI, SectionCard, TextField, updateRow } from './deploymentFields'
import { podTemplate, workloadPodLabels } from './SetServiceAction'
import { useWorkloadTarget } from './workloadTarget'
import {
  ACK_POLICY_GROUP, POLICY_TEMPLATES, buildPolicy, emptyForm, formFromPolicy,
  matchWorkloadPolicy, newPeer, newPort, newRule, policyFormIssue,
  type PeerRow, type PolicyForm, type PolicyKind, type RuleRow,
} from './networkPolicyForm'

const BUTTON = 'flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium btn-brand-muted rounded-lg'

/** 拓扑工具栏入口：全局向导，命名空间与工作负载在弹窗内选择。 */
export function CreateNetworkPolicyAction({ namespaces, onOpenResource }: {
  /** 视图当前命名空间过滤：单选时预填。 */
  namespaces: string[]
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" onClick={() => setOpen(true)} aria-label="Network Policy" className={BUTTON}>
      <Shield className="w-3.5 h-3.5" />
      Network Policy
    </button>
    {open && (
      <NetworkPolicyDialog
        initial={emptyForm('NetworkPolicy', namespaces.length === 1 ? namespaces[0] : '')}
        defaultName=""
        lockNamespace={false}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    )}
  </>
}

/** 工作负载动作栏入口：预填 Pod 标签；认领选中该负载的存量策略走 apply 更新。 */
export function SetNetworkPolicyAction({ data, namespace, name, onOpenResource }: {
  data: any
  namespace: string
  name: string
  onOpenResource?: (resource: SelectedResource) => void
}) {
  const [open, setOpen] = useState(false)
  const { target, viaRollout } = useWorkloadTarget(data, namespace)
  const podLabels = workloadPodLabels(target)
  const eligible = Boolean(podTemplate(target)) && !data?.metadata?.deletionTimestamp && !target?.metadata?.deletionTimestamp
  const netpols = useResources<any>('networkpolicies', namespace, 'networking.k8s.io', { enabled: eligible })
  const existing = eligible ? matchWorkloadPolicy(netpols.data ?? [], podLabels) : undefined
  if (!eligible) return null
  const initial = (existing && formFromPolicy(existing)) || emptyForm('NetworkPolicy', namespace, podLabels)
  return <>
    <button type="button" onClick={() => setOpen(true)} aria-label="Set Network Policy" className={BUTTON}>
      <Shield className="w-3.5 h-3.5" />
      Set Network Policy
    </button>
    {open && (
      <NetworkPolicyDialog
        initial={initial}
        defaultName={existing?.metadata?.name ?? `${target?.metadata?.name ?? name}-netpol`}
        lockNamespace
        viaRollout={viaRollout}
        onClose={() => setOpen(false)}
        onOpenResource={(resource) => { setOpen(false); onOpenResource?.(resource) }}
      />
    )}
  </>
}

function NetworkPolicyDialog({ initial, defaultName, lockNamespace, viaRollout, onClose, onOpenResource }: {
  initial: PolicyForm
  defaultName: string
  lockNamespace: boolean
  viaRollout?: boolean
  onClose: () => void
  onOpenResource: (resource: SelectedResource) => void
}) {
  const { connection } = useConnection()
  const [context] = useState(connection.context)
  const [form, setForm] = useState<PolicyForm>(() => ({ ...initial, name: initial.name || defaultName }))
  const [templateId, setTemplateId] = useState<string | null>(null)
  const [manifest, setManifest] = useState<string | null>(null)
  const [manifestForm, setManifestForm] = useState<PolicyForm | null>(null)
  const [editing, setEditing] = useState(false)
  const [replace, setReplace] = useState(false)
  const contextChanged = context !== connection.context

  const { data: apiResources } = useAPIResources()
  const gnpServed = (apiResources ?? []).some((r: any) => r.group === ACK_POLICY_GROUP && r.name === 'globalnetworkpolicies')
  const isGNP = form.kind === 'GlobalNetworkPolicy'

  // 与拓扑筛选共用可见命名空间，不需要读取集群级 Namespace 对象。
  const nsList = useNamespaces()
  const nsOptions = nsList.isError ? [] : (nsList.data ?? []).map((ns) => ns.name).sort()
  const namespace = lockNamespace || nsOptions.includes(form.namespace) ? form.namespace : ''
  const namespaceStatus = !lockNamespace && !isGNP && nsOptions.length === 0
    ? nsList.isPending ? 'Loading namespaces…'
      : nsList.isError ? 'Could not load namespaces for NetworkPolicy.' : 'No accessible namespaces for NetworkPolicy.'
    : undefined
  const pickWorkloads = !lockNamespace && !isGNP && Boolean(namespace)
  const deployments = useResources<any>('deployments', namespace, 'apps', { enabled: pickWorkloads })
  const statefulsets = useResources<any>('statefulsets', namespace, 'apps', { enabled: pickWorkloads })
  const daemonsets = useResources<any>('daemonsets', namespace, 'apps', { enabled: pickWorkloads })
  const workloadOptions = [
    ...(deployments.data ?? []).map((w: any) => ({ name: w.metadata?.name, kind: 'Deployment', obj: w })),
    ...(statefulsets.data ?? []).map((w: any) => ({ name: w.metadata?.name, kind: 'StatefulSet', obj: w })),
    ...(daemonsets.data ?? []).map((w: any) => ({ name: w.metadata?.name, kind: 'DaemonSet', obj: w })),
  ].filter((w) => w.name)

  // 同名策略认领：可建模 → apply 更新；不可建模 → 拦截，避免表单覆写丢字段。
  const netpols = useResources<any>('networkpolicies', namespace, 'networking.k8s.io', { enabled: !isGNP && Boolean(namespace) })
  const gnps = useResources<any>('globalnetworkpolicies', undefined, ACK_POLICY_GROUP, { enabled: isGNP && gnpServed })
  const collision = ((isGNP ? gnps.data : netpols.data) ?? []).find((p: any) => p?.metadata?.name === form.name.trim() && form.name.trim())
  const existing = collision && formFromPolicy(collision) ? collision : undefined

  const set = (patch: Partial<PolicyForm>) => setForm({ ...form, ...patch })
  const generate = (from: PolicyForm) => yaml.stringify(buildPolicy(from))
  const review = () => {
    if (manifest !== null && manifestForm !== null) {
      if (JSON.stringify(form) === JSON.stringify(manifestForm)) { setEditing(true); return }
      if (manifest !== generate(manifestForm)) { setReplace(true); return }
    }
    setManifest(generate(form))
    setManifestForm(form)
    setEditing(true)
  }

  const switchKind = (kind: PolicyKind) => {
    // 集群级策略没有“同命名空间”语义，切 GNP 时把 same 档放宽为 all。
    const widen = (rules: RuleRow[]) => rules.map((r) => ({
      ...r, peers: r.peers.map((p) => kind === 'GlobalNetworkPolicy' && p.nsScope === 'same' ? { ...p, nsScope: 'all' as const } : p),
    }))
    set({ kind, ingress: widen(form.ingress), egress: widen(form.egress) })
  }
  const applyTemplate = (id: string) => {
    const template = POLICY_TEMPLATES.find((t) => t.id === id)
    if (!template) return
    setForm(template.apply(form))
    setTemplateId(id)
  }
  const referenceWorkload = (value: string) => {
    const hit = workloadOptions.find((w) => `${w.kind}/${w.name}` === value)
    if (!hit) return
    const labels = workloadPodLabels(hit.obj)
    set({ podAll: false, podLabels: Object.entries(labels).map(([key, v]) => ({ key, value: v as string })) })
  }

  const egressNoDns = form.egressOn && form.egress.length > 0 && !form.egress.some((r) =>
    r.ports.length === 0 || r.ports.some((p) => p.port.trim() === '' || p.port.trim() === '53'))
  const clusterWide = isGNP && form.podAll && form.nsScope === 'all'
  const issue = namespaceStatus ?? policyFormIssue({ ...form, namespace })
    ?? (!gnpServed && isGNP ? 'This cluster does not serve the ACK GlobalNetworkPolicy CRD. Install the Poseidon component (0.5.1+) with ACK NetworkPolicy enabled, on Terway 1.9.4+.' : undefined)
    ?? (collision && !existing ? 'A policy with this name exists but uses fields this wizard cannot edit. Pick another name, or edit its YAML directly.' : undefined)

  if (contextChanged) return <ActionConfirmDialog open onClose={onClose} onConfirm={() => {}} title="Network Policy" subject={{ kind: form.kind, namespace: form.namespace, name: form.name || 'new policy' }} context={context || undefined} effect="The Kubernetes context changed." confirmLabel="Review manifest" disabledReason="Close this dialog and start again in the current context." />
  if (replace) return <ConfirmDialog open onClose={() => setReplace(false)} onConfirm={() => { setManifest(generate(form)); setManifestForm(form); setReplace(false); setEditing(true) }} variant="warning" showWarning={false} title="Replace the current manifest?" message="Rebuilding uses your setup choices and discards the edited YAML." confirmLabel="Replace manifest" cancelLabel="Keep editing setup" confirmDisabled={Boolean(issue)} details={issue} />
  if (editing && manifest !== null) return <CreateResourceDialog
    open
    onClose={onClose}
    onBack={(draft) => { setManifest(draft); setEditing(false) }}
    backLabel="Back to setup"
    initialYaml={manifest}
    initialMode={existing ? 'apply' : 'create'}
    lockMode={!existing}
    title={`${existing ? 'Update' : 'Create'} ${form.kind}`}
    onCreated={(created) => onOpenResource({
      kind: isGNP ? 'globalnetworkpolicies' : 'networkpolicies',
      namespace: created.namespace ?? '',
      name: created.name,
      group: isGNP ? ACK_POLICY_GROUP : 'networking.k8s.io',
    })}
  />

  return <ActionConfirmDialog
    open
    onClose={onClose}
    onConfirm={issue ? undefined : review}
    title={`${existing ? 'Update' : 'Create'} ${form.kind}`}
    subject={{ kind: form.kind, namespace: isGNP ? '' : namespace, name: form.name.trim() || 'new policy' }}
    context={context || undefined}
    effect="Build the policy from a scenario or custom rules, then review the exact manifest before anything is written."
    confirmLabel="Review manifest"
    incompleteReason={namespaceStatus ? undefined : issue}
    notes={[
      'ipBlock matches addresses outside the cluster only (Terway eBPF); use Pod/namespace selectors for in-cluster traffic.',
      'A direction enabled with no rules denies all traffic in that direction.',
      ...(egressNoDns ? ['Egress is restricted without a DNS rule — name resolution will fail unless UDP/TCP 53 is allowed.'] : []),
      ...(clusterWide ? ['This GlobalNetworkPolicy applies to every Pod in the cluster.'] : []),
      ...(isGNP ? ['ACK limits: fewer than 20 rules per direction, fewer than 10 ports per rule, fewer than 100 GlobalNetworkPolicies per cluster.'] : []),
      ...(existing ? ['The existing policy is updated with server-side apply.'] : []),
      ...(viaRollout ? ['The Rollout references a Deployment (workloadRef) — this action applies to that Deployment.'] : []),
    ]}
  >
    <div className="space-y-3">
      <div>
        <span className="text-xs font-medium text-theme-text-secondary">Policy type</span>
        <div className="mt-1 flex" role="group" aria-label="Policy type">
          {(['NetworkPolicy', 'GlobalNetworkPolicy'] as const).map((kind, i) => (
            <button
              key={kind}
              type="button"
              aria-pressed={form.kind === kind}
              onClick={() => switchKind(kind)}
              className={`px-3 py-1.5 text-xs border border-theme-border ${i > 0 ? '-ml-px' : ''} ${form.kind === kind ? 'border-accent-text text-accent-text font-medium' : 'text-theme-text-secondary hover:text-theme-text-primary'}`}
            >
              {kind === 'NetworkPolicy' ? 'NetworkPolicy (namespace)' : 'GlobalNetworkPolicy (cluster, ACK)'}
            </button>
          ))}
        </div>
        {isGNP && !gnpServed && (
          <p className="mt-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-300">
            ACK GlobalNetworkPolicy needs the Poseidon component (0.5.1+) with ACK NetworkPolicy enabled, on Terway 1.9.4+ with NetworkPolicy turned on. Ask your cluster administrator to install it from the ACK console (Add-ons → Network).
          </p>
        )}
      </div>

      <TextField id="gw-netpol-name" label="Policy name" value={form.name} onChange={(name) => set({ name })} placeholder={defaultName || 'e.g. access-nginx'} />
      {!isGNP && (lockNamespace ? (
        <p className="text-xs text-theme-text-tertiary">Namespace: <span className="font-mono text-theme-text-secondary">{form.namespace}</span></p>
      ) : (
        <div>
          <label className="block">
            <span className="text-xs font-medium text-theme-text-secondary">Namespace</span>
            <select
              aria-label="Policy namespace"
              aria-describedby={namespaceStatus ? 'gw-netpol-namespace-status' : undefined}
              className={`${MINI} mt-1 disabled:opacity-60`}
              value={namespace}
              disabled={nsOptions.length === 0}
              onChange={(e) => set({ namespace: e.target.value })}
            >
              <option value="">Select a namespace</option>
              {nsOptions.map((ns) => <option data-no-translate key={ns} value={ns}>{ns}</option>)}
            </select>
          </label>
          {namespaceStatus && <p id="gw-netpol-namespace-status" role="status" className="mt-1 text-xs text-theme-text-secondary">{namespaceStatus}</p>}
        </div>
      ))}
      {pickWorkloads && workloadOptions.length > 0 && (
        <label className="block">
          <span className="text-xs font-medium text-theme-text-secondary">Reference workload</span>
          <select aria-label="Reference workload" className={`${MINI} mt-1`} value="" onChange={(e) => referenceWorkload(e.target.value)}>
            <option value="">Pick a workload to fill its Pod labels</option>
            {workloadOptions.map((w) => <option key={`${w.kind}/${w.name}`} value={`${w.kind}/${w.name}`}>{w.name} ({w.kind})</option>)}
          </select>
        </label>
      )}

      <SectionCard title="Applies to" hint="podSelector picks the Pods this policy governs; empty means all Pods in scope.">
        <div className="space-y-2">
          <CheckField label="All Pods in scope" checked={form.podAll} onChange={(podAll) => set({ podAll })} />
          {!form.podAll && <KvEditor rows={form.podLabels} onChange={(podLabels) => set({ podLabels })} what="Pod label" />}
          {isGNP && (
            <>
              <label className="block">
                <span className="text-xs font-medium text-theme-text-secondary">Namespace scope</span>
                <select aria-label="Namespace scope" className={`${MINI} mt-1`} value={form.nsScope} onChange={(e) => set({ nsScope: e.target.value as 'all' | 'labels' })}>
                  <option value="all">All namespaces</option>
                  <option value="labels">Namespaces by label</option>
                </select>
              </label>
              {form.nsScope === 'labels' && <KvEditor rows={form.nsLabels} onChange={(nsLabels) => set({ nsLabels })} what="namespace label" />}
            </>
          )}
        </div>
      </SectionCard>

      <SectionCard title="Start from a scenario" hint="Templates fill the directions and rules below; everything stays editable.">
        <div className="grid gap-2 sm:grid-cols-2">
          {POLICY_TEMPLATES.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-pressed={templateId === t.id}
              onClick={() => applyTemplate(t.id)}
              className={`rounded-lg border px-2.5 py-2 text-left ${templateId === t.id ? 'border-accent-text bg-theme-elevated' : 'border-theme-border hover:border-theme-text-tertiary'}`}
            >
              <span className="block text-xs font-medium text-theme-text-primary">{t.label}</span>
              <span className="mt-0.5 block text-[11px] leading-snug text-theme-text-tertiary">{t.description}</span>
            </button>
          ))}
        </div>
      </SectionCard>

      <div className="flex flex-wrap gap-4">
        <CheckField label="Ingress (incoming)" checked={form.ingressOn} onChange={(ingressOn) => set({ ingressOn })} hint="Enabled with no rules = deny all incoming traffic." />
        <CheckField label="Egress (outgoing)" checked={form.egressOn} onChange={(egressOn) => set({ egressOn })} hint="Enabled with no rules = deny all outgoing traffic. Keep DNS allowed." />
      </div>
      {form.ingressOn && (
        <RulesEditor direction="ingress" rules={form.ingress} kind={form.kind} onChange={(ingress) => set({ ingress })} />
      )}
      {form.egressOn && (
        <RulesEditor direction="egress" rules={form.egress} kind={form.kind} onChange={(egress) => set({ egress })} />
      )}
    </div>
  </ActionConfirmDialog>
}

function RulesEditor({ direction, rules, kind, onChange }: {
  direction: 'ingress' | 'egress'
  rules: RuleRow[]
  kind: PolicyKind
  onChange: (rules: RuleRow[]) => void
}) {
  const peerWord = direction === 'ingress' ? 'source' : 'destination'
  const setRule = (index: number, patch: Partial<RuleRow>) => onChange(updateRow(rules, index, patch))
  return (
    <SectionCard
      title={direction === 'ingress' ? 'Ingress rules' : 'Egress rules'}
      hint={direction === 'ingress' ? 'Each rule allows traffic from its sources on its ports.' : 'Each rule allows traffic to its destinations on its ports.'}
    >
      <div className="space-y-2">
        {rules.length === 0 && (
          <p className="text-xs text-amber-300">No rules — all {direction} traffic to the selected Pods is denied.</p>
        )}
        {rules.map((rule, ri) => (
          <div key={ri} className="rounded-lg border border-theme-border p-2.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-theme-text-secondary">Rule {ri + 1}</span>
              <button type="button" aria-label={`Remove ${direction} rule ${ri + 1}`} onClick={() => onChange(rules.filter((_, i) => i !== ri))} className="rounded p-1 text-theme-text-tertiary hover:text-red-400">
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-2">
              {rule.peers.map((peer, pi) => (
                <PeerEditor
                  key={pi}
                  peer={peer}
                  kind={kind}
                  ariaPrefix={`${direction} rule ${ri + 1} ${peerWord} ${pi + 1}`}
                  onChange={(next) => setRule(ri, { peers: updateRow(rule.peers, pi, next) })}
                  onRemove={() => setRule(ri, { peers: rule.peers.filter((_, i) => i !== pi) })}
                />
              ))}
              <AddButton label={`Add ${peerWord}`} onClick={() => setRule(ri, { peers: [...rule.peers, newPeer(kind === 'GlobalNetworkPolicy' ? { nsScope: 'all' } : {})] })} />
            </div>
            <div className="mt-2 space-y-2 border-t border-theme-border pt-2">
              {rule.ports.map((port, pi) => (
                <div key={pi} className="flex items-end gap-2">
                  <div className="grid flex-1 gap-2 sm:grid-cols-2">
                    <select aria-label={`${direction} rule ${ri + 1} protocol ${pi + 1}`} className={MINI} value={port.protocol} onChange={(e) => setRule(ri, { ports: updateRow(rule.ports, pi, { protocol: e.target.value as 'TCP' | 'UDP' }) })}>
                      <option value="TCP">TCP</option>
                      <option value="UDP">UDP</option>
                    </select>
                    <input aria-label={`${direction} rule ${ri + 1} port ${pi + 1}`} className={MINI} value={port.port} placeholder="Port (empty = all)" type="number" min={1} max={65535} onChange={(e) => setRule(ri, { ports: updateRow(rule.ports, pi, { port: e.target.value }) })} />
                  </div>
                  <button type="button" aria-label={`Remove ${direction} rule ${ri + 1} port ${pi + 1}`} onClick={() => setRule(ri, { ports: rule.ports.filter((_, i) => i !== pi) })} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              <AddButton label="Add port" onClick={() => setRule(ri, { ports: [...rule.ports, newPort()] })} />
            </div>
          </div>
        ))}
        <AddButton label={`Add ${direction} rule`} onClick={() => onChange([...rules, newRule({ peers: [newPeer(kind === 'GlobalNetworkPolicy' ? { nsScope: 'all' } : {})] })])} />
      </div>
    </SectionCard>
  )
}

function PeerEditor({ peer, kind, ariaPrefix, onChange, onRemove }: {
  peer: PeerRow
  kind: PolicyKind
  ariaPrefix: string
  onChange: (next: PeerRow) => void
  onRemove: () => void
}) {
  const nsOptions = kind === 'GlobalNetworkPolicy'
    ? [{ value: 'all', label: 'All namespaces' }, { value: 'labels', label: 'Namespaces by label' }]
    : [{ value: 'same', label: 'Same namespace as the policy' }, { value: 'all', label: 'All namespaces' }, { value: 'labels', label: 'Namespaces by label' }]
  return (
    <div className="rounded-md border border-theme-border bg-theme-base p-2">
      <div className="flex items-end gap-2">
        <div className="grid flex-1 gap-2 sm:grid-cols-2">
          <select aria-label={`${ariaPrefix} type`} className={MINI} value={peer.mode} onChange={(e) => onChange({ ...peer, mode: e.target.value as PeerRow['mode'] })}>
            <option value="selector">Pod / namespace labels</option>
            <option value="ip">IP CIDR (outside cluster)</option>
          </select>
          {peer.mode === 'selector' && (
            <select aria-label={`${ariaPrefix} namespace scope`} className={MINI} value={peer.nsScope} onChange={(e) => onChange({ ...peer, nsScope: e.target.value as PeerRow['nsScope'] })}>
              {nsOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          )}
        </div>
        <button type="button" aria-label={`Remove ${ariaPrefix}`} onClick={onRemove} className="shrink-0 rounded p-1 text-theme-text-tertiary hover:text-red-400">
          <Minus className="h-3.5 w-3.5" />
        </button>
      </div>
      {peer.mode === 'ip' ? (
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <input aria-label={`${ariaPrefix} CIDR`} className={MINI} value={peer.cidr} placeholder="CIDR, e.g. 203.0.113.0/24" onChange={(e) => onChange({ ...peer, cidr: e.target.value })} />
          <input aria-label={`${ariaPrefix} except`} className={MINI} value={peer.except} placeholder="Except CIDRs (comma separated)" onChange={(e) => onChange({ ...peer, except: e.target.value })} />
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          <div>
            <span className="text-[11px] text-theme-text-tertiary">Pod labels</span>
            <KvEditor rows={peer.podLabels} onChange={(podLabels) => onChange({ ...peer, podLabels })} what={`${ariaPrefix} Pod label`} />
          </div>
          {peer.nsScope === 'labels' && (
            <div>
              <span className="text-[11px] text-theme-text-tertiary">Namespace labels</span>
              <KvEditor rows={peer.nsLabels} onChange={(nsLabels) => onChange({ ...peer, nsLabels })} what={`${ariaPrefix} namespace label`} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}