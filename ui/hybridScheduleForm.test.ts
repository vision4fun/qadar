// 混合算力调度纯函数层测试：节点池发现 / 存量预填 / 校验 / 清单构建。
import { describe, expect, it } from 'vitest'
import {
  NODEPOOL_LABEL, buildResourcePolicy, emptyUnit, findWorkloadPolicy, formFromPolicy,
  hybridScheduleIssue, poolOptions, unitsFromForm, type HybridScheduleForm,
} from './hybridScheduleForm'

const node = (name: string, labels: Record<string, string>) => ({ metadata: { name, labels } })

const form = (patch: Partial<HybridScheduleForm> = {}): HybridScheduleForm => ({
  name: 'coffee-hybrid',
  units: [{ ...emptyUnit('ecs'), poolId: 'np-a' }, emptyUnit('eci')],
  overflow: 'LackResourceOrExceedMax',
  timeout: '1m',
  ...patch,
})

const podLabels = { app: 'coffee' }

describe('poolOptions', () => {
  it('aggregates pools by nodepool-id with names and counts, sorted by name', () => {
    const pools = poolOptions([
      node('n1', { [NODEPOOL_LABEL]: 'np-b', 'alibabacloud.com/nodepool-name': 'beta' }),
      node('n2', { [NODEPOOL_LABEL]: 'np-a', 'alibabacloud.com/nodepool-name': 'alpha' }),
      node('n3', { [NODEPOOL_LABEL]: 'np-b' }),
      node('n4', {}),
      node('virtual-kubelet-j', { type: 'virtual-kubelet' }),
    ])
    expect(pools).toEqual([
      { id: 'np-a', name: 'alpha', count: 1 },
      { id: 'np-b', name: 'beta', count: 2 },
    ])
  })

  it('falls back to the pool id when no name label exists', () => {
    expect(poolOptions([node('n1', { [NODEPOOL_LABEL]: 'np-x' })])).toEqual([{ id: 'np-x', name: 'np-x', count: 1 }])
    expect(poolOptions([])).toEqual([])
  })
})

describe('findWorkloadPolicy', () => {
  const policy = (name: string, selector: Record<string, string>) => ({ metadata: { name }, spec: { selector } })

  it('matches a policy whose selector is fully satisfied by the Pod labels', () => {
    const policies = [policy('other', { app: 'tea' }), policy('mine', { app: 'coffee' })]
    expect(findWorkloadPolicy(policies, podLabels)?.metadata?.name).toBe('mine')
  })

  it('ignores empty selectors and partial mismatches', () => {
    expect(findWorkloadPolicy([policy('ns-wide', {})], podLabels)).toBeUndefined()
    expect(findWorkloadPolicy([policy('extra', { app: 'coffee', tier: 'web' })], podLabels)).toBeUndefined()
    expect(findWorkloadPolicy([], podLabels)).toBeUndefined()
  })
})

