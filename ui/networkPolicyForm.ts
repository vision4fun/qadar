// 引导式网络策略的纯函数层：表单模型、ACK 文档场景模板、校验、manifest 构建
// 与存量策略反解。两种策略类型：
//   - 标准 networking.k8s.io/v1 NetworkPolicy（命名空间级）
//   - ACK network.alibabacloud.com/v1beta2 GlobalNetworkPolicy（集群级，
//     Poseidon 组件提供，Terway ≥ 1.9.4 且启用 NetworkPolicy）
// 文档约束落进校验：ipBlock 与选择器同条目互斥（模型按 mode 拆开天然满足）、
// eBPF 下 ipBlock 只匹配集群外地址（提示文案）、GNP 单方向规则 < 20、
// 单规则端口 < 10。radar 零修改。
import { validateRFC1123Label } from '@skyhook-io/k8s-ui/utils/validators'
import type { Kv } from './deploymentForm'

export type PolicyKind = 'NetworkPolicy' | 'GlobalNetworkPolicy'
export const ACK_POLICY_GROUP = 'network.alibabacloud.com'
export const ACK_POLICY_API_VERSION = `${ACK_POLICY_GROUP}/v1beta2`
export const NETPOL_API_VERSION = 'networking.k8s.io/v1'

/** 选择器型来源/目的地的命名空间范围：same=策略所在 ns（仅标准 netpol），all=全部，labels=按标签。 */
export type NsScope = 'same' | 'all' | 'labels'
export interface PeerRow {
  mode: 'selector' | 'ip'
  podLabels: Kv[]
  nsScope: NsScope
  nsLabels: Kv[]
  cidr: string
  /** 逗号或空格分隔的排除网段。 */
  except: string
}
export interface PolicyPortRow { protocol: 'TCP' | 'UDP'; port: string }
export interface RuleRow { peers: PeerRow[]; ports: PolicyPortRow[] }
export interface PolicyForm {
  kind: PolicyKind
  name: string
  namespace: string
  /** podSelector: {} —— 选中范围内全部 Pod。 */
  podAll: boolean
  podLabels: Kv[]
  /** GNP 顶层 namespaceSelector：all=null（默认全集群），labels=按标签。 */
  nsScope: 'all' | 'labels'
  nsLabels: Kv[]
  ingressOn: boolean
  egressOn: boolean
  ingress: RuleRow[]
  egress: RuleRow[]
}

export const kvFrom = (map: Record<string, string> | undefined): Kv[] =>
  Object.entries(map ?? {}).map(([key, value]) => ({ key, value }))
export const kvMap = (rows: Kv[]): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const row of rows) if (row.key.trim()) out[row.key.trim()] = row.value
  return out
}

export const newPeer = (patch: Partial<PeerRow> = {}): PeerRow => ({
  mode: 'selector', podLabels: [], nsScope: 'same', nsLabels: [], cidr: '', except: '', ...patch,
})
export const newPort = (patch: Partial<PolicyPortRow> = {}): PolicyPortRow => ({ protocol: 'TCP', port: '', ...patch })
export const newRule = (patch: Partial<RuleRow> = {}): RuleRow => ({ peers: [newPeer()], ports: [], ...patch })

export function emptyForm(kind: PolicyKind, namespace: string, podLabels: Record<string, string> = {}): PolicyForm {
  const rows = kvFrom(podLabels)
  return {
    kind, name: '', namespace,
    podAll: rows.length === 0, podLabels: rows,
    nsScope: 'all', nsLabels: [],
    ingressOn: true, egressOn: false,
    ingress: [newRule()], egress: [],
  }
}

/** 放行 kube-system/kube-dns 的 DNS 规则（UDP+TCP 53），egress 收紧时必备。 */
export const dnsRule = (): RuleRow => newRule({
  peers: [newPeer({
    nsScope: 'labels',
    nsLabels: [{ key: 'kubernetes.io/metadata.name', value: 'kube-system' }],
    podLabels: [{ key: 'k8s-app', value: 'kube-dns' }],
  })],
  ports: [newPort({ protocol: 'UDP', port: '53' }), newPort({ protocol: 'TCP', port: '53' })],
})

export interface PolicyTemplate {
  id: string
  label: string
  description: string
  apply: (form: PolicyForm) => PolicyForm
}

