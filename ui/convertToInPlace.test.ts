// 原地转换编排单测：API 全部注入替身，now/sleep 用假时钟驱动轮询。
// 核心契约：orphan finalizer → 删 Deployment → 建同名 Rollout → 删引用型；
// 每步幂等（404 跳过 / AlreadyExists 退化 apply），失败不留半截状态。
import yaml from 'yaml'
import { describe, expect, it } from 'vitest'
import { convertToInPlace, type ConvertDeps } from './convertToInPlace'

const deployment: any = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'coffee', namespace: 'prod', uid: 'u0', resourceVersion: '1' },
  spec: {
    replicas: 5,
    selector: { matchLabels: { app: 'coffee' } },
    template: { metadata: { labels: { app: 'coffee' } }, spec: { containers: [{ name: 'coffee', image: 'coffee:v2' }] } },
  },
  status: { readyReplicas: 5 },
}
const referencing: any = {
  apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
  metadata: { name: 'coffee-rollout', namespace: 'prod', uid: 'ur' },
  spec: { replicas: 5, workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' }, strategy: { canary: { steps: [{ setWeight: 25 }, { pause: {} }] } } },
}
const manifest = 'apiVersion: argoproj.io/v1alpha1\nkind: Rollout\nmetadata:\n  name: coffee\n  namespace: prod\n'
const created = [{ kind: 'Rollout', namespace: 'prod', name: 'coffee', created: true }]

// 替身工厂：calls 记录调用序列；state 上的实现可按用例覆写。
// update 默认回显 PUT 的 YAML（uid 不变，同真实服务端），无 uid 时模拟分配；
// remove 默认从 state.deployments 移除对象，list 默认读该列表——模拟删除后
// Deployment 消失（编排会轮询等它消失再建 Rollout）。
function setup() {
  const calls: Array<[string, any]> = []
  const state = {
    deployments: [deployment] as any[],
    update: async (args: any) => {
      const parsed = yaml.parse(args.yaml)
      return { ...parsed, metadata: { ...parsed.metadata, uid: parsed.metadata?.uid ?? 'u1', resourceVersion: '9' } }
    },
    remove: async (args: any): Promise<any> => {
      if (args.kind === 'deployments') state.deployments = state.deployments.filter((d) => d?.metadata?.name !== args.name)
      return {}
    },
    apply: async (_args: any): Promise<any[]> => created,
    list: async (_ns: string): Promise<any[]> => state.deployments,
    clock: 0,
  }
  const deps: ConvertDeps = {
    update: async (args) => { calls.push(['update', args]); return state.update(args) },
    remove: async (args) => { calls.push(['remove', args]); return state.remove(args) },
    apply: async (args) => { calls.push(['apply', args]); return state.apply(args) },
    listDeployments: async (ns) => { calls.push(['list', ns]); return state.list(ns) },
    now: () => state.clock,
    sleep: async (ms) => { state.clock += ms },
  }
  return { calls, state, deps }
}

const kinds = (calls: Array<[string, any]>) => calls.map((c) => c[0])

describe('convertToInPlace', () => {
  it('converts a standalone Deployment: orphan finalizer, delete with uid precondition, create', async () => {
    const { calls, deps } = setup()
    const results = await convertToInPlace(
      { deployment, manifest, reviewedResourceVersions: { 0: '42' }, reviewedContext: 'demo' },
      deps,
    )
    expect(kinds(calls)).toEqual(['update', 'remove', 'list', 'apply'])
    const put = yaml.parse(calls[0][1].yaml)
    expect(put.kind).toBe('Deployment')
    expect(put.metadata.finalizers).toEqual(['orphan'])
    expect(put.status).toBeUndefined()
    expect(calls[0][1]).toMatchObject({ kind: 'deployments', namespace: 'prod', name: 'coffee' })
    // uid 取 PUT 返回的 live 对象，删除带前置条件防误删重建对象。
    expect(calls[1][1]).toEqual({ kind: 'deployments', group: 'apps', namespace: 'prod', name: 'coffee', uid: 'u0' })
    expect(calls.find((c) => c[0] === 'apply')![1]).toEqual({ yaml: manifest, mode: 'create', reviewedResourceVersions: { 0: '42' }, reviewedContext: 'demo' })
    expect(results).toEqual(created)
    // 不改动入参快照。
    expect(deployment.metadata.finalizers).toBeUndefined()
    expect(deployment.status).toBeTruthy()
  })

  it('keeps other finalizers and skips the PUT when orphan is already present', async () => {
    const { calls, deps } = setup()
    await convertToInPlace({ deployment: { ...deployment, metadata: { ...deployment.metadata, finalizers: ['custom'] } }, manifest }, deps)
    expect(yaml.parse(calls[0][1].yaml).metadata.finalizers).toEqual(['custom', 'orphan'])

    const second = setup()
    await convertToInPlace({ deployment: { ...deployment, metadata: { ...deployment.metadata, finalizers: ['orphan'] } }, manifest }, second.deps)
    expect(kinds(second.calls)).toEqual(['remove', 'list', 'apply'])
    expect(second.calls[0][1].uid).toBe('u0')
  })

  it('converts a fully ready referenced Deployment without scaling, then removes the referencing Rollout', async () => {
    const { calls, deps } = setup()
    await convertToInPlace({ deployment, referencing, manifest }, deps)
    expect(kinds(calls)).toEqual(['update', 'remove', 'list', 'apply', 'remove'])
    expect(calls.filter((c) => c[0] === 'remove')[1][1]).toEqual({ kind: 'rollouts', group: 'argoproj.io', namespace: 'prod', name: 'coffee-rollout', uid: 'ur' })
  })

  it('scales the referenced Deployment back to full readiness before converting', async () => {
    const { calls, state, deps } = setup()
    const scaledDown = { ...deployment, spec: { ...deployment.spec, replicas: 1 }, status: { readyReplicas: 1 } }
    state.deployments = [scaledDown]
    let polls = 0
    state.list = async () => {
      // 删除后（列表被 remove 清空）返回空；否则第 3 次轮询才全量就绪。
      if (state.deployments.length === 0) return []
      polls += 1
      return [{ ...scaledDown, metadata: { ...scaledDown.metadata, uid: 'u2' }, spec: { ...scaledDown.spec, replicas: 5 }, status: { readyReplicas: polls >= 3 ? 5 : 2 } }]
    }
    await convertToInPlace({ deployment: scaledDown, referencing, manifest }, deps)
    expect(kinds(calls)).toEqual(['update', 'list', 'list', 'list', 'update', 'remove', 'list', 'apply', 'remove'])
    const scaleUp = yaml.parse(calls[0][1].yaml)
    expect(scaleUp.spec.replicas).toBe(5)
    expect(scaleUp.status).toBeUndefined()
    // finalizer PUT 与删除基于轮询到的最新快照，而非打开对话框时的旧对象。
    expect(yaml.parse(calls[4][1].yaml).metadata.uid).toBe('u2')
    expect(calls[5][1].uid).toBe('u2')
    expect(state.clock).toBe(4000)
  })

  it('waits for the deleted Deployment to disappear before creating the Rollout', async () => {
    const { calls, state, deps } = setup()
    let polls = 0
    state.list = async () => {
      polls += 1
      return polls >= 3 ? [] : [deployment]
    }
    await convertToInPlace({ deployment, manifest }, deps)
    // 删除后轮询到对象消失才 create（RS 已被 orphan，Argo 才会认领）。
    expect(kinds(calls)).toEqual(['update', 'remove', 'list', 'list', 'list', 'apply'])
    expect(state.clock).toBe(4000)
  })

  it('aborts if the deleted Deployment never disappears', async () => {
    const { calls, state, deps } = setup()
    state.list = async () => [deployment]
    await expect(convertToInPlace({ deployment, manifest }, deps))
      .rejects.toThrow('The Deployment was deleted but is still terminating; the Rollout was not created. Wait for it to disappear, then retry.')
    expect(kinds(calls).filter((k) => k === 'apply')).toEqual([])
    expect(kinds(calls).filter((k) => k === 'list')).toHaveLength(61)
  })

  it('aborts before any destructive call when readiness times out', async () => {
    const { calls, state, deps } = setup()
    // 未全量就绪才会进入扩回轮询分支。
    const notReady = { ...deployment, status: { readyReplicas: 2 } }
    state.list = async () => [{ ...deployment, status: { readyReplicas: 2 } }]
    await expect(convertToInPlace({ deployment: notReady, referencing, manifest }, deps))
      .rejects.toThrow('The Deployment did not become fully ready in time; nothing was converted. Try again.')
    expect(kinds(calls).filter((k) => k === 'remove' || k === 'apply')).toEqual([])
    // 120s / 2s = 60 次等待 + 首次与超时当次共 61 次查询。
    expect(kinds(calls).filter((k) => k === 'list')).toHaveLength(61)
  })

  it('rolls back the orphan finalizer when the delete fails', async () => {
    const { calls, state, deps } = setup()
    state.remove = async () => { throw new Error('delete forbidden') }
    await expect(convertToInPlace({ deployment, manifest }, deps)).rejects.toThrow('delete forbidden')
    expect(kinds(calls)).toEqual(['update', 'remove', 'update'])
    const rollback = yaml.parse(calls[2][1].yaml)
    expect(rollback.metadata.finalizers).toEqual([])
    expect(rollback.status).toBeUndefined()
  })

  it('does not roll back when the finalizer PUT itself fails', async () => {
    const { calls, state, deps } = setup()
    state.update = async () => { throw new Error('put forbidden') }
    await expect(convertToInPlace({ deployment, manifest }, deps)).rejects.toThrow('put forbidden')
    expect(kinds(calls)).toEqual(['update'])
  })

  it('continues to create when the Deployment is already gone (404 retry)', async () => {
    const goneOnUpdate = setup()
    goneOnUpdate.state.deployments = []
    goneOnUpdate.state.update = async () => { throw new Error('deployments.apps "coffee" not found') }
    await convertToInPlace({ deployment, manifest }, goneOnUpdate.deps)
    expect(kinds(goneOnUpdate.calls)).toEqual(['update', 'list', 'apply'])

    const goneOnRemove = setup()
    goneOnRemove.state.deployments = []
    goneOnRemove.state.remove = async (args: any) => {
      if (args.kind === 'deployments') throw new Error('404 page not found')
      return {}
    }
    await convertToInPlace({ deployment, manifest }, goneOnRemove.deps)
    expect(kinds(goneOnRemove.calls)).toEqual(['update', 'remove', 'list', 'apply'])
  })

  it('falls back to apply when create hits AlreadyExists, without reviewed preconditions', async () => {
    const { calls, state, deps } = setup()
    let first = true
    state.apply = async (args: any) => {
      if (first) { first = false; throw new Error('rollouts.argoproj.io "coffee" already exists') }
      expect(args.mode).toBe('apply')
      return created
    }
    const results = await convertToInPlace({ deployment, manifest, reviewedResourceVersions: { 0: '42' }, reviewedContext: 'demo' }, deps)
    expect(calls.filter((c) => c[0] === 'apply').map((c) => c[1].mode)).toEqual(['create', 'apply'])
    expect(calls.filter((c) => c[0] === 'apply')[1][1].reviewedResourceVersions).toBeUndefined()
    expect(results).toEqual(created)
  })

  it('rethrows non-AlreadyExists create errors untouched', async () => {
    const { state, deps } = setup()
    state.apply = async () => { throw new Error('quota exceeded') }
    await expect(convertToInPlace({ deployment, manifest }, deps)).rejects.toThrow('quota exceeded')
  })

  it('reports partial success when removing the referencing Rollout fails', async () => {
    const { state, deps } = setup()
    state.remove = async (args: any) => {
      if (args.kind === 'rollouts') throw new Error('forbidden')
      state.deployments = state.deployments.filter((d) => d?.metadata?.name !== args.name)
      return {}
    }
    await expect(convertToInPlace({ deployment, referencing, manifest }, deps)).rejects.toThrow(
      'Converted to an in-place Rollout, but removing the referencing Rollout "coffee-rollout" failed: forbidden. Delete it manually or retry.',
    )
  })

  it('ignores a 404 when the referencing Rollout is already gone', async () => {
    const { state, deps } = setup()
    state.remove = async (args: any) => {
      if (args.kind === 'rollouts') throw new Error('rollouts.argoproj.io "coffee-rollout" not found')
      state.deployments = state.deployments.filter((d) => d?.metadata?.name !== args.name)
      return {}
    }
    expect(await convertToInPlace({ deployment, referencing, manifest }, deps)).toEqual(created)
  })
})

// 零重启路径：提供 listReplicaSets 后启用探针取 hash + 给旧 RS 补标签。
// 替身模拟 Argo：探针 Rollout 建立后出现带 rollouts-pod-template-hash 的 0 副本 RS。
const manifestFull = yaml.stringify({
  apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
  metadata: { name: 'coffee', namespace: 'prod' },
  spec: { replicas: 5, selector: deployment.spec.selector, strategy: { canary: { steps: [{ setWeight: 50 }, { pause: {} }] } }, template: deployment.spec.template },
})
const oldRS: any = {
  // 故意不带 apiVersion/kind：radar 列表 item 常缺 GVK，编排 PUT 前须补齐。
  metadata: { name: 'coffee-abc', namespace: 'prod', labels: { app: 'coffee', 'pod-template-hash': 'abc' } },
  spec: { replicas: 5, template: deployment.spec.template },
}
function setupWithRS() {
  const base = setup()
  const state = Object.assign(base.state, { replicaSets: [] as Array<{ metadata?: { name?: string; [key: string]: unknown }; [key: string]: unknown }> })
  state.replicaSets = [oldRS]
  state.apply = async (args: any) => {
    const parsed = yaml.parse(args.yaml)
    if (parsed?.metadata?.name === 'coffee-hashprobe') {
      state.replicaSets = [...state.replicaSets, {
        apiVersion: 'apps/v1', kind: 'ReplicaSet',
        metadata: { name: 'coffee-hashprobe-h9', namespace: 'prod', labels: { app: 'coffee', 'rollouts-pod-template-hash': 'h9' } },
        spec: { replicas: 0, template: deployment.spec.template },
      }]
    }
    return created
  }
  state.remove = async (args: any) => {
    if (args.kind === 'deployments') state.deployments = state.deployments.filter((d) => d?.metadata?.name !== args.name)
    if (args.kind === 'rollouts' && args.name === 'coffee-hashprobe') state.replicaSets = state.replicaSets.filter((r) => !String(r?.metadata?.name ?? '').startsWith('coffee-hashprobe-'))
    return {}
  }
  const deps: ConvertDeps = { ...base.deps, listReplicaSets: async (ns) => { base.calls.push(['listRs', ns]); return state.replicaSets } }
  return { ...base, state, deps }
}

describe('convertToInPlace zero-restart adoption', () => {
  it('probes the hash before deleting, relabels the live RS, then creates the Rollout', async () => {
    const { calls, state, deps } = setupWithRS()
    await convertToInPlace({ deployment, manifest: manifestFull }, deps)
    const kindsSeq = kinds(calls)
    // 探针 create 在破坏性删除之前；探针 delete 紧随读到 hash。
    expect(kindsSeq[0]).toBe('apply')
    const probe = yaml.parse(calls[0][1].yaml)
    expect(probe.metadata.name).toBe('coffee-hashprobe')
    expect(probe.spec.replicas).toBe(0)
    expect(probe.spec.template).toEqual(deployment.spec.template)
    expect(kindsSeq).toContain('remove')
    // 补标签的 update 在真实 create 之前，且值为探针 hash；列表 item 缺 GVK 时须补齐。
    const relabel = calls.find((c) => c[0] === 'update' && c[1].kind === 'replicasets')!
    expect(relabel[1].name).toBe('coffee-abc')
    const relabelYaml = yaml.parse(relabel[1].yaml)
    expect(relabelYaml.metadata.labels['rollouts-pod-template-hash']).toBe('h9')
    expect(relabelYaml.apiVersion).toBe('apps/v1')
    expect(relabelYaml.kind).toBe('ReplicaSet')
    // 补标签先于破坏性删除：失败时 Deployment 仍完好。
    expect(kindsSeq.indexOf('update')).toBeLessThan(kindsSeq.findIndex((k, i) => k === 'remove' && calls[i][1].kind === 'deployments'))
    expect(kindsSeq.indexOf('update')).toBeLessThan(kindsSeq.lastIndexOf('apply'))
    const realApply = calls.filter((c) => c[0] === 'apply').pop()!
    expect(realApply[1].yaml).toBe(manifestFull)
    // 探针已清理。
    expect(state.replicaSets.some((r: any) => String(r.metadata.name).startsWith('coffee-hashprobe-'))).toBe(false)
  })

  it('skips relabel when the RS already carries the hash (retry idempotence)', async () => {
    const { calls, state, deps } = setupWithRS()
    state.replicaSets = [{ ...oldRS, metadata: { ...oldRS.metadata, labels: { ...oldRS.metadata.labels, 'rollouts-pod-template-hash': 'h9' } } }]
    await convertToInPlace({ deployment, manifest: manifestFull }, deps)
    expect(calls.some((c) => c[0] === 'update' && c[1].kind === 'replicasets')).toBe(false)
  })

  it('aborts safely before any destructive call when the probe never yields a hash', async () => {
    const { calls, state, deps } = setupWithRS()
    state.apply = async () => created // 不产生探针 RS
    await expect(convertToInPlace({ deployment, manifest: manifestFull }, deps))
      .rejects.toThrow('Could not determine the Rollout pod-template hash; nothing was converted. Try again.')
    // Deployment 未被删、未加 finalizer；探针被清理。
    expect(state.deployments).toEqual([deployment])
    expect(calls.some((c) => c[0] === 'update')).toBe(false)
    expect(calls.some((c) => c[0] === 'remove' && c[1].kind === 'deployments')).toBe(false)
    expect(calls.some((c) => c[0] === 'remove' && c[1].name === 'coffee-hashprobe')).toBe(true)
  })
})