describe('formFromPolicy', () => {
  it('reads pool / label / any units, max and overflow timeout', () => {
    const parsed = formFromPolicy({
      spec: {
        units: [
          { resource: 'ecs', nodeSelector: { [NODEPOOL_LABEL]: 'np-a' }, max: 4 },
          { resource: 'ecs', nodeSelector: { paidtype: 'subscription' } },
          { resource: 'eci' },
        ],
        whenTryNextUnits: { policy: 'TimeoutOrExceedMax', timeout: '2m' },
      },
    })
    expect(parsed?.overflow).toBe('TimeoutOrExceedMax')
    expect(parsed?.timeout).toBe('2m')
    expect(parsed?.units).toEqual([
      { resource: 'ecs', selection: 'pool', poolId: 'np-a', key: '', value: '', max: '4' },
      { resource: 'ecs', selection: 'label', poolId: '', key: 'paidtype', value: 'subscription', max: '' },
      { resource: 'eci', selection: 'any', poolId: '', key: '', value: '', max: '' },
    ])
  })

  it('defaults overflow when whenTryNextUnits is absent', () => {
    const parsed = formFromPolicy({ spec: { units: [{ resource: 'acs' }] } })
    expect(parsed?.overflow).toBe('LackResourceOrExceedMax')
    expect(parsed?.units[0].selection).toBe('any')
  })

  it('rejects shapes the form cannot express', () => {
    expect(formFromPolicy({ spec: { units: [] } })).toBeUndefined()
    expect(formFromPolicy({ spec: { units: [{ resource: 'elastic' }] } })).toBeUndefined()
    expect(formFromPolicy({ spec: { units: [{ resource: 'ecs', podLabels: { a: 'b' } }] } })).toBeUndefined()
    expect(formFromPolicy({ spec: { units: [{ resource: 'ecs', maxResources: { cpu: '4' } }] } })).toBeUndefined()
    expect(formFromPolicy({ spec: { units: [{ resource: 'ecs', nodeSelector: { a: '1', b: '2' } }] } })).toBeUndefined()
    expect(formFromPolicy({ spec: { units: [{ resource: 'eci', nodeSelector: { a: '1' } }] } })).toBeUndefined()
    expect(formFromPolicy({ spec: { units: [{ resource: 'ecs', max: 0 }] } })).toBeUndefined()
    expect(formFromPolicy({ spec: { units: [{ resource: 'ecs' }], whenTryNextUnits: { policy: 'Unknown' } } })).toBeUndefined()
    expect(formFromPolicy({ spec: { units: [{ resource: 'ecs' }], whenTryNextUnits: { policy: 'TimeoutOrExceedMax', timeout: '1m30s' } } })).toBeUndefined()
  })
})

describe('hybridScheduleIssue', () => {
  it('accepts a well-formed form', () => {
    expect(hybridScheduleIssue(form(), [], undefined, false, podLabels)).toBeUndefined()
  })

  it('requires a valid, non-colliding name', () => {
    expect(hybridScheduleIssue(form({ name: '' }), [], undefined, false, podLabels)).toBe('Enter a name for the ResourcePolicy.')
    expect(hybridScheduleIssue(form({ name: 'Bad_Name' }), [], undefined, false, podLabels)).toBeTruthy()
    const other = { metadata: { name: 'coffee-hybrid' } }
    expect(hybridScheduleIssue(form(), [other], undefined, false, podLabels)).toBe('This name is already used by another ResourcePolicy.')
    // 本次 apply 更新的同名对象不算撞车。
    expect(hybridScheduleIssue(form(), [other], other, false, podLabels)).toBeUndefined()
  })

  it('blocks unsupported existing policies and label-less new workloads', () => {
    expect(hybridScheduleIssue(form(), [], {}, true, podLabels)).toContain('uses features this form cannot express')
    expect(hybridScheduleIssue(form(), [], undefined, false, {})).toBe('The workload Pod template has no labels to select.')
    expect(hybridScheduleIssue(form(), [], { metadata: { name: 'coffee-hybrid' } }, false, {})).toBeUndefined()
  })

  it('validates units and overflow timeout', () => {
    expect(hybridScheduleIssue(form({ units: [] }), [], undefined, false, podLabels)).toBe('Add at least one scheduling unit.')
    expect(hybridScheduleIssue(form({ units: [emptyUnit('ecs')] }), [], undefined, false, podLabels)).toBe('Pick a node pool for unit 1.')
    const labelUnit = { ...emptyUnit('ecs'), selection: 'label' as const }
    expect(hybridScheduleIssue(form({ units: [labelUnit] }), [], undefined, false, podLabels)).toBe('Enter a label key for unit 1.')
    expect(hybridScheduleIssue(form({ units: [{ ...labelUnit, key: 'bad key!' }] }), [], undefined, false, podLabels)).toBe('Unit 1 has an invalid label key.')
    expect(hybridScheduleIssue(form({ units: [{ ...labelUnit, key: 'paidtype' }] }), [], undefined, false, podLabels)).toBeUndefined()
    expect(hybridScheduleIssue(form({ units: [{ ...emptyUnit('eci'), max: '0' }] }), [], undefined, false, podLabels)).toBe('Unit 1 max must be a whole number of at least 1.')
    expect(hybridScheduleIssue(form({ overflow: 'TimeoutOrExceedMax', timeout: 'soon' }), [], undefined, false, podLabels)).toBe('Enter a timeout like 30s, 1m or 2h.')
    expect(hybridScheduleIssue(form({ overflow: 'TimeoutOrExceedMax', timeout: '90s' }), [], undefined, false, podLabels)).toBeUndefined()
  })
})

