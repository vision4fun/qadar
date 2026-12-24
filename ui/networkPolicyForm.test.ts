// 引导式网络策略纯函数层：构建/校验/模板/反解 round-trip 与存量认领。
import { describe, expect, it } from 'vitest'
import yaml from 'yaml'
import {
  ACK_POLICY_API_VERSION, POLICY_TEMPLATES, buildPolicy, dnsRule, emptyForm,
  formFromPolicy, isCIDR, matchWorkloadPolicy, newPeer, newPort, newRule, policyFormIssue,
  type PolicyForm,
} from './networkPolicyForm'

// emptyForm 的默认规则是空 peer（有意不完整，向导里拦截审查）；测试基线补一个合法 peer。
const base = (patch: Partial<PolicyForm> = {}): PolicyForm => ({
  ...emptyForm('NetworkPolicy', 'prod', { app: 'nginx' }),
  name: 'access-nginx',
  ingress: [newRule({ peers: [newPeer({ podLabels: [{ key: 'access', value: 'true' }] })] })],
  ...patch,
})

describe('buildPolicy', () => {
  it('标准 NetworkPolicy：命名空间级 metadata 与 podSelector/policyTypes', () => {
    const obj = buildPolicy(base()) as any
    expect(obj.apiVersion).toBe('networking.k8s.io/v1')
    expect(obj.kind).toBe('NetworkPolicy')
    expect(obj.metadata).toEqual({ name: 'access-nginx', namespace: 'prod' })
    expect(obj.spec.podSelector).toEqual({ matchLabels: { app: 'nginx' } })
    expect(obj.spec.policyTypes).toEqual(['Ingress'])
    expect(obj.spec.egress).toBeUndefined()
  })

  it('podAll → podSelector:{}；GNP 全集群 → namespaceSelector:null 且无 namespace', () => {
    const obj = buildPolicy(base({ kind: 'GlobalNetworkPolicy', podAll: true })) as any
    expect(obj.apiVersion).toBe(ACK_POLICY_API_VERSION)
    expect(obj.metadata).toEqual({ name: 'access-nginx' })
    expect(obj.spec.podSelector).toEqual({})
    expect(obj.spec.namespaceSelector).toBeNull()
  })

  it('GNP 按标签选命名空间 → namespaceSelector.matchLabels', () => {
    const obj = buildPolicy(base({
      kind: 'GlobalNetworkPolicy', nsScope: 'labels',
      nsLabels: [{ key: 'team', value: 'shop' }],
    })) as any
    expect(obj.spec.namespaceSelector).toEqual({ matchLabels: { team: 'shop' } })
  })

  it('选择器型 peer：podSelector 与 namespaceSelector 同条目 AND；all → {}', () => {
    const form = base({
      ingress: [newRule({ peers: [newPeer({
        podLabels: [{ key: 'access', value: 'true' }],
        nsScope: 'labels', nsLabels: [{ key: 'team', value: 'shop' }],
      })] })],
    })
    const obj = buildPolicy(form) as any
    expect(obj.spec.ingress[0].from).toEqual([
      { podSelector: { matchLabels: { access: 'true' } }, namespaceSelector: { matchLabels: { team: 'shop' } } },
    ])
    const all = buildPolicy(base({ ingress: [newRule({ peers: [newPeer({ nsScope: 'all' })] })] })) as any
    expect(all.spec.ingress[0].from).toEqual([{ namespaceSelector: {} }])
  })

  it('ipBlock peer：cidr + except 列表；空 port 省略 port 字段', () => {
    const form = base({
      ingress: [newRule({
        peers: [newPeer({ mode: 'ip', cidr: '10.0.0.0/8', except: '10.1.0.0/16, 10.2.0.0/16' })],
        ports: [newPort({ port: '' }), newPort({ protocol: 'UDP', port: '53' })],
      })],
    })
    const obj = buildPolicy(form) as any
    expect(obj.spec.ingress[0].from).toEqual([{ ipBlock: { cidr: '10.0.0.0/8', except: ['10.1.0.0/16', '10.2.0.0/16'] } }])
    expect(obj.spec.ingress[0].ports).toEqual([{ protocol: 'TCP' }, { protocol: 'UDP', port: 53 }])
  })

  it('方向启用但无规则 → 空数组（deny-all 语义）', () => {
    const obj = buildPolicy(base({ ingressOn: true, egressOn: true, ingress: [], egress: [] })) as any
    expect(obj.spec.policyTypes).toEqual(['Ingress', 'Egress'])
    expect(obj.spec.ingress).toEqual([])
    expect(obj.spec.egress).toEqual([])
  })
})

