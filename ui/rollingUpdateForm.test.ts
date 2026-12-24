import yaml from 'yaml'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BATCHES, batchPodCount, buildConvertedRollout, buildRollout, findWorkloadRollout, formFromSteps,
  inheritedAppLabels, rollingUpdateIssue, stepsFromForm, type RollingUpdateForm,
} from './rollingUpdateForm'

const form = (patch: Partial<RollingUpdateForm> = {}): RollingUpdateForm => ({
  name: 'coffee-rollout', batches: [...DEFAULT_BATCHES], pauseMode: 'manual', pauseSeconds: '60', ...patch,
})

const deployment = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'coffee', namespace: 'prod' },
  spec: {
    replicas: 5,
    selector: { matchLabels: { app: 'coffee' } },
    template: { metadata: { labels: { app: 'coffee' } }, spec: { containers: [{ name: 'coffee', image: 'coffee:v2' }] } },
  },
}

const manualSteps = [{ setWeight: 20 }, { pause: {} }, { setWeight: 50 }, { pause: {} }, { setWeight: 80 }, { pause: {} }]

describe('stepsFromForm', () => {
  it('alternates setWeight and an indefinite pause in manual mode', () => {
    expect(stepsFromForm(form())).toEqual(manualSteps)
  })

  it('writes a duration pause per batch in timed mode', () => {
    expect(stepsFromForm(form({ pauseMode: 'timed', pauseSeconds: '45' }))).toEqual([
      { setWeight: 20 }, { pause: { duration: '45s' } },
      { setWeight: 50 }, { pause: { duration: '45s' } },
      { setWeight: 80 }, { pause: { duration: '45s' } },
    ])
  })

  it('does not share pause objects, so YAML never emits anchors', () => {
    const steps = stepsFromForm(form())
    expect(steps[1]).not.toBe(steps[3])
    const text = yaml.stringify(steps)
    expect(text).not.toContain('&id')
    expect(text).not.toContain('*id')
  })
})

describe('formFromSteps', () => {
  it('round-trips manual and timed steps', () => {
    expect(formFromSteps(manualSteps)).toEqual({ batches: ['20', '50', '80'], pauseMode: 'manual', pauseSeconds: '60' })
    const timed = stepsFromForm(form({ pauseMode: 'timed', pauseSeconds: '90' }))
    expect(formFromSteps(timed)).toEqual({ batches: ['20', '50', '80'], pauseMode: 'timed', pauseSeconds: '90' })
  })

  it('rejects shapes the form cannot express', () => {
    expect(formFromSteps(undefined)).toBeUndefined()
    expect(formFromSteps([])).toBeUndefined()
    expect(formFromSteps([{ setWeight: 20 }])).toBeUndefined()
    // 分析步骤 / 额外键 / 非整数权重
    expect(formFromSteps([{ setWeight: 20 }, { analysis: { templates: [] } }])).toBeUndefined()
    expect(formFromSteps([{ setWeight: 20, extra: 1 }, { pause: {} }])).toBeUndefined()
    expect(formFromSteps([{ setWeight: 20.5 }, { pause: {} }])).toBeUndefined()
    // 混合 pause 与非法 duration
    expect(formFromSteps([{ setWeight: 20 }, { pause: {} }, { setWeight: 50 }, { pause: { duration: '30s' } }])).toBeUndefined()
    expect(formFromSteps([{ setWeight: 20 }, { pause: { duration: '1m' } }])).toBeUndefined()
    expect(formFromSteps([{ setWeight: 20 }, { pause: { duration: '30s', extra: true } }])).toBeUndefined()
  })
})

