// 引导式编辑的纯函数层：live Deployment/StatefulSet → form（formFromDeployment）→
// mergeDeployment 合并回 live 对象。核心契约：表单展示的字段可编辑，
// 表单无法忠实表达的部分原样保留（deploymentKept 披露），选择器不可变。
import yaml from 'yaml'
import { describe, expect, it } from 'vitest'
import {
  buildManifests, defaultForm, deploymentKept, editIssue, formFromDeployment, mergeDeployment,
  type DeploymentForm,
} from './deploymentForm'

const valid = (): DeploymentForm => {
  const form = defaultForm('prod')
  form.name = 'checkout-api'
  form.containers[0].image = 'nginx:1.27'
  return form
}

const liveFromForm = (form: DeploymentForm): any => {
  const doc = yaml.parse(buildManifests(form))
  // Simulate the API server: defaulted strategy + server-side bookkeeping.
  doc.spec.strategy = { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } }
  doc.metadata.resourceVersion = '123'
  doc.metadata.managedFields = [{ manager: 'kubectl' }]
  doc.metadata.annotations = { ...(doc.metadata.annotations ?? {}), 'deployment.kubernetes.io/revision': '3' }
  doc.status = { replicas: 2 }
  return doc
}

const merge = (data: any, form: DeploymentForm): any => mergeDeployment(data, form)