describe('policyFormIssue', () => {
  it('合法表单无 issue', () => {
    expect(policyFormIssue(base())).toBeUndefined()
  })

  it('名称/命名空间/方向/作用对象必填', () => {
    expect(policyFormIssue(base({ name: '' }))).toMatch(/name/)
    expect(policyFormIssue(base({ name: 'Bad_Name' }))).toBeTruthy()
    expect(policyFormIssue(base({ namespace: '' }))).toMatch(/namespace/)
    expect(policyFormIssue(base({ ingressOn: false, egressOn: false }))).toMatch(/direction/)
    expect(policyFormIssue(base({ podAll: false, podLabels: [] }))).toMatch(/Pod labels/)
  })

  it('ipBlock：CIDR 必填且格式校验，except 同样校验', () => {
    const form = base({ ingress: [newRule({ peers: [newPeer({ mode: 'ip', cidr: '' })] })] })
    expect(policyFormIssue(form)).toMatch(/enter the CIDR range/)
    expect(policyFormIssue(base({ ingress: [newRule({ peers: [newPeer({ mode: 'ip', cidr: '999.0.0.0/8' })] })] }))).toMatch(/not a valid CIDR/)
    expect(policyFormIssue(base({ ingress: [newRule({ peers: [newPeer({ mode: 'ip', cidr: '10.0.0.0/8', except: 'bad' })] })] }))).toMatch(/except/)
  })

  it('选择器 peer：same 档必须有 Pod 标签；labels 档必须有命名空间标签', () => {
    expect(policyFormIssue(base({ ingress: [newRule({ peers: [newPeer()] })] }))).toMatch(/add Pod labels/)
    expect(policyFormIssue(base({ ingress: [newRule({ peers: [newPeer({ nsScope: 'labels' })] })] }))).toMatch(/namespace labels/)
  })

  it('端口：留空合法，越界/非数字拦截', () => {
    const withPorts = (ports: ReturnType<typeof newPort>[]) =>
      base({ ingress: [newRule({ peers: [newPeer({ nsScope: 'all' })], ports })] })
    expect(policyFormIssue(withPorts([newPort({ port: '0' })]))).toMatch(/1 and 65535/)
    expect(policyFormIssue(withPorts([newPort({ port: '70000' })]))).toMatch(/1 and 65535/)
    expect(policyFormIssue(withPorts([newPort({ port: 'http' })]))).toMatch(/1 and 65535/)
    expect(policyFormIssue(withPorts([newPort({ port: '' })]))).toBeUndefined()
  })

  it('GNP 限额：单方向 ≥20 规则、单规则 ≥10 端口拦截；same 档不允许', () => {
    const gnp = base({ kind: 'GlobalNetworkPolicy' })
    const manyRules = { ...gnp, ingress: Array.from({ length: 20 }, () => newRule({ peers: [newPeer({ nsScope: 'all' })] })) }
    expect(policyFormIssue(manyRules)).toMatch(/fewer than 20/)
    const manyPorts = { ...gnp, ingress: [newRule({ peers: [newPeer({ nsScope: 'all' })], ports: Array.from({ length: 10 }, () => newPort({ port: '80' })) })] }
    expect(policyFormIssue(manyPorts)).toMatch(/fewer than 10 ports/)
    expect(policyFormIssue({ ...gnp, ingress: [newRule({ peers: [newPeer({ nsScope: 'same', podLabels: [{ key: 'a', value: 'b' }] })] })] })).toMatch(/same namespace/)
    expect(policyFormIssue({ ...gnp, nsScope: 'labels', nsLabels: [] })).toMatch(/namespace labels/)
  })

  it('规则无 peer 拦截；标签键校验', () => {
    expect(policyFormIssue(base({ ingress: [newRule({ peers: [] })] }))).toMatch(/at least one source/)
    expect(policyFormIssue(base({ podLabels: [{ key: 'Bad Key', value: 'x' }] }))).toMatch(/not a valid label key/)
  })
})