// ACK 文档《在ACK集群使用网络策略》四个场景 + GNP 文档的拒绝全部/放行 DNS。
// 模板只改方向与规则，保留名称/命名空间/作用对象（podSelector）。
export const POLICY_TEMPLATES: PolicyTemplate[] = [
  {
    id: 'allow-label',
    label: 'Only labeled apps',
    description: 'Allow ingress only from Pods with a specific label; everything else is denied.',
    apply: (f) => ({
      ...f, ingressOn: true, egressOn: false, egress: [],
      ingress: [newRule({ peers: [newPeer({ podLabels: [{ key: 'access', value: 'true' }] })] })],
    }),
  },
  {
    id: 'public-ingress',
    label: 'Public source allowlist',
    description: 'Allow ingress from your CIDR plus the SLB health-check range 100.64.0.0/10.',
    apply: (f) => ({
      ...f, ingressOn: true, egressOn: false, egress: [],
      ingress: [newRule({ peers: [
        newPeer({ mode: 'ip', cidr: '' }),
        newPeer({ mode: 'ip', cidr: '100.64.0.0/10' }),
      ] })],
    }),
  },
  {
    id: 'egress-allowlist',
    label: 'Egress allowlist + DNS',
    description: 'Allow egress only to the CIDRs you list; DNS stays reachable.',
    apply: (f) => ({
      ...f, ingressOn: false, ingress: [], egressOn: true,
      egress: [newRule({ peers: [newPeer({ mode: 'ip', cidr: '' })] }), dnsRule()],
    }),
  },
  {
    id: 'deny-public-egress',
    label: 'Deny public egress',
    description: 'Keep ingress open; egress only to the private ranges 10/8, 172.16/12, 192.168/16 and DNS.',
    apply: (f) => ({
      ...f, ingressOn: true, egressOn: true,
      ingress: [newRule({ peers: [newPeer({ mode: 'ip', cidr: '0.0.0.0/0' })] })],
      egress: [newRule({ peers: [
        newPeer({ mode: 'ip', cidr: '10.0.0.0/8' }),
        newPeer({ mode: 'ip', cidr: '172.16.0.0/12' }),
        newPeer({ mode: 'ip', cidr: '192.168.0.0/16' }),
      ] }), dnsRule()],
    }),
  },
  {
    id: 'deny-all',
    label: 'Deny all traffic',
    description: 'Deny every ingress and egress connection for the selected Pods.',
    apply: (f) => ({ ...f, ingressOn: true, egressOn: true, ingress: [], egress: [] }),
  },
  {
    id: 'allow-dns',
    label: 'Allow DNS only',
    description: 'Allow egress to kube-dns in kube-system; pair with a deny rule to lock egress down.',
    apply: (f) => ({ ...f, ingressOn: false, ingress: [], egressOn: true, egress: [dnsRule()] }),
  },
]

export function isCIDR(value: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value.trim())
  if (!m) return false
  return m.slice(1, 5).every((octet) => Number(octet) <= 255) && Number(m[5]) <= 32
}

export const exceptList = (raw: string): string[] => raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)

function kvIssue(rows: Kv[], what: string): string | undefined {
  for (const row of rows) {
    if (!row.key.trim() && row.value.trim()) return `Every ${what} needs a key.`
    if (row.key.trim() && !validateRFC1123Label(row.key.trim()).valid && !row.key.trim().includes('/')) {
      return `${what} key "${row.key.trim()}" is not a valid label key.`
    }
  }
  return undefined
}

function peerIssue(peer: PeerRow, label: string, kind: PolicyKind): string | undefined {
  if (peer.mode === 'ip') {
    if (!peer.cidr.trim()) return `${label}: enter the CIDR range.`
    if (!isCIDR(peer.cidr)) return `${label}: "${peer.cidr.trim()}" is not a valid CIDR.`
    for (const ex of exceptList(peer.except)) {
      if (!isCIDR(ex)) return `${label}: except "${ex}" is not a valid CIDR.`
    }
    return undefined
  }
  if (peer.nsScope === 'same' && kind === 'GlobalNetworkPolicy') return `${label}: a cluster-wide policy has no "same namespace" scope.`
  if (peer.nsScope === 'labels' && Object.keys(kvMap(peer.nsLabels)).length === 0) return `${label}: add namespace labels or pick another namespace scope.`
  if (peer.nsScope === 'same' && Object.keys(kvMap(peer.podLabels)).length === 0) return `${label}: add Pod labels, or widen the namespace scope.`
  return kvIssue(peer.podLabels, 'Pod label') ?? kvIssue(peer.nsLabels, 'namespace label')
}