describe('buildResourcePolicy', () => {
  it('builds a create manifest from the form and Pod labels', () => {
    const out = buildResourcePolicy(form(), 'prod', podLabels, undefined) as any
    expect(out.apiVersion).toBe('scheduling.alibabacloud.com/v1alpha1')
    expect(out.kind).toBe('ResourcePolicy')
    expect(out.metadata).toEqual({ name: 'coffee-hybrid', namespace: 'prod' })
    expect(out.spec.selector).toEqual({ app: 'coffee' })
    expect(out.spec.strategy).toBe('prefer')
    expect(out.spec.units).toEqual([
      { resource: 'ecs', nodeSelector: { [NODEPOOL_LABEL]: 'np-a' } },
      { resource: 'eci' },
    ])
    expect(out.spec.whenTryNextUnits).toBeUndefined()
  })

  it('writes label selectors, max and non-default overflow', () => {
    const out = buildResourcePolicy(form({
      units: [
        { ...emptyUnit('ecs'), selection: 'label', key: 'paidtype', value: 'subscription', max: '4' },
        { ...emptyUnit('ecs'), selection: 'any' },
        { ...emptyUnit('acs'), max: '10' },
      ],
      overflow: 'TimeoutOrExceedMax',
      timeout: '90s',
    }), 'prod', podLabels, undefined) as any
    expect(out.spec.units).toEqual([
      { resource: 'ecs', nodeSelector: { paidtype: 'subscription' }, max: 4 },
      { resource: 'ecs' },
      { resource: 'acs', max: 10 },
    ])
    expect(out.spec.whenTryNextUnits).toEqual({ policy: 'TimeoutOrExceedMax', timeout: '90s' })
    // ExceedMax 不携带 timeout。
    const exceed = buildResourcePolicy(form({ overflow: 'ExceedMax' }), 'prod', podLabels, undefined) as any
    expect(exceed.spec.whenTryNextUnits).toEqual({ policy: 'ExceedMax' })
  })

  it('updates by cloning the live policy, keeping unmodelled fields and stripping server metadata', () => {
    const existing = {
      apiVersion: 'scheduling.alibabacloud.com/v1alpha1', kind: 'ResourcePolicy',
      metadata: { name: 'coffee-hybrid', namespace: 'prod', resourceVersion: '42', uid: 'u', managedFields: [{}], creationTimestamp: 't' },
      spec: {
        selector: { app: 'coffee', tier: 'web' },
        strategy: 'prefer',
        units: [{ resource: 'eci' }],
        preemptPolicy: 'BeforeNextUnit',
        whenTryNextUnits: { policy: 'ExceedMax' },
      },
      status: { phase: 'Ready' },
    }
    const out = buildResourcePolicy(form(), 'prod', podLabels, existing) as any
    expect(out.metadata.resourceVersion).toBeUndefined()
    expect(out.metadata.uid).toBeUndefined()
    expect(out.metadata.managedFields).toBeUndefined()
    expect(out.status).toBeUndefined()
    // selector 与 preemptPolicy 原样保留，units 覆写，默认溢出策略删除字段。
    expect(out.spec.selector).toEqual({ app: 'coffee', tier: 'web' })
    expect(out.spec.preemptPolicy).toBe('BeforeNextUnit')
    expect(out.spec.units).toHaveLength(2)
    expect(out.spec.whenTryNextUnits).toBeUndefined()
    // 源对象不被改写。
    expect(existing.spec.units).toHaveLength(1)
    expect(existing.metadata.resourceVersion).toBe('42')
  })

  it('shares no object references between units (no YAML anchors)', () => {
    const units = unitsFromForm(form({ units: [emptyUnit('eci'), emptyUnit('eci')] }))
    expect(units[0]).not.toBe(units[1])
  })
})