describe('场景模板', () => {
  it('六个模板均可构建出合法 YAML（公网/出站白名单的空 CIDR 除外）', () => {
    for (const t of POLICY_TEMPLATES) {
      const form = t.apply(base())
      if (t.id === 'public-ingress' || t.id === 'egress-allowlist') {
        expect(policyFormIssue(form)).toMatch(/CIDR/) // 留给用户填的网段
        continue
      }
      expect(policyFormIssue(form), t.id).toBeUndefined()
      expect(() => yaml.stringify(buildPolicy(form))).not.toThrow()
    }
  })

  it('deny-public-egress：内网三段 + DNS，入站全放行', () => {
    const form = POLICY_TEMPLATES.find((t) => t.id === 'deny-public-egress')!.apply(base())
    const obj = buildPolicy(form) as any
    expect(obj.spec.ingress[0].from).toEqual([{ ipBlock: { cidr: '0.0.0.0/0' } }])
    expect(obj.spec.egress[0].to.map((p: any) => p.ipBlock.cidr)).toEqual(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'])
    expect(obj.spec.egress[1].ports).toEqual([{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }])
  })

  it('模板保留名称/命名空间/作用对象', () => {
    const form = POLICY_TEMPLATES.find((t) => t.id === 'deny-all')!.apply(base())
    expect(form.name).toBe('access-nginx')
    expect(form.namespace).toBe('prod')
    expect(form.podLabels).toEqual([{ key: 'app', value: 'nginx' }])
  })

  it('dnsRule 指向 kube-system/kube-dns', () => {
    const obj = buildPolicy(base({ ingressOn: false, egressOn: true, ingress: [], egress: [dnsRule()] })) as any
    expect(obj.spec.egress[0].to).toEqual([{
      podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
      namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
    }])
  })
})

describe('formFromPolicy round-trip', () => {
  it('标准策略与 GNP 构建产物反解后再构建一致', () => {
    for (const kind of ['NetworkPolicy', 'GlobalNetworkPolicy'] as const) {
      const form = base({
        kind,
        ingressOn: true, egressOn: true,
        ingress: [newRule({
          peers: [
            newPeer({ podLabels: [{ key: 'access', value: 'true' }], nsScope: kind === 'GlobalNetworkPolicy' ? 'all' : 'same' }),
            newPeer({ mode: 'ip', cidr: '100.64.0.0/10', except: '100.128.0.0/16' }),
          ],
          ports: [newPort({ port: '80' })],
        })],
        egress: [dnsRule()],
      })
      const obj = buildPolicy(form)
      const parsed = formFromPolicy(obj)
      expect(parsed, kind).not.toBeNull()
      expect(buildPolicy(parsed!)).toEqual(obj)
    }
  })

  it('deny-all 与 podAll 反解', () => {
    const form = base({ podAll: true, ingressOn: true, egressOn: true, ingress: [], egress: [] })
    const parsed = formFromPolicy(buildPolicy(form))!
    expect(parsed.podAll).toBe(true)
    expect(parsed.ingress).toEqual([])
    expect(parsed.egress).toEqual([])
  })

  it('不可建模形态返回 null：matchExpressions/命名端口/allow-all 条目/podSelector:{}', () => {
    const mk = (spec: any) => ({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'x', namespace: 'prod' }, spec })
    expect(formFromPolicy(mk({ podSelector: { matchExpressions: [{ key: 'a', operator: 'In', values: ['b'] }] }, policyTypes: ['Ingress'], ingress: [] }))).toBeNull()
    expect(formFromPolicy(mk({ podSelector: {}, policyTypes: ['Ingress'], ingress: [{ from: [{ podSelector: { matchLabels: { a: 'b' } } }], ports: [{ port: 'http' }] }] }))).toBeNull()
    expect(formFromPolicy(mk({ podSelector: {}, policyTypes: ['Ingress'], ingress: [{ from: [{}] }] }))).toBeNull()
    expect(formFromPolicy(mk({ podSelector: {}, policyTypes: ['Ingress'], ingress: [{ from: [{ podSelector: {} }] }] }))).toBeNull()
    expect(formFromPolicy({ apiVersion: 'projectcalico.org/v3', kind: 'NetworkPolicy', spec: {} })).toBeNull()
  })

  it('policyTypes 缺省时按 K8s 默认推断（恒含 Ingress，有 egress 字段才含 Egress）', () => {
    const obj = { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'x', namespace: 'prod' }, spec: { podSelector: { matchLabels: { a: 'b' } }, ingress: [{ from: [{ namespaceSelector: {} }] }] } }
    const parsed = formFromPolicy(obj)!
    expect(parsed.ingressOn).toBe(true)
    expect(parsed.egressOn).toBe(false)
  })
})

describe('matchWorkloadPolicy 与 isCIDR', () => {
  const labels = { app: 'nginx', tier: 'web' }
  it('podSelector 标签全命中才认领；{} 不认领', () => {
    const hit = { metadata: { name: 'hit' }, spec: { podSelector: { matchLabels: { app: 'nginx' } } } }
    const miss = { metadata: { name: 'miss' }, spec: { podSelector: { matchLabels: { app: 'other' } } } }
    const all = { metadata: { name: 'all' }, spec: { podSelector: {} } }
    expect(matchWorkloadPolicy([miss, all, hit], labels)?.metadata.name).toBe('hit')
    expect(matchWorkloadPolicy([all], labels)).toBeUndefined()
    expect(matchWorkloadPolicy([], labels)).toBeUndefined()
  })
  it('CIDR 校验', () => {
    expect(isCIDR('10.0.0.0/8')).toBe(true)
    expect(isCIDR('0.0.0.0/0')).toBe(true)
    expect(isCIDR('256.0.0.0/8')).toBe(false)
    expect(isCIDR('10.0.0.0/33')).toBe(false)
    expect(isCIDR('10.0.0.0')).toBe(false)
    expect(isCIDR('10.0.0.0/8 ')).toBe(true)
  })
})