describe('formFromDeployment + mergeDeployment round-trip', () => {
  it('regenerates a form-built Deployment without losing modeled settings', () => {
    const form = valid()
    form.replicas = '3'
    form.appGroup = 'shop'
    form.labels = [{ key: 'team', value: 'payments' }]
    form.podAnnotations = [{ key: 'sidecar.istio.io/inject', value: 'true' }]
    form.containers[0].cpuLimit = '0.5'
    form.containers[0].memRequest = '512'
    form.containers[0].ports = [{ name: 'http', port: '8080', protocol: 'TCP' }]
    form.containers[0].env = [{ name: 'MODE', value: 'prod' }]
    form.containers[0].liveness = { ...form.containers[0].liveness, enabled: true, type: 'http', path: '/healthz', port: '8080' }
    form.containers[0].command = 'sleep 3600'
    form.containers[0].volumes = [{ type: 'emptyDir', name: 'cache', source: '', mountPath: '/cache', subPath: '' }]
    form.tolerations = [{ key: 'dedicated', operator: 'Equal', value: 'payments', effect: 'NoSchedule' }]
    form.nodeAffinity = [{ mode: 'required', conditions: [{ key: 'zone', operator: 'In', values: 'a,b' }], topologyKey: '' }]
    const data = liveFromForm(form)
    const back = formFromDeployment(data)
    expect(back.name).toBe('checkout-api')
    expect(back.replicas).toBe('3')
    expect(back.appGroup).toBe('shop')
    expect(back.containers[0].cpuLimit).toBe('0.5')
    expect(back.containers[0].memRequest).toBe('512')
    expect(back.containers[0].liveness.enabled).toBe(true)
    expect(back.containers[0].command).toBe('sleep 3600')
    expect(back.tolerations).toEqual(form.tolerations)
    const out = merge(data, back)
    expect(out.spec.replicas).toBe(3)
    expect(out.spec.selector).toEqual(data.spec.selector)
    expect(out.spec.template.spec.containers[0]).toEqual(data.spec.template.spec.containers[0])
    expect(out.spec.template.spec.tolerations).toEqual(data.spec.template.spec.tolerations)
    expect(out.spec.template.spec.affinity).toEqual(data.spec.template.spec.affinity)
    expect(out.metadata.labels).toEqual(data.metadata.labels)
  })

  it('round-trips minReadySeconds; StatefulSet keeps its own untouched', () => {
    const data = liveFromForm(valid())
    data.spec.minReadySeconds = 15
    const form = formFromDeployment(data)
    expect(form.minReadySeconds).toBe('15')
    form.minReadySeconds = '30'
    expect(merge(data, form).spec.minReadySeconds).toBe(30)
    form.minReadySeconds = ''
    expect(merge(data, form).spec.minReadySeconds).toBeUndefined()
    const sts = liveSts()
    sts.spec.minReadySeconds = 5
    const stsForm = formFromDeployment(sts)
    expect(stsForm.minReadySeconds).toBe('')
    expect(merge(sts, stsForm).spec.minReadySeconds).toBe(5)
  })

  it('strips server bookkeeping but keeps the immutable selector and unmodeled Pod fields', () => {
    const data = liveFromForm(valid())
    data.spec.template.spec.serviceAccountName = 'ci-runner'
    data.spec.template.spec.imagePullSecrets = [{ name: 'registry' }]
    data.spec.template.spec.nodeSelector = { disk: 'ssd' }
    data.spec.template.spec.securityContext = { runAsUser: 1000 }
    const out = merge(data, formFromDeployment(data))
    expect(out.status).toBeUndefined()
    expect(out.metadata.resourceVersion).toBeUndefined()
    expect(out.metadata.managedFields).toBeUndefined()
    expect(out.metadata.annotations?.['deployment.kubernetes.io/revision']).toBeUndefined()
    expect(out.spec.selector).toEqual(data.spec.selector)
    expect(out.spec.template.spec.serviceAccountName).toBe('ci-runner')
    expect(out.spec.template.spec.imagePullSecrets).toEqual([{ name: 'registry' }])
    expect(out.spec.template.spec.nodeSelector).toEqual({ disk: 'ssd' })
    expect(out.spec.template.spec.securityContext).toEqual({ runAsUser: 1000 })
  })

  it('keeps valueFrom env entries and envFrom while plain values stay editable', () => {
    const data = liveFromForm(valid())
    const container = data.spec.template.spec.containers[0]
    container.env = [
      { name: 'MODE', value: 'prod' },
      { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'api', key: 'token' } } },
    ]
    container.envFrom = [{ configMapRef: { name: 'shared' } }]
    const kept = deploymentKept(data)
    expect(kept.containers[0].envValueFrom).toBe(1)
    expect(kept.containers[0].envFrom).toBe(true)
    const form = formFromDeployment(data)
    expect(form.containers[0].env).toEqual([{ name: 'MODE', value: 'prod' }])
    form.containers[0].env = [{ name: 'MODE', value: 'staging' }]
    const out = merge(data, form)
    expect(out.spec.template.spec.containers[0].env).toEqual([
      { name: 'MODE', value: 'staging' },
      { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'api', key: 'token' } } },
    ])
    expect(out.spec.template.spec.containers[0].envFrom).toEqual([{ configMapRef: { name: 'shared' } }])
  })

  it('keeps ports with hostPort and gRPC probes untouched, but a form-defined probe replaces them', () => {
    const data = liveFromForm(valid())
    const container = data.spec.template.spec.containers[0]
    container.ports = [{ containerPort: 8080, hostPort: 30080, protocol: 'TCP' }]
    container.livenessProbe = { grpc: { port: 9000 }, periodSeconds: 10 }
    const kept = deploymentKept(data)
    expect(kept.containers[0].ports).toBe(true)
    expect(kept.containers[0].probes).toEqual(['liveness'])
    const form = formFromDeployment(data)
    expect(form.containers[0].ports).toEqual([])
    expect(form.containers[0].liveness.enabled).toBe(false)
    const out = merge(data, form)
    expect(out.spec.template.spec.containers[0].ports).toEqual(container.ports)
    expect(out.spec.template.spec.containers[0].livenessProbe).toEqual(container.livenessProbe)
    form.containers[0].liveness = { ...form.containers[0].liveness, enabled: true, type: 'tcp', port: '9001' }
    const replaced = merge(data, form)
    expect(replaced.spec.template.spec.containers[0].livenessProbe.tcpSocket).toEqual({ port: 9001 })
  })

  it('round-trips multi-condition selectors as one rule; multiple nodeSelectorTerms stay kept', () => {
    const data = liveFromForm(valid())
    data.spec.template.spec.affinity = {
      podAntiAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: [{
          labelSelector: { matchExpressions: [
            { key: 'app', operator: 'In', values: ['checkout-api'] },
            { key: 'tier', operator: 'In', values: ['web'] },
          ] },
          topologyKey: 'kubernetes.io/hostname',
        }],
      },
    }
    expect(deploymentKept(data).affinity).toBe(false)
    const form = formFromDeployment(data)
    expect(form.podAntiAffinity).toEqual([{ mode: 'required', conditions: [
      { key: 'app', operator: 'In', values: 'checkout-api' },
      { key: 'tier', operator: 'In', values: 'web' },
    ], topologyKey: 'kubernetes.io/hostname' }])
    expect(merge(data, form).spec.template.spec.affinity).toEqual(data.spec.template.spec.affinity)
    // 多个 nodeSelectorTerms 是 OR，表单无法表达，仍走 kept。
    data.spec.template.spec.affinity = {
      nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [
        { matchExpressions: [{ key: 'zone', operator: 'In', values: ['a'] }] },
        { matchExpressions: [{ key: 'zone', operator: 'In', values: ['b'] }] },
      ] } },
    }
    expect(deploymentKept(data).affinity).toBe(true)
    expect(formFromDeployment(data).nodeAffinity).toEqual([])
    expect(merge(data, formFromDeployment(data)).spec.template.spec.affinity).toEqual(data.spec.template.spec.affinity)
  })

  it('keeps complex affinity, tolerationSeconds and securityContext extras; privileged stays editable', () => {
    const data = liveFromForm(valid())
    const podSpec = data.spec.template.spec
    podSpec.affinity = {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [{ matchFields: [{ key: 'metadata.name', operator: 'In', values: ['node-1'] }] }],
        },
      },
    }
    podSpec.tolerations = [{ key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 }]
    const container = podSpec.containers[0]
    container.securityContext = { privileged: true, runAsUser: 0, capabilities: { add: ['NET_ADMIN'] } }
    const kept = deploymentKept(data)
    expect(kept.affinity).toBe(true)
    expect(kept.tolerations).toBe(true)
    const form = formFromDeployment(data)
    expect(form.nodeAffinity).toEqual([])
    expect(form.tolerations).toEqual([])
    expect(form.containers[0].privileged).toBe(true)
    form.containers[0].privileged = false
    const out = merge(data, form)
    expect(out.spec.template.spec.affinity).toEqual(podSpec.affinity)
    expect(out.spec.template.spec.tolerations).toEqual(podSpec.tolerations)
    expect(out.spec.template.spec.containers[0].securityContext).toEqual({ runAsUser: 0, capabilities: { add: ['NET_ADMIN'] } })
  })

  it('keeps volumes with extra detail and their mounts; form volumes stay editable', () => {
    const data = liveFromForm(valid())
    const podSpec = data.spec.template.spec
    podSpec.volumes = [
      { name: 'cache', emptyDir: {} },
      { name: 'scratch', emptyDir: { sizeLimit: '1Gi' } },
    ]
    podSpec.containers[0].volumeMounts = [
      { name: 'cache', mountPath: '/cache' },
      { name: 'scratch', mountPath: '/scratch' },
    ]
    const kept = deploymentKept(data)
    expect(kept.volumes).toEqual(['scratch'])
    const form = formFromDeployment(data)
    expect(form.containers[0].volumes).toEqual([{ type: 'emptyDir', name: 'cache', source: '', mountPath: '/cache', subPath: '' }])
    form.containers[0].volumes = []
    const out = merge(data, form)
    expect(out.spec.template.spec.volumes).toEqual([{ name: 'scratch', emptyDir: { sizeLimit: '1Gi' } }])
    expect(out.spec.template.spec.containers[0].volumeMounts).toEqual([{ name: 'scratch', mountPath: '/scratch' }])
  })

  it('pre-fills exact quantities in the form units but preserves their original representation', () => {
    const data = liveFromForm(valid())
    const container = data.spec.template.spec.containers[0]
    container.resources = { limits: { cpu: '1500m', memory: '1Gi', 'ephemeral-storage': '2Gi' }, requests: { cpu: '250m', memory: '512Mi' } }
    const form = formFromDeployment(data)
    expect(form.containers[0].cpuLimit).toBe('1.5')
    expect(form.containers[0].memLimit).toBe('1024')
    expect(form.containers[0].ephLimit).toBe('2')
    expect(form.containers[0].cpuRequest).toBe('0.25')
    const out = merge(data, form)
    expect(out.spec.template.spec.containers[0].resources).toEqual(container.resources)
    // Odd quantities keep the whole resources block untouched.
    container.resources = { limits: { cpu: '1e3', memory: '512Mi' } }
    expect(deploymentKept(data).containers[0].resources).toBe(true)
    const keptForm = formFromDeployment(data)
    expect(keptForm.containers[0].cpuLimit).toBe('')
    expect(merge(data, keptForm).spec.template.spec.containers[0].resources).toEqual(container.resources)
  })

  it('only writes the quantities changed in the form, including additions and removals', () => {
    const data = liveFromForm(valid())
    const container = data.spec.template.spec.containers[0]
    container.resources = {
      limits: { cpu: '2', memory: '2Gi', 'ephemeral-storage': '2048Mi', 'example.com/device': '1' },
      requests: { cpu: 1, memory: '1Gi' },
    }
    const form = formFromDeployment(data)
    form.containers[0].cpuLimit = '1.5'
    form.containers[0].memRequest = ''
    form.containers[0].ephRequest = '1'
    expect(editIssue(data, form)).toBeUndefined()
    expect(merge(data, form).spec.template.spec.containers[0].resources).toEqual({
      limits: { cpu: '1500m', memory: '2Gi', 'ephemeral-storage': '2048Mi', 'example.com/device': '1' },
      requests: { cpu: 1, 'ephemeral-storage': '1Gi' },
    })
  })

  it('round-trips the TZ environment variable and preserves sidecar restartPolicy', () => {
    const form = valid()
    form.containers[0].timezone = 'Asia/Shanghai'
    form.containers.push({ ...form.containers[0], name: 'sidecar', init: true })
    const data = liveFromForm(form)
    data.spec.template.spec.initContainers[0].restartPolicy = 'Always'
    const back = formFromDeployment(data)
    expect(back.containers[0].timezone).toBe('Asia/Shanghai')
    // TZ is owned by the Time zone select, not the env editor rows.
    expect(back.containers[0].env).toEqual([])
    expect(back.containers[1].init).toBe(true)
    expect(back.containers[0].volumes).toEqual([])
    const out = merge(data, back)
    expect(out.spec.template.spec.initContainers[0].restartPolicy).toBe('Always')
    expect(out.spec.template.spec.volumes).toBeUndefined()
    expect(out.spec.template.spec.containers[0].env).toEqual([{ name: 'TZ', value: 'Asia/Shanghai' }])
    // Clearing the select removes TZ entirely.
    back.containers[0].timezone = ''
    expect(merge(data, back).spec.template.spec.containers[0].env).toBeUndefined()
  })

  it('keeps a Secret-referenced TZ out of the select and blocks overriding it', () => {
    const data = liveFromForm(valid())
    data.spec.template.spec.containers[0].env = [{ name: 'TZ', valueFrom: { secretKeyRef: { name: 'tz-secret', key: 'zone' } } }]
    expect(deploymentKept(data).containers[0].timezoneKept).toBe(true)
    const back = formFromDeployment(data)
    expect(back.containers[0].timezone).toBe('')
    expect(merge(data, back).spec.template.spec.containers[0].env).toEqual(data.spec.template.spec.containers[0].env)
    back.containers[0].timezone = 'Asia/Shanghai'
    expect(editIssue(data, back)).toContain('YAML step')
  })

  it('rejects TZ typed into the env editor (owned by the Time zone select)', () => {
    const form = valid()
    form.containers[0].env = [{ name: 'TZ', value: 'UTC' }]
    expect(editIssue(liveFromForm(valid()), form)).toContain('Time zone field')
  })

  it('keeps a legacy localtime hostPath mount unchanged (no longer modeled)', () => {
    const data = liveFromForm(valid())
    data.spec.template.spec.volumes = [{ name: 'localtime', hostPath: { path: '/etc/localtime' } }]
    data.spec.template.spec.containers[0].volumeMounts = [{ name: 'localtime', mountPath: '/etc/localtime', readOnly: true }]
    expect(deploymentKept(data).volumes).toContain('localtime')
    const back = formFromDeployment(data)
    expect(back.containers[0].volumes).toEqual([])
    const out = merge(data, back)
    expect(out.spec.template.spec.volumes).toEqual([{ name: 'localtime', hostPath: { path: '/etc/localtime' } }])
    expect(out.spec.template.spec.containers[0].volumeMounts).toEqual([{ name: 'localtime', mountPath: '/etc/localtime', readOnly: true }])
  })
})