function ruleIssue(rule: RuleRow, label: string, kind: PolicyKind): string | undefined {
  if (rule.peers.length === 0) return `${label}: add at least one source/destination, or remove the rule.`
  for (let i = 0; i < rule.peers.length; i++) {
    const issue = peerIssue(rule.peers[i], `${label} entry ${i + 1}`, kind)
    if (issue) return issue
  }
  if (kind === 'GlobalNetworkPolicy' && rule.ports.length >= 10) return `${label}: ACK allows fewer than 10 ports per rule.`
  for (let i = 0; i < rule.ports.length; i++) {
    const port = rule.ports[i].port.trim()
    if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
      return `${label} port ${i + 1}: enter a number between 1 and 65535, or leave it empty for all ports.`
    }
  }
  return undefined
}

export function policyFormIssue(form: PolicyForm): string | undefined {
  const name = form.name.trim()
  if (!name) return 'Enter a name for the policy.'
  const nameCheck = validateRFC1123Label(name)
  if (!nameCheck.valid) return nameCheck.error
  if (form.kind === 'NetworkPolicy' && !form.namespace.trim()) return 'Pick a namespace for the NetworkPolicy.'
  if (!form.ingressOn && !form.egressOn) return 'Enable at least one direction (Ingress or Egress).'
  if (!form.podAll && Object.keys(kvMap(form.podLabels)).length === 0) return 'Add Pod labels, or select all Pods.'
  const podIssue = kvIssue(form.podLabels, 'Pod label')
  if (podIssue) return podIssue
  if (form.kind === 'GlobalNetworkPolicy') {
    if (form.nsScope === 'labels' && Object.keys(kvMap(form.nsLabels)).length === 0) return 'Add namespace labels, or apply to all namespaces.'
    const nsIssue = kvIssue(form.nsLabels, 'namespace label')
    if (nsIssue) return nsIssue
    if (form.ingress.length >= 20 || form.egress.length >= 20) return 'ACK allows fewer than 20 ingress/egress rules per GlobalNetworkPolicy.'
  }
  if (form.ingressOn) {
    for (let i = 0; i < form.ingress.length; i++) {
      const issue = ruleIssue(form.ingress[i], `Ingress rule ${i + 1}`, form.kind)
      if (issue) return issue
    }
  }
  if (form.egressOn) {
    for (let i = 0; i < form.egress.length; i++) {
      const issue = ruleIssue(form.egress[i], `Egress rule ${i + 1}`, form.kind)
      if (issue) return issue
    }
  }
  return undefined
}

function buildPeer(peer: PeerRow): Record<string, unknown> {
  if (peer.mode === 'ip') {
    const except = exceptList(peer.except)
    return { ipBlock: { cidr: peer.cidr.trim(), ...(except.length ? { except } : {}) } }
  }
  const out: Record<string, unknown> = {}
  const pod = kvMap(peer.podLabels)
  const ns = kvMap(peer.nsLabels)
  if (Object.keys(pod).length) out.podSelector = { matchLabels: pod }
  if (peer.nsScope === 'all') out.namespaceSelector = {}
  else if (peer.nsScope === 'labels') out.namespaceSelector = { matchLabels: ns }
  return out
}

function buildRule(rule: RuleRow, direction: 'from' | 'to'): Record<string, unknown> {
  const ports = rule.ports.map((p) => ({
    protocol: p.protocol,
    ...(p.port.trim() ? { port: Number(p.port.trim()) } : {}),
  }))
  return { [direction]: rule.peers.map(buildPeer), ...(ports.length ? { ports } : {}) }
}

export function buildPolicy(form: PolicyForm): Record<string, unknown> {
  const podSelector = form.podAll ? {} : { matchLabels: kvMap(form.podLabels) }
  const policyTypes = [
    ...(form.ingressOn ? ['Ingress'] : []),
    ...(form.egressOn ? ['Egress'] : []),
  ]
  const spec: Record<string, unknown> = { podSelector, policyTypes }
  if (form.kind === 'GlobalNetworkPolicy') {
    spec.namespaceSelector = form.nsScope === 'all' ? null : { matchLabels: kvMap(form.nsLabels) }
  }
  if (form.ingressOn) spec.ingress = form.ingress.map((r) => buildRule(r, 'from'))
  if (form.egressOn) spec.egress = form.egress.map((r) => buildRule(r, 'to'))
  return {
    apiVersion: form.kind === 'GlobalNetworkPolicy' ? ACK_POLICY_API_VERSION : NETPOL_API_VERSION,
    kind: form.kind,
    metadata: {
      name: form.name.trim(),
      ...(form.kind === 'NetworkPolicy' ? { namespace: form.namespace.trim() } : {}),
    },
    spec,
  }
}

/** matchLabels-only selector → rows; anything else (matchExpressions…) is not modelable. */
function selectorRows(sel: any): Kv[] | null {
  if (sel == null) return []
  if (sel.matchExpressions) return null
  return kvFrom(sel.matchLabels)
}

