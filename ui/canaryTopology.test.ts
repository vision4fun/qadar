// 拓扑灰度标识纯函数测试：注解解析（ALB / nginx 两套前缀）与拓扑 join。
import { describe, expect, it, vi } from 'vitest'
import type { Topology } from '@radar-web/types'

// canaryTopology 经 useCanaryIngresses 引用 api/client，单测只验纯函数，
// 替身掉重模块避免拉入 react-query 全家桶。
vi.mock('@radar-web/api/client', () => ({ useResources: vi.fn() }))

import { parseCanary, withCanaryTopology, type CanaryIngress } from './canaryTopology'

const ALB = 'alb.ingress.kubernetes.io/'
const NGINX = 'nginx.ingress.kubernetes.io/'

function ing(name: string, annotations: Record<string, string>, ns = 'default'): CanaryIngress {
  return { metadata: { name, namespace: ns, annotations } }
}

function topo(): Topology {
  return {
    nodes: [
      { id: 'internet', kind: 'Internet', name: 'Internet', status: 'healthy', data: {} },
      { id: 'ingress/default/nginx-ingress', kind: 'Ingress', name: 'nginx-ingress', status: 'healthy', data: { hostname: 'hubble.163.com' } },
      { id: 'ingress/default/nginx1-canary', kind: 'Ingress', name: 'nginx1-canary', status: 'healthy', data: { hostname: 'hubble.163.com' } },
      { id: 'service/default/nginx-svc', kind: 'Service', name: 'nginx-svc', status: 'healthy', data: {} },
    ],
    edges: [
      { id: 'internet-to-ingress/default/nginx1-canary', source: 'internet', target: 'ingress/default/nginx1-canary', type: 'routes-to' },
      { id: 'canary-to-svc', source: 'ingress/default/nginx1-canary', target: 'service/default/nginx-svc', type: 'routes-to' },
      { id: 'stable-to-svc', source: 'ingress/default/nginx-ingress', target: 'service/default/nginx-svc', type: 'routes-to' },
      { id: 'svc-to-workload', source: 'service/default/nginx-svc', target: 'ingress/default/nginx1-canary', type: 'exposes' },
    ],
  }
}

describe('parseCanary', () => {
  it('非灰度 Ingress 返回 null', () => {
    expect(parseCanary(undefined)).toBeNull()
    expect(parseCanary({})).toBeNull()
    expect(parseCanary({ [`${ALB}canary`]: 'false' })).toBeNull()
    expect(parseCanary({ [`${NGINX}canary-weight`]: '50' })).toBeNull()
  })

  it('ALB 权重灰度：摘要/边标签/明细', () => {
    const info = parseCanary({ [`${ALB}canary`]: 'true', [`${ALB}canary-weight`]: '50', [`${ALB}order`]: '100' })
    expect(info).toEqual({
      summary: 'Weight 50%',
      details: ['Weight: 50%', 'Order: 100'],
      edgeLabel: 'Canary 50%',
    })
  })

  it('nginx 前缀同样识别（截图景观）', () => {
    const info = parseCanary({ [`${NGINX}canary`]: 'true', [`${NGINX}canary-weight`]: '20' })
    expect(info?.summary).toBe('Weight 20%')
    expect(info?.edgeLabel).toBe('Canary 20%')
  })

  it('Header 灰度：带值与不带值', () => {
    const withValue = parseCanary({
      [`${ALB}canary`]: 'true',
      [`${ALB}canary-by-header`]: 'location',
      [`${ALB}canary-by-header-value`]: 'hz',
    })
    expect(withValue?.summary).toBe('Header location:hz')
    expect(withValue?.details).toEqual(['Header: location = hz'])
    expect(withValue?.edgeLabel).toBe('Canary Header')

    const keyOnly = parseCanary({ [`${NGINX}canary`]: 'true', [`${NGINX}canary-by-header`]: 'x-gray' })
    expect(keyOnly?.summary).toBe('Header x-gray')
    expect(keyOnly?.details).toEqual(['Header: x-gray'])
  })

  it('Cookie 灰度', () => {
    const info = parseCanary({ [`${ALB}canary`]: 'true', [`${ALB}canary-by-cookie`]: 'gray' })
    expect(info?.summary).toBe('Cookie gray')
    expect(info?.details).toEqual(['Cookie: gray'])
    expect(info?.edgeLabel).toBe('Canary Cookie')
  })

  it('摘要按生效优先级 Header > Cookie > Weight，明细列出全部', () => {
    const info = parseCanary({
      [`${NGINX}canary`]: 'true',
      [`${NGINX}canary-by-header`]: 'x-gray',
      [`${NGINX}canary-by-cookie`]: 'gray',
      [`${NGINX}canary-weight`]: '10',
    })
    expect(info?.summary).toBe('Header x-gray')
    expect(info?.edgeLabel).toBe('Canary Header')
    expect(info?.details).toEqual(['Header: x-gray', 'Cookie: gray', 'Weight: 10%'])
  })

  it('权重 0 提示不转发；非法权重不计入', () => {
    const zero = parseCanary({ [`${ALB}canary`]: 'true', [`${ALB}canary-weight`]: '0' })
    expect(zero?.summary).toBe('Weight 0%')
    expect(zero?.details).toContain('Weight 0% sends no traffic to the canary')

    const bad = parseCanary({ [`${ALB}canary`]: 'true', [`${ALB}canary-weight`]: 'abc' })
    expect(bad?.summary).toBe('Canary')
    expect(bad?.details).toEqual(['No canary policy set'])
  })

  it('canary=true 但无策略：标识保留并提示配置缺失', () => {
    const info = parseCanary({ [`${ALB}canary`]: 'true' })
    expect(info?.summary).toBe('Canary')
    expect(info?.edgeLabel).toBe('Canary')
    expect(info?.details).toEqual(['No canary policy set'])
  })
})

