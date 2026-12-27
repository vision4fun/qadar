// 反向原地转换编排单测：API 全部注入替身，now/sleep 用假时钟驱动轮询。
// 核心契约：探针取 hash → 补 RS 标签 → orphan finalizer → 删 Rollout → 建同名
// Deployment；每步幂等（404 跳过 / AlreadyExists 退化 apply），失败不留半截状态。
import yaml from 'yaml'
import { describe, expect, it } from 'vitest'
import { buildConvertedDeployment, convertToDeployment, type RevertDeps } from './convertToDeployment'

const rollout: any = {
  apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
  metadata: {
    name: 'coffee', namespace: 'prod', uid: 'u0', resourceVersion: '1',
    labels: { app: 'coffee' },
    annotations: { 'deployment.kubernetes.io/revision': '3', team: 'platform' },
  },
  spec: {
    replicas: 5,
    selector: { matchLabels: { app: 'coffee' } },
    strategy: { canary: { steps: [{ setWeight: 50 }, { pause: {} }] } },
    template: { metadata: { labels: { app: 'coffee' } }, spec: { containers: [{ name: 'coffee', image: 'coffee:v2' }] } },
  },
  status: { phase: 'Healthy' },
}
const manifestFull = yaml.stringify(buildConvertedDeployment(rollout, 'prod'))
const created = [{ kind: 'Deployment', namespace: 'prod', name: 'coffee', created: true }]

describe('buildConvertedDeployment', () => {
  it('clones the Rollout into a same-name Deployment with native RollingUpdate', () => {
    const out: any = buildConvertedDeployment(rollout, 'prod')
    expect(out.apiVersion).toBe('apps/v1')
    expect(out.kind).toBe('Deployment')
    expect(out.metadata.name).toBe('coffee')
    expect(out.metadata.namespace).toBe('prod')
    expect(out.spec.selector).toEqual(rollout.spec.selector)
    expect(out.spec.template).toEqual(rollout.spec.template)
    expect(out.spec.replicas).toBe(5)
    expect(out.spec.strategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } })
    expect(out.metadata.labels).toEqual({ app: 'coffee' })
    // 不改动入参快照。
    expect(rollout.spec.strategy.canary).toBeTruthy()
    expect(rollout.status).toBeTruthy()
  })

  it('strips status, server metadata and Rollout-only fields', () => {
    const dirty: any = structuredClone(rollout)
    dirty.metadata.managedFields = [{ manager: 'radar' }]
    dirty.metadata.creationTimestamp = '2026-01-01T00:00:00Z'
    dirty.metadata.generation = 4
    dirty.metadata.finalizers = ['orphan']
    dirty.spec.paused = true
    dirty.spec.workloadRef = { kind: 'Deployment', name: 'other' }
    const out: any = buildConvertedDeployment(dirty, 'prod')
    expect(out.status).toBeUndefined()
    expect(out.metadata.uid).toBeUndefined()
    expect(out.metadata.resourceVersion).toBeUndefined()
    expect(out.metadata.managedFields).toBeUndefined()
    expect(out.metadata.creationTimestamp).toBeUndefined()
    expect(out.metadata.generation).toBeUndefined()
    expect(out.metadata.finalizers).toBeUndefined()
    expect(out.metadata.annotations).toEqual({ team: 'platform' })
    expect(out.spec.paused).toBeUndefined()
    expect(out.spec.workloadRef).toBeUndefined()
  })

  it('defaults replicas to 1 and drops empty annotations', () => {
    const bare: any = { metadata: { name: 'coffee', annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{}' } }, spec: { selector: {}, template: {} } }
    const out: any = buildConvertedDeployment(bare, 'prod')
    expect(out.spec.replicas).toBe(1)
    expect(out.metadata.annotations).toBeUndefined()
  })
})