describe('findWorkloadRollout', () => {
  const rollout = (ref: any, name = 'coffee-rollout') => ({ metadata: { name }, spec: { workloadRef: ref } })
  it('matches a workloadRef pointing at the Deployment', () => {
    const target = rollout({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' })
    expect(findWorkloadRollout([rollout({ kind: 'Deployment', name: 'other' }), target], 'coffee')).toBe(target)
    // apiVersion 缺省同样认可
    expect(findWorkloadRollout([rollout({ kind: 'Deployment', name: 'coffee' })], 'coffee')).toBeTruthy()
  })
  it('ignores other kinds, names and apiVersions', () => {
    expect(findWorkloadRollout([rollout({ kind: 'StatefulSet', name: 'coffee' })], 'coffee')).toBeUndefined()
    expect(findWorkloadRollout([rollout({ apiVersion: 'extensions/v1beta1', kind: 'Deployment', name: 'coffee' })], 'coffee')).toBeUndefined()
    expect(findWorkloadRollout([], 'coffee')).toBeUndefined()
  })
})

describe('rollingUpdateIssue', () => {
  it('accepts a well-formed form', () => {
    expect(rollingUpdateIssue(form(), [], undefined, false)).toBeUndefined()
  })
  it('requires a valid name', () => {
    expect(rollingUpdateIssue(form({ name: '  ' }), [], undefined, false)).toBe('Enter a name for the Rollout.')
    expect(rollingUpdateIssue(form({ name: 'Bad_Name' }), [], undefined, false)).toBeTruthy()
  })
  it('defers to YAML when the existing steps are unsupported or not canary', () => {
    expect(rollingUpdateIssue(form(), [], {}, true)).toBe('The existing canary steps use features this form cannot express. Edit the YAML of the Rollout instead.')
    expect(rollingUpdateIssue(form(), [], { spec: { strategy: { blueGreen: {} } } }, false)).toBe('This Rollout does not use a canary strategy. Edit its YAML instead.')
  })
  it('validates batch weights', () => {
    expect(rollingUpdateIssue(form({ batches: [] }), [], undefined, false)).toBe('Add at least one batch.')
    expect(rollingUpdateIssue(form({ batches: ['0'] }), [], undefined, false)).toBe('Batch weights must be whole numbers between 1 and 100.')
    expect(rollingUpdateIssue(form({ batches: ['101'] }), [], undefined, false)).toBe('Batch weights must be whole numbers between 1 and 100.')
    expect(rollingUpdateIssue(form({ batches: ['20.5'] }), [], undefined, false)).toBe('Batch weights must be whole numbers between 1 and 100.')
    expect(rollingUpdateIssue(form({ batches: ['50', '20'] }), [], undefined, false)).toBe('Batch weights must increase from batch to batch.')
    expect(rollingUpdateIssue(form({ batches: ['50', '50'] }), [], undefined, false)).toBe('Batch weights must increase from batch to batch.')
  })
  it('validates the timed pause duration', () => {
    expect(rollingUpdateIssue(form({ pauseMode: 'timed', pauseSeconds: '0' }), [], undefined, false)).toBe('Enter a pause of at least 1 second.')
    expect(rollingUpdateIssue(form({ pauseMode: 'timed', pauseSeconds: 'abc' }), [], undefined, false)).toBe('Enter a pause of at least 1 second.')
    expect(rollingUpdateIssue(form({ pauseMode: 'timed', pauseSeconds: '30' }), [], undefined, false)).toBeUndefined()
  })
  it('rejects a name used by another Rollout but allows the one being updated', () => {
    const other = { metadata: { name: 'tea-rollout' } }
    expect(rollingUpdateIssue(form({ name: 'tea-rollout' }), [other], undefined, false)).toBe('This name is already used by another Rollout.')
    const existing = { metadata: { name: 'coffee-rollout' }, spec: { strategy: { canary: { steps: manualSteps } } } }
    expect(rollingUpdateIssue(form(), [other, existing], existing, false)).toBeUndefined()
  })
})

describe('batchPodCount', () => {
  it('rounds the share up like Argo Rollouts', () => {
    expect(batchPodCount(5, 20)).toBe(1)
    expect(batchPodCount(5, 50)).toBe(3)
    expect(batchPodCount(5, 100)).toBe(5)
  })
  it('returns 0 for invalid input', () => {
    expect(batchPodCount(0, 50)).toBe(0)
    expect(batchPodCount(5, 0)).toBe(0)
    expect(batchPodCount(NaN, 50)).toBe(0)
  })
})

describe('inheritedAppLabels', () => {
  it('copies the membership labels but never manager claims or unrelated labels', () => {
    const labeled = {
      metadata: {
        name: 'coffee',
        labels: {
          'app.kubernetes.io/name': 'coffee',
          'app.kubernetes.io/instance': 'coffee-prod',
          'app.kubernetes.io/part-of': 'shop',
          'argocd.argoproj.io/instance': 'shop-app',
          'helm.toolkit.fluxcd.io/name': 'shop',
          team: 'a',
        },
      },
    }
    expect(inheritedAppLabels(labeled)).toEqual({
      'app.kubernetes.io/instance': 'coffee-prod',
      'app.kubernetes.io/part-of': 'shop',
      'app.kubernetes.io/name': 'coffee',
    })
  })
  it('synthesizes the name label for bare workloads so the app row keeps its name', () => {
    expect(inheritedAppLabels({ metadata: { name: 'nginx', labels: { app: 'nginx' } } })).toEqual({ 'app.kubernetes.io/name': 'nginx' })
    expect(inheritedAppLabels({ metadata: { name: 'nginx' } })).toEqual({ 'app.kubernetes.io/name': 'nginx' })
  })
  it('returns undefined without a Deployment name to fall back on', () => {
    expect(inheritedAppLabels(undefined)).toBeUndefined()
    expect(inheritedAppLabels({ metadata: {} })).toBeUndefined()
  })
})

describe('buildRollout', () => {
  it('creates a workloadRef Rollout taking replicas and selector from the Deployment', () => {
    const manifest = buildRollout(form(), deployment, 'prod', undefined) as any
    expect(manifest.apiVersion).toBe('argoproj.io/v1alpha1')
    expect(manifest.kind).toBe('Rollout')
    expect(manifest.metadata).toEqual({ name: 'coffee-rollout', namespace: 'prod', labels: { 'app.kubernetes.io/name': 'coffee' } })
    expect(manifest.spec.replicas).toBe(5)
    expect(manifest.spec.selector).toEqual({ matchLabels: { app: 'coffee' } })
    expect(manifest.spec.workloadRef).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee', scaleDown: 'progressively' })
    expect(manifest.spec.strategy.canary.steps).toEqual(manualSteps)
    // Pod 模板不复制，仍由 Deployment 提供
    expect(manifest.spec.template).toBeUndefined()
  })

  it('falls back to template labels when the Deployment has no selector', () => {
    const bare = { ...deployment, spec: { ...deployment.spec, selector: undefined } }
    const manifest = buildRollout(form(), bare, 'prod', undefined) as any
    expect(manifest.spec.selector).toEqual({ matchLabels: { app: 'coffee' } })
  })

  it('on update only replaces steps, keeps other canary settings and strips server metadata', () => {
    const existing = {
      apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout',
      metadata: { name: 'coffee-rollout', namespace: 'prod', resourceVersion: '42', uid: 'u', creationTimestamp: 't', generation: 3, managedFields: [{}], labels: { team: 'a' } },
      spec: {
        replicas: 7,
        workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' },
        strategy: { canary: { steps: [{ setWeight: 10 }, { pause: {} }], trafficRouting: { alb: { ingress: 'coffee-ingress' } } } },
      },
      status: { phase: 'Progressing' },
    }
    const manifest = buildRollout(form({ name: 'coffee-rollout', batches: ['30', '90'] }), deployment, 'prod', existing) as any
    expect(manifest.spec.strategy.canary.steps).toEqual([{ setWeight: 30 }, { pause: {} }, { setWeight: 90 }, { pause: {} }])
    expect(manifest.spec.strategy.canary.trafficRouting).toEqual({ alb: { ingress: 'coffee-ingress' } })
    expect(manifest.spec.replicas).toBe(7)
    // 早期未写 scaleDown 的接管在更新时治愈为 progressively
    expect(manifest.spec.workloadRef.scaleDown).toBe('progressively')
    expect(manifest.metadata.labels).toEqual({ team: 'a' })
    expect(manifest.metadata.resourceVersion).toBeUndefined()
    expect(manifest.metadata.uid).toBeUndefined()
    expect(manifest.metadata.creationTimestamp).toBeUndefined()
    expect(manifest.metadata.generation).toBeUndefined()
    expect(manifest.metadata.managedFields).toBeUndefined()
    expect(manifest.status).toBeUndefined()
    // 不改动 live 对象
    expect(existing.spec.strategy.canary.steps).toEqual([{ setWeight: 10 }, { pause: {} }])
    expect(existing.status).toBeTruthy()
  })

  it('backfills replicas from the Deployment when the live Rollout omits them', () => {
    const existing = { metadata: { name: 'coffee-rollout' }, spec: { strategy: { canary: { steps: manualSteps } } } }
    const manifest = buildRollout(form(), deployment, 'prod', existing) as any
    expect(manifest.spec.replicas).toBe(5)
  })

  it('keeps an explicit scaleDown choice on update', () => {
    const existing = { metadata: { name: 'coffee-rollout' }, spec: { workloadRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee', scaleDown: 'onsuccess' }, strategy: { canary: { steps: manualSteps } } } }
    const manifest = buildRollout(form(), deployment, 'prod', existing) as any
    expect(manifest.spec.workloadRef.scaleDown).toBe('onsuccess')
  })

  it('carries inherited app labels on create and leaves live labels untouched on update', () => {
    const labeled = { ...deployment, metadata: { ...deployment.metadata, labels: { 'app.kubernetes.io/part-of': 'shop' } } }
    const created = buildRollout(form(), labeled, 'prod', undefined) as any
    expect(created.metadata.labels).toEqual({ 'app.kubernetes.io/part-of': 'shop' })
    const existing = { metadata: { name: 'coffee-rollout', labels: { team: 'a' } }, spec: { strategy: { canary: { steps: manualSteps } } } }
    const updated = buildRollout(form(), labeled, 'prod', existing) as any
    expect(updated.metadata.labels).toEqual({ team: 'a' })
  })
})

describe('buildConvertedRollout', () => {
  // live Deployment 快照：带服务端元数据、finalizer、revision 注解与 paused。
  const live = (): any => ({
    ...structuredClone(deployment),
    metadata: {
      ...deployment.metadata,
      uid: 'u', resourceVersion: '42', creationTimestamp: 't', generation: 3, managedFields: [{}], selfLink: '/apis/apps/v1/x',
      finalizers: ['orphan'],
      labels: { app: 'coffee', team: 'a' },
      annotations: {
        'deployment.kubernetes.io/revision': '3',
        'kubectl.kubernetes.io/last-applied-configuration': '{}',
        'custom/keep': 'yes',
      },
    },
    spec: { ...deployment.spec, paused: true, strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%' } } },
    status: { readyReplicas: 5 },
  })

  it('clones the Deployment into a same-name Rollout, keeping template and selector byte-for-byte', () => {
    const data = live()
    // form.name 被忽略：名字锁定为 Deployment 名。
    const out = buildConvertedRollout(data, form({ name: 'other-name' }), 'prod') as any
    expect(out.apiVersion).toBe('argoproj.io/v1alpha1')
    expect(out.kind).toBe('Rollout')
    expect(out.metadata.name).toBe('coffee')
    expect(out.metadata.namespace).toBe('prod')
    expect(out.spec.template).toEqual(deployment.spec.template)
    expect(out.spec.selector).toEqual(deployment.spec.selector)
    expect(out.metadata.labels).toEqual({ app: 'coffee', team: 'a' })
    expect(out.spec.replicas).toBe(5)
    expect(out.spec.strategy).toEqual({ canary: { steps: manualSteps } })
    expect(out.spec.workloadRef).toBeUndefined()
    expect(out.spec.paused).toBeUndefined()
    expect(out.status).toBeUndefined()
    // 不改动 live 快照。
    expect(data.kind).toBe('Deployment')
    expect(data.status).toBeTruthy()
    expect(data.spec.paused).toBe(true)
  })

  it('strips server bookkeeping, finalizers and Deployment-only annotations', () => {
    const out = buildConvertedRollout(live(), form(), 'prod') as any
    for (const key of ['uid', 'resourceVersion', 'creationTimestamp', 'generation', 'managedFields', 'selfLink', 'finalizers']) {
      expect(out.metadata[key]).toBeUndefined()
    }
    expect(out.metadata.annotations).toEqual({ 'custom/keep': 'yes' })
  })

  it('drops the annotations map when nothing survives the strip', () => {
    const data = live()
    data.metadata.annotations = { 'deployment.kubernetes.io/revision': '3' }
    expect((buildConvertedRollout(data, form(), 'prod') as any).metadata.annotations).toBeUndefined()
  })

  it('inherits canary settings and desired replicas from a referencing Rollout', () => {
    const data = live()
    // 被引用 Deployment 可能已被 progressively 缩容，期望副本以引用型为准。
    data.spec.replicas = 1
    const ref = {
      spec: {
        replicas: 7,
        strategy: { canary: { steps: [{ setWeight: 10 }, { pause: {} }], trafficRouting: { alb: { ingress: 'coffee-ingress' } } } },
      },
    }
    const out = buildConvertedRollout(data, form({ batches: ['30', '90'] }), 'prod', ref) as any
    expect(out.spec.replicas).toBe(7)
    expect(out.spec.strategy.canary.trafficRouting).toEqual({ alb: { ingress: 'coffee-ingress' } })
    expect(out.spec.strategy.canary.steps).toEqual([{ setWeight: 30 }, { pause: {} }, { setWeight: 90 }, { pause: {} }])
    expect(out.spec.workloadRef).toBeUndefined()
  })

  it('defaults replicas to 1 and honors the target namespace', () => {
    const bare = { metadata: { name: 'coffee' }, spec: {} }
    const out = buildConvertedRollout(bare, form(), 'staging') as any
    expect(out.spec.replicas).toBe(1)
    expect(out.metadata.namespace).toBe('staging')
  })
})