describe('withCanaryTopology', () => {
  const canary = ing('nginx1-canary', { [`${NGINX}canary`]: 'true', [`${NGINX}canary-weight`]: '50' })

  it('无灰度 Ingress 时原样返回（同一引用）', () => {
    const t = topo()
    expect(withCanaryTopology(t, undefined)).toBe(t)
    expect(withCanaryTopology(t, [])).toBe(t)
    expect(withCanaryTopology(t, [ing('nginx-ingress', {})])).toBe(t)
  })

  it('灰度节点注入 canarySummary/canaryDetails，其余节点不动', () => {
    const t = topo()
    const out = withCanaryTopology(t, [canary])
    const canaryNode = out.nodes.find(n => n.id === 'ingress/default/nginx1-canary')!
    expect(canaryNode.data.canarySummary).toBe('Weight 50%')
    expect(canaryNode.data.canaryDetails).toEqual(['Weight: 50%'])
    expect(canaryNode.data.hostname).toBe('hubble.163.com')
    const stableNode = out.nodes.find(n => n.id === 'ingress/default/nginx-ingress')!
    expect(stableNode).toBe(t.nodes[1])
    expect(out.nodes[0]).toBe(t.nodes[0])
  })

  it('灰度 Ingress 的 routes-to 出边补标签与 hover 明细', () => {
    const out = withCanaryTopology(topo(), [canary])
    const edge = out.edges.find(e => e.id === 'canary-to-svc')!
    expect(edge.label).toBe('Canary 50%')
    expect(edge.labelTitle).toBe('Weight: 50%')
    // internet→ingress 的边源是 internet，不打标签；正式 Ingress 出边也不打。
    expect(out.edges[0].label).toBeUndefined()
    expect(out.edges.find(e => e.id === 'stable-to-svc')!.label).toBeUndefined()
    // 非 routes-to 边（exposes）即使源是灰度节点也不打标签。
    expect(out.edges.find(e => e.id === 'svc-to-workload')!.label).toBeUndefined()
  })

  it('已有 label 的边不覆盖', () => {
    const t = topo()
    t.edges[1] = { ...t.edges[1], label: 'Canary 10%' }
    const out = withCanaryTopology(t, [canary])
    expect(out.edges[1].label).toBe('Canary 10%')
    expect(out.edges[1].labelTitle).toBeUndefined()
  })

  it('跨命名空间同名 Ingress 不串扰', () => {
    const t = topo()
    const out = withCanaryTopology(t, [ing('nginx1-canary', { [`${ALB}canary`]: 'true', [`${ALB}canary-weight`]: '80' }, 'other')])
    expect(out.nodes.every(n => n.data.canarySummary === undefined)).toBe(true)
    expect(out.edges.every(e => e.label === undefined)).toBe(true)
  })
})