describe('editIssue', () => {
  it('blocks Pod label edits that would break the immutable selector', () => {
    const data = liveFromForm(valid())
    const form = formFromDeployment(data)
    expect(editIssue(data, form)).toBeUndefined()
    form.podLabels = form.podLabels.filter((row) => row.key !== 'app')
    expect(editIssue(data, form)).toContain('immutable')
  })

  it('blocks reusing a kept volume name and defers matchExpressions selectors to YAML', () => {
    const data = liveFromForm(valid())
    data.spec.template.spec.volumes = [{ name: 'scratch', emptyDir: { sizeLimit: '1Gi' } }]
    const form = formFromDeployment(data)
    form.containers[0].volumes = [{ type: 'emptyDir', name: 'scratch', source: '', mountPath: '/scratch', subPath: '' }]
    expect(editIssue(data, form)).toContain('already used')
    data.spec.selector.matchExpressions = [{ key: 'app', operator: 'In', values: ['checkout-api'] }]
    expect(editIssue(data, formFromDeployment(data))).toContain('matchExpressions')
  })
})

// StatefulSet 夹具：在 Deployment 基础上换成 STS 专属字段（表单均不建模）。
const liveSts = (): any => {
  const data = liveFromForm(valid())
  data.kind = 'StatefulSet'
  delete data.spec.strategy
  data.spec.serviceName = 'checkout-api-headless'
  data.spec.podManagementPolicy = 'OrderedReady'
  data.spec.updateStrategy = { type: 'RollingUpdate', rollingUpdate: { partition: 1 } }
  data.spec.volumeClaimTemplates = [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } } }]
  return data
}

