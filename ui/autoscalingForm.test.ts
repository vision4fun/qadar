// 弹性伸缩纯函数层：清单构建 / 反向预填 / 校验 / cron 引导。
import { describe, expect, it } from 'vitest'
import {
  ahpaIssue, behaviorPreset, buildAhpa, buildCronHpa, buildHpa, cronFromJob, cronIssue,
  defaultAhpaForm, defaultCronForm, defaultHpaForm, findWorkloadAhpa, findWorkloadCron,
  formFromAhpa, formFromCronHpa, formFromHpa, hpaIssue, jobFromSchedule, refMatches, workloadHpas,
  type CronJobRow, type HpaForm,
} from './autoscalingForm'

const deployment = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'coffee', namespace: 'prod' },
  spec: { replicas: 5 },
}

const job = (patch: Partial<CronJobRow> = {}): CronJobRow => ({
  name: 'scale-up', mode: 'daily', time: '09:00', weekday: '1', minute: '0', schedule: '0 0 9 * * *', targetSize: '5', runOnce: false, ...patch,
})

describe('buildHpa', () => {
  it('builds an autoscaling/v2 HPA with the default CPU resource metric', () => {
    const manifest = buildHpa(defaultHpaForm('coffee'), deployment, 'prod') as any
    expect(manifest.apiVersion).toBe('autoscaling/v2')
    expect(manifest.kind).toBe('HorizontalPodAutoscaler')
    expect(manifest.metadata).toEqual({ name: 'coffee-hpa', namespace: 'prod' })
    expect(manifest.spec.scaleTargetRef).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' })
    expect(manifest.spec.minReplicas).toBe(1)
    expect(manifest.spec.maxReplicas).toBe(10)
    expect(manifest.spec.metrics).toEqual([
      { type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 50 } } },
    ])
    expect(manifest.spec.behavior).toBeUndefined()
  })

  it('builds Pods and External Prometheus metrics with selectors and target types', () => {
    const form: HpaForm = {
      ...defaultHpaForm('coffee'),
      metrics: [
        { type: 'Pods', metric: 'http_requests_per_second', targetValue: '100' },
        { type: 'External', metric: 'http_requests_per_second', targetType: 'Value', targetValue: '500m', labels: [{ key: 'job', value: 'coffee' }, { key: '', value: 'ignored' }] },
      ],
    }
    const manifest = buildHpa(form, deployment, 'prod') as any
    expect(manifest.spec.metrics[0]).toEqual({
      type: 'Pods', pods: { metric: { name: 'http_requests_per_second' }, target: { type: 'AverageValue', averageValue: '100' } },
    })
    expect(manifest.spec.metrics[1]).toEqual({
      type: 'External', external: { metric: { name: 'http_requests_per_second', selector: { matchLabels: { job: 'coffee' } } }, target: { type: 'Value', value: '500m' } },
    })
  })

  it('writes behavior only when enabled and honors the presets', () => {
    const form: HpaForm = { ...defaultHpaForm('coffee'), behaviorEnabled: true, ...behaviorPreset('fastUp') }
    const manifest = buildHpa(form, deployment, 'prod') as any
    expect(manifest.spec.behavior.scaleUp).toEqual({
      stabilizationWindowSeconds: 0, selectPolicy: 'Max',
      policies: [{ type: 'Percent', value: 900, periodSeconds: 15 }],
    })
    const noDown = buildHpa({ ...form, ...behaviorPreset('noScaleDown') }, deployment, 'prod') as any
    expect(noDown.spec.behavior.scaleDown).toEqual({ stabilizationWindowSeconds: 300, selectPolicy: 'Disabled' })
  })

  it('updates by cloning the live object and stripping server metadata', () => {
    const existing = {
      apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler',
      metadata: { name: 'coffee-hpa', namespace: 'prod', resourceVersion: '42', uid: 'u', managedFields: [] },
      spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' }, maxReplicas: 5, metrics: [] },
      status: { currentReplicas: 3 },
    }
    const manifest = buildHpa(defaultHpaForm('coffee'), deployment, 'prod', existing) as any
    expect(manifest.metadata.resourceVersion).toBeUndefined()
    expect(manifest.metadata.uid).toBeUndefined()
    expect(manifest.metadata.managedFields).toBeUndefined()
    expect(manifest.status).toBeUndefined()
    expect(manifest.spec.maxReplicas).toBe(10)
  })

  it('defaults apiVersion/kind on update clones from list items that lack them', () => {
    // radar list 接口返回的对象不带 GVK，而 apply 通道要求 kind/apiVersion。
    const existing = {
      metadata: { name: 'coffee-hpa', namespace: 'prod' },
      spec: { scaleTargetRef: { kind: 'Deployment', name: 'coffee' }, maxReplicas: 5, metrics: [] },
    }
    const manifest = buildHpa(defaultHpaForm('coffee'), deployment, 'prod', existing) as any
    expect(manifest.apiVersion).toBe('autoscaling/v2')
    expect(manifest.kind).toBe('HorizontalPodAutoscaler')
  })
})