// 替身工厂：calls 记录调用序列；state 上的实现可按用例覆写。
// update 默认回显 PUT 的 YAML（uid 不变，同真实服务端），无 uid 时模拟分配；
// remove 默认从 state.rollouts 移除对象，list 默认读该列表——模拟删除后
// Rollout 消失（编排会轮询等它消失再建 Deployment）。
function setup() {
  const calls: Array<[string, any]> = []
  const state = {
    rollouts: [rollout] as any[],
    update: async (args: any) => {
      const parsed = yaml.parse(args.yaml)
      return { ...parsed, metadata: { ...parsed.metadata, uid: parsed.metadata?.uid ?? 'u1', resourceVersion: '9' } }
    },
    remove: async (args: any): Promise<any> => {
      if (args.kind === 'rollouts') state.rollouts = state.rollouts.filter((r) => r?.metadata?.name !== args.name)
      return {}
    },
    apply: async (_args: any): Promise<any[]> => created,
    list: async (_ns: string): Promise<any[]> => state.rollouts,
    clock: 0,
  }
  const deps: RevertDeps = {
    update: async (args) => { calls.push(['update', args]); return state.update(args) },
    remove: async (args) => { calls.push(['remove', args]); return state.remove(args) },
    apply: async (args) => { calls.push(['apply', args]); return state.apply(args) },
    listRollouts: async (ns) => { calls.push(['list', ns]); return state.list(ns) },
    now: () => state.clock,
    sleep: async (ms) => { state.clock += ms },
  }
  return { calls, state, deps }
}

const kinds = (calls: Array<[string, any]>) => calls.map((c) => c[0])

describe('convertToDeployment', () => {
  it('without listReplicaSets falls back to orphan delete + create', async () => {
    const { calls, deps } = setup()
    const results = await convertToDeployment(
      { rollout, manifest: manifestFull, reviewedResourceVersions: { 0: '42' }, reviewedContext: 'demo' },
      deps,
    )
    expect(kinds(calls)).toEqual(['update', 'remove', 'list', 'apply'])
    const put = yaml.parse(calls[0][1].yaml)
    expect(put.kind).toBe('Rollout')
    expect(put.apiVersion).toBe('argoproj.io/v1alpha1')
    expect(put.metadata.finalizers).toEqual(['orphan'])
    expect(put.status).toBeUndefined()
    expect(calls[0][1]).toMatchObject({ kind: 'rollouts', namespace: 'prod', name: 'coffee' })
    // uid 取 PUT 返回的 live 对象，删除带前置条件防误删重建对象。
    expect(calls[1][1]).toEqual({ kind: 'rollouts', group: 'argoproj.io', namespace: 'prod', name: 'coffee', uid: 'u0' })
    expect(calls.find((c) => c[0] === 'apply')![1]).toEqual({ yaml: manifestFull, mode: 'create', reviewedResourceVersions: { 0: '42' }, reviewedContext: 'demo' })
    expect(results).toEqual(created)
    // 不改动入参快照。
    expect(rollout.metadata.finalizers).toBeUndefined()
    expect(rollout.status).toBeTruthy()
  })

  it('keeps other finalizers and skips the PUT when orphan is already present', async () => {
    const { calls, deps } = setup()
    await convertToDeployment({ rollout: { ...rollout, metadata: { ...rollout.metadata, finalizers: ['custom'] } }, manifest: manifestFull }, deps)
    expect(yaml.parse(calls[0][1].yaml).metadata.finalizers).toEqual(['custom', 'orphan'])

    const second = setup()
    await convertToDeployment({ rollout: { ...rollout, metadata: { ...rollout.metadata, finalizers: ['orphan'] } }, manifest: manifestFull }, second.deps)
    expect(kinds(second.calls)).toEqual(['remove', 'list', 'apply'])
    expect(second.calls[0][1].uid).toBe('u0')
  })

  it('waits for the deleted Rollout to disappear before creating the Deployment', async () => {
    const { calls, state, deps } = setup()
    let polls = 0
    state.list = async () => {
      polls += 1
      return polls >= 3 ? [] : [rollout]
    }
    await convertToDeployment({ rollout, manifest: manifestFull }, deps)
    expect(kinds(calls)).toEqual(['update', 'remove', 'list', 'list', 'list', 'apply'])
    expect(state.clock).toBe(4000)
  })

  it('aborts if the deleted Rollout never disappears', async () => {
    const { calls, state, deps } = setup()
    state.list = async () => [rollout]
    await expect(convertToDeployment({ rollout, manifest: manifestFull }, deps))
      .rejects.toThrow('The Rollout was deleted but is still terminating; the Deployment was not created. Wait for it to disappear, then retry.')
    expect(kinds(calls).filter((k) => k === 'apply')).toEqual([])
    expect(kinds(calls).filter((k) => k === 'list')).toHaveLength(61)
  })

  it('rolls back the orphan finalizer when the delete fails', async () => {
    const { calls, state, deps } = setup()
    state.remove = async () => { throw new Error('delete forbidden') }
    await expect(convertToDeployment({ rollout, manifest: manifestFull }, deps)).rejects.toThrow('delete forbidden')
    expect(kinds(calls)).toEqual(['update', 'remove', 'update'])
    const rollback = yaml.parse(calls[2][1].yaml)
    expect(rollback.kind).toBe('Rollout')
    expect(rollback.apiVersion).toBe('argoproj.io/v1alpha1')
    expect(rollback.metadata.finalizers).toEqual([])
    expect(rollback.status).toBeUndefined()
  })

  it('does not roll back when the finalizer PUT itself fails', async () => {
    const { calls, state, deps } = setup()
    state.update = async () => { throw new Error('put forbidden') }
    await expect(convertToDeployment({ rollout, manifest: manifestFull }, deps)).rejects.toThrow('put forbidden')
    expect(kinds(calls)).toEqual(['update'])
  })

  it('continues to create when the Rollout is already gone (404 retry)', async () => {
    const goneOnUpdate = setup()
    goneOnUpdate.state.rollouts = []
    goneOnUpdate.state.update = async () => { throw new Error('rollouts.argoproj.io "coffee" not found') }
    await convertToDeployment({ rollout, manifest: manifestFull }, goneOnUpdate.deps)
    expect(kinds(goneOnUpdate.calls)).toEqual(['update', 'list', 'apply'])

    const goneOnRemove = setup()
    goneOnRemove.state.rollouts = []
    goneOnRemove.state.remove = async (args: any) => {
      if (args.kind === 'rollouts') throw new Error('404 page not found')
      return {}
    }
    await convertToDeployment({ rollout, manifest: manifestFull }, goneOnRemove.deps)
    expect(kinds(goneOnRemove.calls)).toEqual(['update', 'remove', 'list', 'apply'])
  })

  it('falls back to apply when create hits AlreadyExists, without reviewed preconditions', async () => {
    const { calls, state, deps } = setup()
    let first = true
    state.apply = async (args: any) => {
      if (first) { first = false; throw new Error('deployments.apps "coffee" already exists') }
      expect(args.mode).toBe('apply')
      return created
    }
    const results = await convertToDeployment({ rollout, manifest: manifestFull, reviewedResourceVersions: { 0: '42' }, reviewedContext: 'demo' }, deps)
    expect(calls.filter((c) => c[0] === 'apply').map((c) => c[1].mode)).toEqual(['create', 'apply'])
    expect(calls.filter((c) => c[0] === 'apply')[1][1].reviewedResourceVersions).toBeUndefined()
    expect(results).toEqual(created)
  })

  it('rethrows non-AlreadyExists create errors untouched', async () => {
    const { state, deps } = setup()
    state.apply = async () => { throw new Error('quota exceeded') }
    await expect(convertToDeployment({ rollout, manifest: manifestFull }, deps)).rejects.toThrow('quota exceeded')
  })
})