describe('StatefulSet edit', () => {
  it('round-trips without touching STS-only settings or writing spec.strategy', () => {
    const data = liveSts()
    const form = formFromDeployment(data)
    expect(form.strategy).toBe(false)
    form.replicas = '3'
    form.containers[0].image = 'nginx:1.28'
    const out = merge(data, form)
    expect(out.kind).toBe('StatefulSet')
    expect(out.spec.replicas).toBe(3)
    expect(out.spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(out.spec.strategy).toBeUndefined()
    expect(out.spec.serviceName).toBe('checkout-api-headless')
    expect(out.spec.podManagementPolicy).toBe('OrderedReady')
    expect(out.spec.updateStrategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { partition: 1 } })
    expect(out.spec.volumeClaimTemplates).toEqual(data.spec.volumeClaimTemplates)
    expect(out.spec.selector).toEqual(data.spec.selector)
  })

  it('discloses volumeClaimTemplates as kept and blocks form volume name collisions', () => {
    const data = liveSts()
    expect(deploymentKept(data).volumes).toEqual(['data'])
    const form = formFromDeployment(data)
    expect(editIssue(data, form)).toBeUndefined()
    form.containers[0].volumes = [{ type: 'emptyDir', name: 'data', source: '', mountPath: '/data', subPath: '' }]
    expect(editIssue(data, form)).toContain('already used')
  })

  it('names the StatefulSet in selector guard messages', () => {
    const data = liveSts()
    const form = formFromDeployment(data)
    form.podLabels = form.podLabels.filter((row) => row.key !== 'app')
    expect(editIssue(data, form)).toContain('the StatefulSet selector is immutable')
    data.spec.selector.matchExpressions = [{ key: 'app', operator: 'In', values: ['checkout-api'] }]
    expect(editIssue(data, formFromDeployment(data))).toContain('This StatefulSet selects Pods with matchExpressions')
  })
})