describe('formFromHpa', () => {
  it('round-trips a built HPA back into the form', () => {
    const form: HpaForm = {
      ...defaultHpaForm('coffee'),
      metrics: [
        { type: 'Resource', resource: 'memory', utilization: '70' },
        { type: 'Pods', metric: 'container_cpu_usage_core_per_second', targetValue: '500m' },
        { type: 'External', metric: 'http_requests_per_second', targetType: 'AverageValue', targetValue: '500m', labels: [{ key: 'job', value: 'coffee' }] },
      ],
      behaviorEnabled: true,
      ...behaviorPreset('fastUpSlowDown'),
    }
    const manifest = buildHpa(form, deployment, 'prod')
    expect(formFromHpa(manifest)).toEqual(form)
  })

  it('returns undefined for metrics and spec fields the form cannot express', () => {
    const base = buildHpa(defaultHpaForm('coffee'), deployment, 'prod') as any
    expect(formFromHpa({ ...base, spec: { ...base.spec, metrics: [{ type: 'Object', object: {} }] } })).toBeUndefined()
    expect(formFromHpa({ ...base, spec: { ...base.spec, metrics: [{ type: 'ContainerResource', containerResource: {} }] } })).toBeUndefined()
    expect(formFromHpa({ ...base, spec: { ...base.spec, extra: true } })).toBeUndefined()
    expect(formFromHpa({ ...base, spec: { ...base.spec, metrics: [] } })).toBeUndefined()
  })
})

describe('hpaIssue', () => {
  it('validates names, replica ranges and collisions', () => {
    const form = defaultHpaForm('coffee')
    expect(hpaIssue({ ...form, name: '' }, [], undefined, false, true)).toBe('Enter a name for the HorizontalPodAutoscaler.')
    expect(hpaIssue({ ...form, minReplicas: '0' }, [], undefined, false, true)).toBe('Minimum replicas must be a whole number of at least 1.')
    expect(hpaIssue({ ...form, minReplicas: '11' }, [], undefined, false, true)).toBe('Maximum replicas must be greater than or equal to minimum replicas.')
    const other = { metadata: { name: 'coffee-hpa' }, spec: { scaleTargetRef: { kind: 'Deployment', name: 'tea' } } }
    expect(hpaIssue(form, [other], undefined, false, true)).toBe('This name is already used by another HorizontalPodAutoscaler.')
    expect(hpaIssue(form, [other], other, false, true)).toBeUndefined()
  })

  it('gates Prometheus metrics on the adapter and validates quantities', () => {
    const form: HpaForm = { ...defaultHpaForm('coffee'), metrics: [{ type: 'Pods', metric: 'http_requests_per_second', targetValue: '100' }] }
    expect(hpaIssue(form, [], undefined, false, false)).toBe('Prometheus metrics need the ack-alibaba-cloud-metrics-adapter component. Install it or use resource metrics.')
    expect(hpaIssue(form, [], undefined, false, true)).toBeUndefined()
    expect(hpaIssue({ ...form, metrics: [{ type: 'Pods', metric: '', targetValue: '100' }] }, [], undefined, false, true)).toBe('Enter a metric name for every Prometheus metric.')
    expect(hpaIssue({ ...form, metrics: [{ type: 'Pods', metric: 'm', targetValue: 'abc' }] }, [], undefined, false, true)).toBe('Metric targets must be positive quantities such as 100, 500m or 1024000m.')
  })

  it('defers to YAML when the existing HPA is unsupported and validates behavior', () => {
    const form = defaultHpaForm('coffee')
    expect(hpaIssue(form, [], {}, true, true)).toBe('The existing HorizontalPodAutoscaler uses features this form cannot express. Edit its YAML instead.')
    const tuned: HpaForm = { ...form, behaviorEnabled: true, ...behaviorPreset('default') }
    expect(hpaIssue({ ...tuned, scaleUp: { ...tuned.scaleUp, policies: [] } }, [], undefined, false, true)).toBe('Add at least one Scale-up policy.')
    expect(hpaIssue({ ...tuned, scaleDown: { ...tuned.scaleDown, stabilization: '4000' } }, [], undefined, false, true)).toBe('Scale-down stabilization window must be 0 to 3600 seconds.')
  })
})