// 零重启路径：提供 listReplicaSets 后启用探针取 hash + 给旧 RS 补 pod-template-hash。
// 替身模拟 Deployment 控制器：探针 Deployment 建立后出现带 pod-template-hash 的 0 副本 RS。
const oldRS: any = {
  // 故意不带 apiVersion/kind：radar 列表 item 常缺 GVK，编排 PUT 前须补齐。
  // Argo 建的 RS 只带 rollouts-pod-template-hash，没有 pod-template-hash；
  // 且 Argo 会把该标签注入 RS 的 Pod 模板标签（认领要求模板深相等，须剥掉）。
  metadata: { name: 'coffee-abc', namespace: 'prod', labels: { app: 'coffee', 'rollouts-pod-template-hash': 'h9' } },
  spec: { replicas: 5, template: { metadata: { labels: { app: 'coffee', 'rollouts-pod-template-hash': 'h9' } }, spec: rollout.spec.template.spec } },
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
        metadata: { name: 'coffee-hashprobe-d9', namespace: 'prod', labels: { app: 'coffee', 'pod-template-hash': 'd9' } },
        spec: { replicas: 0, template: rollout.spec.template },
      }]
    }
    return created
  }
  state.remove = async (args: any) => {
    if (args.kind === 'rollouts') state.rollouts = state.rollouts.filter((r) => r?.metadata?.name !== args.name)
    if (args.kind === 'deployments' && args.name === 'coffee-hashprobe') state.replicaSets = state.replicaSets.filter((r) => !String(r?.metadata?.name ?? '').startsWith('coffee-hashprobe-'))
    return {}
  }
  const deps: RevertDeps = { ...base.deps, listReplicaSets: async (ns) => { base.calls.push(['listRs', ns]); return state.replicaSets } }
  return { ...base, state, deps }
}