function parsePeer(entry: any): PeerRow | null {
  if (!entry || typeof entry !== 'object') return null
  const keys = Object.keys(entry)
  if (keys.some((k) => !['ipBlock', 'podSelector', 'namespaceSelector'].includes(k))) return null
  if (entry.ipBlock) {
    if (keys.length !== 1 || typeof entry.ipBlock.cidr !== 'string') return null
    return newPeer({ mode: 'ip', cidr: entry.ipBlock.cidr, except: (entry.ipBlock.except ?? []).join(', ') })
  }
  if (keys.length === 0) return null // {} = allow-all peer, not modelable
  const pod = selectorRows(entry.podSelector)
  if (pod === null) return null
  let nsScope: NsScope = 'same'
  let nsLabels: Kv[] = []
  if ('namespaceSelector' in entry) {
    const ns = entry.namespaceSelector
    if (ns && ns.matchExpressions) return null
    if (ns && ns.matchLabels && Object.keys(ns.matchLabels).length) {
      nsScope = 'labels'
      nsLabels = kvFrom(ns.matchLabels)
    } else {
      nsScope = 'all'
    }
  }
  // podSelector: {} 无法用标签行忠实表达。
  if ('podSelector' in entry && Object.keys(entry.podSelector ?? {}).length === 0) return null
  return newPeer({ podLabels: pod, nsScope, nsLabels })
}

function parseRule(rule: any, direction: 'from' | 'to'): RuleRow | null {
  const entries = rule?.[direction]
  if (!Array.isArray(entries) || entries.length === 0) return null
  const peers: PeerRow[] = []
  for (const entry of entries) {
    const peer = parsePeer(entry)
    if (!peer) return null
    peers.push(peer)
  }
  const ports: PolicyPortRow[] = []
  for (const p of rule.ports ?? []) {
    if (p.port != null && typeof p.port !== 'number') return null // named port
    ports.push(newPort({ protocol: p.protocol === 'UDP' ? 'UDP' : 'TCP', port: p.port != null ? String(p.port) : '' }))
  }
  return { peers, ports }
}

/** 存量策略 → 表单；无法忠实建模（matchExpressions、命名端口、allow-all 条目）时返回 null。 */
export function formFromPolicy(obj: any): PolicyForm | null {
  const kind: PolicyKind | null =
    obj?.kind === 'NetworkPolicy' && obj?.apiVersion === NETPOL_API_VERSION ? 'NetworkPolicy'
      : obj?.kind === 'GlobalNetworkPolicy' && obj?.apiVersion === ACK_POLICY_API_VERSION ? 'GlobalNetworkPolicy'
        : null
  if (!kind) return null
  const spec = obj.spec ?? {}
  const podSel = spec.podSelector
  if (podSel?.matchExpressions) return null
  const podLabels = kvFrom(podSel?.matchLabels)
  let nsScope: 'all' | 'labels' = 'all'
  let nsLabels: Kv[] = []
  if (kind === 'GlobalNetworkPolicy' && spec.namespaceSelector) {
    if (spec.namespaceSelector.matchExpressions) return null
    const rows = kvFrom(spec.namespaceSelector.matchLabels)
    if (rows.length) { nsScope = 'labels'; nsLabels = rows }
  }
  const types: string[] = spec.policyTypes ?? (spec.egress ? ['Ingress', 'Egress'] : ['Ingress'])
  const ingressOn = types.includes('Ingress')
  const egressOn = types.includes('Egress')
  const ingress: RuleRow[] = []
  const egress: RuleRow[] = []
  for (const r of spec.ingress ?? []) {
    const rule = parseRule(r, 'from')
    if (!rule) return null
    ingress.push(rule)
  }
  for (const r of spec.egress ?? []) {
    const rule = parseRule(r, 'to')
    if (!rule) return null
    egress.push(rule)
  }
  return {
    kind, name: obj.metadata?.name ?? '', namespace: obj.metadata?.namespace ?? '',
    podAll: podLabels.length === 0, podLabels,
    nsScope, nsLabels, ingressOn, egressOn, ingress, egress,
  }
}

/** 选中该工作负载 Pod 的存量 NetworkPolicy（podSelector 标签全命中）；podSelector:{} 的命名空间级策略不自动认领。 */
export function matchWorkloadPolicy(policies: any[], podLabels: Record<string, string>): any {
  return (policies ?? []).find((p: any) => {
    const sel = p?.spec?.podSelector?.matchLabels
    return sel && Object.keys(sel).length > 0 && Object.entries(sel).every(([k, v]) => podLabels[k] === v)
  })
}