describe('cron helpers', () => {
  it('generates 6-field cron expressions from the guided modes', () => {
    expect(cronFromJob(job())).toBe('0 0 9 * * *')
    expect(cronFromJob(job({ mode: 'weekly', time: '17:30', weekday: '5' }))).toBe('0 30 17 * * 5')
    expect(cronFromJob(job({ mode: 'hourly', minute: '15' }))).toBe('0 15 * * * *')
    expect(cronFromJob(job({ mode: 'custom', schedule: '30 */1 * * * *' }))).toBe('30 */1 * * * *')
  })

  it('parses recognizable schedules back into guided modes', () => {
    expect(jobFromSchedule('0 0 9 * * *')).toMatchObject({ mode: 'daily', time: '09:00' })
    expect(jobFromSchedule('0 30 17 * * 5')).toMatchObject({ mode: 'weekly', time: '17:30', weekday: '5' })
    expect(jobFromSchedule('0 15 * * * *')).toMatchObject({ mode: 'hourly', minute: '15' })
    expect(jobFromSchedule('30 */1 * * * *')).toMatchObject({ mode: 'custom', schedule: '30 */1 * * * *' })
    expect(jobFromSchedule('0 0 9 * *')).toMatchObject({ mode: 'custom' })
  })
})

describe('buildCronHpa', () => {
  it('builds a CronHPA targeting the workload by default', () => {
    const manifest = buildCronHpa(defaultCronForm('coffee'), deployment, 'prod') as any
    expect(manifest.apiVersion).toBe('autoscaling.alibabacloud.com/v1beta1')
    expect(manifest.kind).toBe('CronHorizontalPodAutoscaler')
    expect(manifest.spec.scaleTargetRef).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' })
    expect(manifest.spec.jobs).toEqual([{ name: 'scale-up', schedule: '0 0 9 * * *', targetSize: 5, runOnce: false }])
    expect(manifest.spec.excludeDates).toBeUndefined()
  })

  it('targets the HPA in compatibility mode and writes exclude dates', () => {
    const hpa = { metadata: { name: 'coffee-hpa' } }
    const form = { ...defaultCronForm('coffee'), excludeEnabled: true, excludeDates: ['* * * 15 11 *'] }
    const manifest = buildCronHpa(form, deployment, 'prod', undefined, hpa) as any
    expect(manifest.spec.scaleTargetRef).toEqual({ apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', name: 'coffee-hpa' })
    expect(manifest.spec.excludeDates).toEqual(['* * * 15 11 *'])
  })

  it('round-trips through formFromCronHpa and rejects unknown spec fields', () => {
    const form = { ...defaultCronForm('coffee'), jobs: [job(), job({ name: 'scale-down', mode: 'weekly', time: '17:00', weekday: '5', schedule: '0 0 17 * * 5', targetSize: '1', runOnce: true })], excludeEnabled: true, excludeDates: ['* * * * * 5'] }
    const manifest = buildCronHpa(form, deployment, 'prod')
    expect(formFromCronHpa(manifest)).toEqual(form)
    expect(formFromCronHpa({ ...manifest, spec: { ...(manifest as any).spec, extra: 1 } })).toBeUndefined()
  })

  it('defaults apiVersion/kind on update clones from list items that lack them', () => {
    const existing = {
      metadata: { name: 'coffee-cronhpa', namespace: 'prod' },
      spec: { scaleTargetRef: { kind: 'Deployment', name: 'coffee' }, jobs: [{ name: 'scale-up', schedule: '0 0 9 * * *', targetSize: 5 }] },
    }
    const manifest = buildCronHpa(defaultCronForm('coffee'), deployment, 'prod', existing) as any
    expect(manifest.apiVersion).toBe('autoscaling.alibabacloud.com/v1beta1')
    expect(manifest.kind).toBe('CronHorizontalPodAutoscaler')
  })
})

describe('cronIssue', () => {
  it('validates job names, sizes, schedules and exclude dates', () => {
    const form = defaultCronForm('coffee')
    expect(cronIssue({ ...form, jobs: [] }, [], undefined, false)).toBe('Add at least one scheduled job.')
    expect(cronIssue({ ...form, jobs: [job(), job()] }, [], undefined, false)).toBe('Scheduled job names must be unique.')
    expect(cronIssue({ ...form, jobs: [job({ targetSize: '-1' })] }, [], undefined, false)).toBe('Target replicas must be whole numbers of 0 or more.')
    expect(cronIssue({ ...form, jobs: [job({ mode: 'custom', schedule: '0 0 9 * *' })] }, [], undefined, false)).toBe('Cron expressions need 6 fields: seconds minutes hours day month weekday.')
    expect(cronIssue({ ...form, jobs: [job({ time: '25:00' })] }, [], undefined, false)).toBe('Enter a valid time of day such as 09:00.')
    expect(cronIssue({ ...form, excludeEnabled: true, excludeDates: ['* * * 15 11'] }, [], undefined, false)).toBe('Exclude dates need 6 cron fields such as "* * * 15 11 *".')
    expect(cronIssue(form, [], undefined, false)).toBeUndefined()
  })
})

describe('buildAhpa', () => {
  it('builds an observer AHPA with prediction defaults', () => {
    const manifest = buildAhpa(defaultAhpaForm('coffee'), deployment, 'prod') as any
    expect(manifest.apiVersion).toBe('autoscaling.alibabacloud.com/v1beta1')
    expect(manifest.kind).toBe('AdvancedHorizontalPodAutoscaler')
    expect(manifest.spec.scaleStrategy).toBe('observer')
    expect(manifest.spec.scaleTargetRef).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' })
    expect(manifest.spec.prediction).toEqual({ quantile: 99, scaleUpForward: 180 })
    expect(manifest.spec.stabilizationWindowSeconds).toBe(300)
    expect(manifest.spec.metrics).toEqual([
      { type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 40 } } },
    ])
    expect(manifest.spec.instanceBounds).toBeUndefined()
  })

  it('writes instance bounds only when enabled and round-trips', () => {
    const form = { ...defaultAhpaForm('coffee'), boundsEnabled: true, bounds: [{ cron: '* 0-8 ? * MON-FRI', minReplicas: '4', maxReplicas: '15' }] }
    const manifest = buildAhpa(form, deployment, 'prod') as any
    expect(manifest.spec.instanceBounds).toEqual([{ bounds: [{ cron: '* 0-8 ? * MON-FRI', minReplicas: 4, maxReplicas: 15 }] }])
    expect(formFromAhpa(manifest)).toEqual(form)
  })

  it('rejects Prometheus metrics and timed bound groups it cannot express', () => {
    const base = buildAhpa(defaultAhpaForm('coffee'), deployment, 'prod') as any
    expect(formFromAhpa({ ...base, spec: { ...base.spec, metrics: [{ type: 'Pods', pods: {} }] } })).toBeUndefined()
    expect(formFromAhpa({ ...base, spec: { ...base.spec, instanceBounds: [{ startTime: '2021-12-16 00:00:00', bounds: [] }] } })).toBeUndefined()
    expect(formFromAhpa({ ...base, spec: { ...base.spec, prediction: { quantile: 99 } } })).toBeUndefined()
  })

  it('defaults apiVersion/kind on update clones from list items that lack them', () => {
    const existing = {
      metadata: { name: 'coffee-ahpa', namespace: 'prod' },
      spec: { scaleStrategy: 'observer', scaleTargetRef: { kind: 'Deployment', name: 'coffee' }, maxReplicas: 8, metrics: [], prediction: { quantile: 95, scaleUpForward: 120 } },
    }
    const manifest = buildAhpa(defaultAhpaForm('coffee'), deployment, 'prod', existing) as any
    expect(manifest.apiVersion).toBe('autoscaling.alibabacloud.com/v1beta1')
    expect(manifest.kind).toBe('AdvancedHorizontalPodAutoscaler')
  })
})