describe('convertToDeployment zero-restart adoption', () => {
  it('probes the hash before deleting, relabels the live RS, then creates the Deployment', async () => {
    const { calls, state, deps } = setupWithRS()
    await convertToDeployment({ rollout, manifest: manifestFull }, deps)
    const kindsSeq = kinds(calls)
    expect(kindsSeq).toEqual(['listRs', 'apply', 'listRs', 'remove', 'listRs', 'update', 'update', 'remove', 'list', 'apply'])
    // 探针是 replicas=0 的 Deployment，模板/选择器与目标清单一致，且模板反向
    // 带上活跃 RS 的 rollouts-pod-template-hash（RS selector 含它剥不掉，
    // 认领要求模板深相等，只能 Deployment 模板带上；Pod 本就带该标签）。
    const probe = yaml.parse(calls[1][1].yaml)
    expect(probe.kind).toBe('Deployment')
    expect(probe.metadata.name).toBe('coffee-hashprobe')
    expect(probe.spec.replicas).toBe(0)
    expect(probe.spec.selector).toEqual(rollout.spec.selector)
    expect(probe.spec.template.spec).toEqual(rollout.spec.template.spec)
    expect(probe.spec.template.metadata.labels).toEqual({ app: 'coffee', 'rollouts-pod-template-hash': 'h9' })
    // 补标签的 update 在破坏性删除之前，值为探针 hash；列表 item 缺 GVK 时须补齐；
    // RS 模板不动（selector immutable，模板标签必须继续满足它）。
    const relabel = calls[5]
    expect(relabel[1].kind).toBe('replicasets')
    expect(relabel[1].name).toBe('coffee-abc')
    const relabelYaml = yaml.parse(relabel[1].yaml)
    expect(relabelYaml.metadata.labels['pod-template-hash']).toBe('d9')
    expect(relabelYaml.metadata.labels['rollouts-pod-template-hash']).toBe('h9')
    expect(relabelYaml.spec.template.metadata.labels).toEqual({ app: 'coffee', 'rollouts-pod-template-hash': 'h9' })
    expect(relabelYaml.apiVersion).toBe('apps/v1')
    expect(relabelYaml.kind).toBe('ReplicaSet')
    expect(relabelYaml.status).toBeUndefined()
    // finalizer PUT 与删除基于 Rollout。
    expect(yaml.parse(calls[6][1].yaml).metadata.finalizers).toEqual(['orphan'])
    expect(calls[7][1]).toEqual({ kind: 'rollouts', group: 'argoproj.io', namespace: 'prod', name: 'coffee', uid: 'u0' })
    // 最终创建的清单模板与探针一致（带对齐标签），hash 才能命中旧 RS。
    const realApply = calls[9]
    const applied = yaml.parse(realApply[1].yaml)
    expect(applied.spec.template.metadata.labels).toEqual({ app: 'coffee', 'rollouts-pod-template-hash': 'h9' })
    expect(applied.spec.template.spec).toEqual(rollout.spec.template.spec)
    expect(applied.spec.strategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } })
    expect(realApply[1].mode).toBe('create')
    // 探针已清理。
    expect(state.replicaSets.some((r: any) => String(r.metadata.name).startsWith('coffee-hashprobe-'))).toBe(false)
  })

  it('aligns a Deployment-origin RS whose template carries pod-template-hash (forward-conversion artifact)', async () => {
    // 正向转换认领的 Deployment 旧 RS：模板带 pod-template-hash（进了 RS
    // selector，剥不掉），RS 级另有 Argo 补的 rollouts-pod-template-hash。
    const { calls, state, deps } = setupWithRS()
    state.replicaSets = [{
      metadata: { name: 'coffee-abc', namespace: 'prod', labels: { app: 'coffee', 'pod-template-hash': 'abc', 'rollouts-pod-template-hash': 'h9' } },
      spec: { replicas: 5, selector: { matchLabels: { app: 'coffee', 'pod-template-hash': 'abc' } }, template: { metadata: { labels: { app: 'coffee', 'pod-template-hash': 'abc' } }, spec: rollout.spec.template.spec } },
    }]
    await convertToDeployment({ rollout, manifest: manifestFull }, deps)
    const probe = yaml.parse(calls.find((c) => c[0] === 'apply')![1].yaml)
    expect(probe.spec.template.metadata.labels).toEqual({ app: 'coffee', 'pod-template-hash': 'abc' })
    const applied = yaml.parse(calls.filter((c) => c[0] === 'apply').pop()![1].yaml)
    expect(applied.spec.template.metadata.labels).toEqual({ app: 'coffee', 'pod-template-hash': 'abc' })
    // 补标签只改 RS 级 pod-template-hash 为探针 hash，模板不动。
    const relabel = calls.find((c) => c[0] === 'update' && c[1].kind === 'replicasets')!
    const relabelYaml = yaml.parse(relabel[1].yaml)
    expect(relabelYaml.metadata.labels['pod-template-hash']).toBe('d9')
    expect(relabelYaml.spec.template.metadata.labels).toEqual({ app: 'coffee', 'pod-template-hash': 'abc' })
  })

  it('aborts safely when the running RS template differs from the Rollout template', async () => {
    const { calls, state, deps } = setupWithRS()
    state.replicaSets = [{
      ...oldRS,
      spec: { ...oldRS.spec, template: { ...oldRS.spec.template, spec: { containers: [{ name: 'coffee', image: 'coffee:v1' }] } } },
    }]
    await expect(convertToDeployment({ rollout, manifest: manifestFull }, deps))
      .rejects.toThrow('The running ReplicaSet template differs from the Rollout template; nothing was converted. Finish the rollout, then retry.')
    expect(state.rollouts).toEqual([rollout])
    expect(calls.some((c) => c[0] === 'update' || c[0] === 'remove' || c[0] === 'apply')).toBe(false)
  })

  it('skips relabel when the RS already carries the hash (retry idempotence)', async () => {
    const { calls, state, deps } = setupWithRS()
    state.replicaSets = [{ ...oldRS, metadata: { ...oldRS.metadata, labels: { ...oldRS.metadata.labels, 'pod-template-hash': 'd9' } } }]
    await convertToDeployment({ rollout, manifest: manifestFull }, deps)
    expect(calls.some((c) => c[0] === 'update' && c[1].kind === 'replicasets')).toBe(false)
  })

  it('aborts safely before any destructive call when the probe never yields a hash', async () => {
    const { calls, state, deps } = setupWithRS()
    state.apply = async () => created // 不产生探针 RS
    await expect(convertToDeployment({ rollout, manifest: manifestFull }, deps))
      .rejects.toThrow('Could not determine the Deployment pod-template hash; nothing was converted. Try again.')
    // Rollout 未被删、未加 finalizer；探针被清理。
    expect(state.rollouts).toEqual([rollout])
    expect(calls.some((c) => c[0] === 'update')).toBe(false)
    expect(calls.some((c) => c[0] === 'remove' && c[1].kind === 'rollouts')).toBe(false)
    expect(calls.some((c) => c[0] === 'remove' && c[1].name === 'coffee-hashprobe')).toBe(true)
  })

  it('rolls back the finalizer when the delete fails after relabel', async () => {
    const { calls, state, deps } = setupWithRS()
    state.remove = async (args: any) => {
      if (args.kind === 'rollouts') throw new Error('delete forbidden')
      if (args.kind === 'deployments' && args.name === 'coffee-hashprobe') state.replicaSets = state.replicaSets.filter((r) => !String(r?.metadata?.name ?? '').startsWith('coffee-hashprobe-'))
      return {}
    }
    await expect(convertToDeployment({ rollout, manifest: manifestFull }, deps)).rejects.toThrow('delete forbidden')
    expect(kinds(calls)).toEqual(['listRs', 'apply', 'listRs', 'remove', 'listRs', 'update', 'update', 'remove', 'update'])
    const rollback = yaml.parse(calls[8][1].yaml)
    expect(rollback.kind).toBe('Rollout')
    expect(rollback.metadata.finalizers).toEqual([])
    // Rollout 仍在，Pod 服务未受影响。
    expect(state.rollouts).toEqual([rollout])
  })
})