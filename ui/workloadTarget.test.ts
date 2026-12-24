// 动作目标解析层：workloadRef Rollout → 被引用 Deployment；其它对象（含内联
// Rollout）原样透传。useResources 打桩为纯函数后 useWorkloadTarget 亦可直接
// 调用（无真实 React 钩子）。
import { describe, expect, it, vi } from 'vitest'
import { rolloutWorkloadRef, useWorkloadTarget } from './workloadTarget'

const state = vi.hoisted(() => ({ deployments: [] as any[], enabled: [] as boolean[] }))
vi.mock('@radar-web/api/client', () => ({
  useResources: (_kind: string, _ns: string, _group: string, opts?: { enabled?: boolean }) => {
    state.enabled.push(opts?.enabled !== false)
    return { data: state.deployments }
  },
}))

const deployment = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'coffee', namespace: 'prod' } }
const rollout = (ref: any): any => ({
  apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
  metadata: { name: 'coffee-rollout', namespace: 'prod' },
  spec: ref === undefined ? {} : { workloadRef: ref },
})

describe('rolloutWorkloadRef', () => {
  it('only accepts argoproj.io/v1alpha1 Rollouts referencing an apps/v1 Deployment', () => {
    expect(rolloutWorkloadRef(deployment)).toBeUndefined()
    expect(rolloutWorkloadRef(undefined)).toBeUndefined()
    expect(rolloutWorkloadRef({ ...rollout({ kind: 'Deployment', name: 'coffee' }), apiVersion: 'argoproj.io/v1beta1' })).toBeUndefined()
    expect(rolloutWorkloadRef(rollout(undefined))).toBeUndefined()
    expect(rolloutWorkloadRef(rollout({ kind: 'StatefulSet', name: 'coffee' }))).toBeUndefined()
    expect(rolloutWorkloadRef(rollout({ kind: 'Deployment', name: '' }))).toBeUndefined()
    expect(rolloutWorkloadRef(rollout({ apiVersion: 'apps/v1beta1', kind: 'Deployment', name: 'coffee' }))).toBeUndefined()
    expect(rolloutWorkloadRef(rollout({ kind: 'Deployment', name: 'coffee' }))).toEqual({ name: 'coffee' })
    expect(rolloutWorkloadRef(rollout({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' }))).toEqual({ name: 'coffee' })
  })
})

describe('useWorkloadTarget', () => {
  it('passes non-Rollouts and inline Rollouts through, querying deployments only for workloadRef Rollouts', () => {
    state.deployments = []
    state.enabled = []
    expect(useWorkloadTarget(deployment, 'prod')).toEqual({ target: deployment, viaRollout: false })
    expect(state.enabled).toEqual([false])
    const inline = rollout(undefined)
    expect(useWorkloadTarget(inline, 'prod')).toEqual({ target: inline, viaRollout: false })
    expect(state.enabled).toEqual([false, false])
    useWorkloadTarget(rollout({ kind: 'Deployment', name: 'coffee' }), 'prod')
    expect(state.enabled).toEqual([false, false, true])
  })

  it('resolves the referenced Deployment and hides unresolved or foreign-kind matches', () => {
    state.deployments = [deployment]
    expect(useWorkloadTarget(rollout({ kind: 'Deployment', name: 'coffee' }), 'prod')).toEqual({ target: deployment, viaRollout: true })
    expect(useWorkloadTarget(rollout({ kind: 'Deployment', name: 'tea' }), 'prod')).toEqual({ target: undefined, viaRollout: true })
    state.deployments = [{ ...deployment, kind: 'ReplicaSet' }]
    expect(useWorkloadTarget(rollout({ kind: 'Deployment', name: 'coffee' }), 'prod').target).toBeUndefined()
  })
})