describe('ahpaIssue', () => {
  it('validates prediction parameters and bounds', () => {
    const form = defaultAhpaForm('coffee')
    expect(ahpaIssue({ ...form, quantile: '101' }, [], undefined, false)).toBe('The prediction quantile must be between 0 and 100.')
    expect(ahpaIssue({ ...form, scaleUpForward: '-1' }, [], undefined, false)).toBe('The cold-start time must be 0 to 3600 seconds.')
    const bounded = { ...form, boundsEnabled: true, bounds: [{ cron: '* 0-8 ? * MON-FRI', minReplicas: '10', maxReplicas: '5' }] }
    expect(ahpaIssue(bounded, [], undefined, false)).toBe('Bounds maximum replicas must be greater than or equal to the minimum.')
    expect(ahpaIssue({ ...bounded, bounds: [{ cron: '0 0 0-8 ? * MON-FRI', minReplicas: '1', maxReplicas: '5' }] }, [], undefined, false)).toBe('Bounds cron expressions need 5 fields: minutes hours day month weekday.')
    expect(ahpaIssue(form, [], undefined, false)).toBeUndefined()
  })
})

describe('scaler discovery helpers', () => {
  const hpa = { metadata: { name: 'coffee-hpa' }, spec: { scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'coffee' } } }
  it('matches scaleTargetRef with optional apiVersion', () => {
    expect(refMatches({ kind: 'Deployment', name: 'coffee' }, deployment)).toBe(true)
    expect(refMatches({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'tea' }, deployment)).toBe(false)
    expect(workloadHpas([hpa, { metadata: { name: 'tea-hpa' }, spec: { scaleTargetRef: { kind: 'Deployment', name: 'tea' } } }], deployment)).toEqual([hpa])
  })

  it('finds CronHPAs targeting the workload directly or through its HPA', () => {
    const direct = { metadata: { name: 'direct' }, spec: { scaleTargetRef: { kind: 'Deployment', name: 'coffee' } } }
    const compat = { metadata: { name: 'compat' }, spec: { scaleTargetRef: { apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', name: 'coffee-hpa' } } }
    const unrelated = { metadata: { name: 'other' }, spec: { scaleTargetRef: { kind: 'HorizontalPodAutoscaler', name: 'tea-hpa' } } }
    expect(findWorkloadCron([unrelated, compat], deployment, [hpa])).toBe(compat)
    expect(findWorkloadCron([direct], deployment, [])).toBe(direct)
    expect(findWorkloadCron([unrelated], deployment, [hpa])).toBeUndefined()
    expect(findWorkloadAhpa([{ metadata: { name: 'a' }, spec: { scaleTargetRef: { kind: 'Deployment', name: 'coffee' } } }], deployment)?.metadata.name).toBe('a')
  })
})