// 内联 Rollout 夹具：canary strategy 无 .type，表单不建模 → 合并时原样保留。
const liveRollout = (): any => {
  const data = liveFromForm(valid())
  data.apiVersion = 'argoproj.io/v1alpha1'
  data.kind = 'Rollout'
  data.spec.strategy = {
    canary: {
      steps: [{ setWeight: 25 }, { pause: {} }, { setWeight: 75 }, { pause: {} }],
      trafficRouting: { alb: { ingress: 'checkout-api' } },
    },
  }
  return data
}

describe('inline Rollout edit', () => {
  it('round-trips without touching the canary strategy or writing workloadRef', () => {
    const data = liveRollout()
    const form = formFromDeployment(data)
    expect(form.strategy).toBe(false)
    form.replicas = '3'
    form.containers[0].image = 'nginx:1.28'
    const out = merge(data, form)
    expect(out.kind).toBe('Rollout')
    expect(out.apiVersion).toBe('argoproj.io/v1alpha1')
    expect(out.spec.replicas).toBe(3)
    expect(out.spec.template.spec.containers[0].image).toBe('nginx:1.28')
    expect(out.spec.strategy).toEqual(data.spec.strategy)
    expect(out.spec.workloadRef).toBeUndefined()
    expect(out.spec.selector).toEqual(data.spec.selector)
    expect(out.status).toBeUndefined()
  })

  it('names the Rollout in selector guard messages', () => {
    const data = liveRollout()
    const form = formFromDeployment(data)
    form.podLabels = form.podLabels.filter((row) => row.key !== 'app')
    expect(editIssue(data, form)).toContain('the Rollout selector is immutable')
    data.spec.selector.matchExpressions = [{ key: 'app', operator: 'In', values: ['checkout-api'] }]
    expect(editIssue(data, formFromDeployment(data))).toContain('This Rollout selects Pods with matchExpressions')
  })
})