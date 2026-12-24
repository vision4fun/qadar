import yaml from 'yaml'
import { describe, expect, it } from 'vitest'
import {
  buildManifests, defaultContainer, defaultForm, formIssue, parseCommand, stepIssue,
  type DeploymentForm,
} from './deploymentForm'

const valid = (): DeploymentForm => {
  const form = defaultForm('prod')
  form.name = 'checkout-api'
  form.containers[0].image = 'nginx:1.27'
  return form
}

const parse = (form: DeploymentForm) => yaml.parseAllDocuments(buildManifests(form)).map((d) => d.toJS())

describe('deploymentForm validation', () => {
  it('accepts a minimal form and rejects bad names, replicas and namespaces', () => {
    expect(formIssue(valid())).toBeUndefined()
    const form = valid()
    form.name = 'Invalid_Name'
    expect(stepIssue(form, 1)).toContain('lowercase')
    form.name = '-lead'
    expect(stepIssue(form, 1)).toBeTruthy()
    form.name = 'web'
    form.replicas = '1.5'
    expect(stepIssue(form, 1)).toContain('whole number')
    form.replicas = '2'
    form.namespace = ''
    expect(stepIssue(form, 1)).toContain('namespace')
  })

  it('treats the app group as optional but validates it as a label value', () => {
    const form = valid()
    expect(stepIssue(form, 1)).toBeUndefined()
    form.appGroup = 'shop'
    expect(stepIssue(form, 1)).toBeUndefined()
    form.appGroup = '-lead'
    expect(stepIssue(form, 1)).toContain('Application group')
    form.appGroup = 'x'.repeat(64)
    expect(stepIssue(form, 1)).toContain('Application group')
    form.appGroup = 'shop_suite.v2'
    expect(stepIssue(form, 1)).toBeUndefined()
  })

  it('validates containers, probes, volumes and env rows on step 2', () => {
    const form = valid()
    form.containers[0].image = ''
    expect(stepIssue(form, 2)).toContain('container image')
    form.containers[0].image = 'nginx:1.27'
    form.containers[0].readiness = { ...form.containers[0].readiness, enabled: true, port: 'not-a-port' }
    expect(stepIssue(form, 2)).toContain('readiness')
    form.containers[0].readiness.enabled = false
    form.containers[0].volumes = [{ type: 'pvc', name: 'data', source: '', mountPath: '/data', subPath: '' }]
    expect(stepIssue(form, 2)).toContain('PersistentVolumeClaim')
    form.containers[0].volumes[0].source = 'data-claim'
    form.containers[0].volumes[0].mountPath = 'data'
    expect(stepIssue(form, 2)).toContain('absolute')
    form.containers[0].volumes = []
    form.containers[0].env = [{ name: '', value: 'x' }]
    expect(stepIssue(form, 2)).toContain('environment variable')
    form.containers[0].env = []
    form.containers.push({ ...defaultContainer(1), image: 'busybox', name: 'container-1' })
    expect(stepIssue(form, 2)).toContain('unique')
  })

  it('validates strategy values, affinity and tolerations on step 3', () => {
    const form = valid()
    form.strategy = true
    form.maxSurge = 'soon'
    expect(stepIssue(form, 3)).toContain('Max surge')
    form.maxSurge = '25%'
    form.minReadySeconds = '1.5'
    expect(stepIssue(form, 3)).toContain('Min ready seconds')
    form.minReadySeconds = ''
    form.strategy = false
    form.podAffinity = [{ mode: 'required', conditions: [{ key: 'app', operator: 'In', values: '' }], topologyKey: 'kubernetes.io/hostname' }]
    expect(stepIssue(form, 3)).toContain('at least one value')
    form.podAffinity = []
    form.tolerations = [{ key: '', operator: 'Equal', value: 'x', effect: 'NoSchedule' }]
    expect(stepIssue(form, 3)).toContain('Equal needs a key')
    form.tolerations = [{ key: '', operator: 'Exists', value: '', effect: 'NoSchedule' }]
    expect(stepIssue(form, 3)).toBeUndefined()
  })
})

describe('deploymentForm manifest generation', () => {
  it('builds a self-consistent minimal Deployment', () => {
    const [deployment] = parse(valid())
    expect(deployment.apiVersion).toBe('apps/v1')
    expect(deployment.spec.selector.matchLabels).toEqual({ app: 'checkout-api' })
    expect(deployment.spec.template.metadata.labels).toEqual({ app: 'checkout-api' })
    expect(deployment.spec.template.spec.containers).toHaveLength(1)
    expect(deployment.spec.template.spec.volumes).toBeUndefined()
    expect(deployment.spec.strategy).toBeUndefined()
  })

  it('emits minReadySeconds for both strategies and omits it when empty', () => {
    const form = valid()
    form.strategy = true
    form.strategyType = 'Recreate'
    form.minReadySeconds = '10'
    const [recreate] = parse(form)
    expect(recreate.spec.strategy).toEqual({ type: 'Recreate' })
    expect(recreate.spec.minReadySeconds).toBe(10)
    form.strategyType = 'RollingUpdate'
    expect(parse(form)[0].spec.minReadySeconds).toBe(10)
    form.minReadySeconds = ''
    expect(parse(form)[0].spec.minReadySeconds).toBeUndefined()
  })

  it('maps every wizard surface onto the manifest', () => {
    const form = valid()
    form.labels = [{ key: 'team', value: 'payments' }]
    form.annotations = [{ key: 'note', value: 'hello' }]
    form.podLabels = [{ key: 'tier', value: 'backend' }]
    form.podAnnotations = [{ key: 'prometheus.io/scrape', value: 'true' }]
    const c = form.containers[0]
    c.cpuLimit = '0.5'; c.memLimit = '512'; c.ephLimit = '2'
    c.cpuRequest = '0.25'; c.memRequest = '256'
    c.gpu = 'exclusive'; c.gpuCount = '1'
    c.stdin = true; c.tty = true; c.privileged = true
    c.timezone = 'Asia/Shanghai'
    c.ports = [{ name: 'http', port: '8080', protocol: 'TCP' }]
    c.env = [{ name: 'MODE', value: 'prod' }]
    c.readiness = { ...c.readiness, enabled: true, type: 'http', path: '/healthz', port: '8080', delay: '5' }
    c.liveness = { ...c.liveness, enabled: true, type: 'exec', command: '["cat","/tmp/healthy"]' }
    c.command = '["/bin/sh","-c"]'
    c.args = '--log_dir=/test --batch_size=150'
    c.postStart = 'echo hello world'
    c.preStop = 'sleep 5'
    c.volumes = [
      { type: 'emptyDir', name: 'cache', source: '', mountPath: '/cache', subPath: '' },
      { type: 'hostPath', name: 'host-data', source: '/data', mountPath: '/data', subPath: 'sub' },
      { type: 'pvc', name: 'claim-data', source: 'data-claim', mountPath: '/var/lib', subPath: '' },
    ]
    form.containers.push({ ...defaultContainer(1), name: 'setup', image: 'busybox', init: true, command: 'sleep 1' })
    form.strategy = true
    form.nodeAffinity = [
      { mode: 'required', conditions: [{ key: 'zone', operator: 'In', values: 'a, b' }], topologyKey: '' },
      { mode: 'preferred', conditions: [{ key: 'disk', operator: 'Exists', values: '' }], topologyKey: '' },
    ]
    form.podAntiAffinity = [{ mode: 'required', conditions: [{ key: 'app', operator: 'In', values: 'checkout-api' }], topologyKey: 'kubernetes.io/hostname' }]
    form.tolerations = [{ key: 'dedicated', operator: 'Equal', value: 'payments', effect: 'NoSchedule' }]

    const [deployment] = parse(form)
    expect(deployment.metadata.labels).toEqual({ app: 'checkout-api', team: 'payments' })
    expect(deployment.metadata.annotations).toEqual({ note: 'hello' })
    expect(deployment.spec.strategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } })
    const pod = deployment.spec.template
    expect(pod.metadata.labels).toEqual({ app: 'checkout-api', tier: 'backend' })
    expect(pod.metadata.annotations).toEqual({ 'prometheus.io/scrape': 'true' })
    const main = pod.spec.containers[0]
    expect(main.resources).toEqual({
      limits: { cpu: '500m', memory: '512Mi', 'ephemeral-storage': '2Gi', 'nvidia.com/gpu': '1' },
      requests: { cpu: '250m', memory: '256Mi' },
    })
    expect(main.stdin).toBe(true)
    expect(main.tty).toBe(true)
    expect(main.securityContext).toEqual({ privileged: true })
    expect(main.ports).toEqual([{ name: 'http', containerPort: 8080, protocol: 'TCP' }])
    expect(main.env).toEqual([{ name: 'MODE', value: 'prod' }, { name: 'TZ', value: 'Asia/Shanghai' }])
    expect(main.readinessProbe.httpGet).toEqual({ path: '/healthz', port: 8080 })
    expect(main.readinessProbe.initialDelaySeconds).toBe(5)
    expect(main.livenessProbe.exec.command).toEqual(['cat', '/tmp/healthy'])
    expect(main.command).toEqual(['/bin/sh', '-c'])
    expect(main.args).toEqual(['--log_dir=/test', '--batch_size=150'])
    expect(main.lifecycle).toEqual({
      postStart: { exec: { command: ['echo', 'hello', 'world'] } },
      preStop: { exec: { command: ['sleep', '5'] } },
    })
    expect(main.volumeMounts).toEqual([
      { name: 'cache', mountPath: '/cache' },
      { name: 'host-data', mountPath: '/data', subPath: 'sub' },
      { name: 'claim-data', mountPath: '/var/lib', readOnly: false },
    ])
    expect(pod.spec.initContainers).toEqual([{
      name: 'setup', image: 'busybox', imagePullPolicy: 'IfNotPresent', command: ['sleep', '1'],
    }])
    expect(pod.spec.volumes).toEqual([
      { name: 'cache', emptyDir: {} },
      { name: 'host-data', hostPath: { path: '/data' } },
      { name: 'claim-data', persistentVolumeClaim: { claimName: 'data-claim' } },
    ])
    expect(pod.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions)
      .toEqual([{ key: 'zone', operator: 'In', values: ['a', 'b'] }])
    expect(pod.spec.affinity.nodeAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].preference.matchExpressions)
      .toEqual([{ key: 'disk', operator: 'Exists' }])
    expect(pod.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution[0]).toEqual({
      labelSelector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['checkout-api'] }] },
      topologyKey: 'kubernetes.io/hostname',
    })
    expect(pod.spec.tolerations).toEqual([{ key: 'dedicated', operator: 'Equal', value: 'payments', effect: 'NoSchedule' }])
  })

  it('ANDs multiple conditions of one rule inside a single selector', () => {
    const form = valid()
    form.nodeAffinity = [{ mode: 'required', conditions: [
      { key: 'kubernetes.io/os', operator: 'In', values: 'linux' },
      { key: 'disk', operator: 'In', values: 'ssd' },
    ], topologyKey: '' }]
    form.podAntiAffinity = [{ mode: 'required', conditions: [
      { key: 'app', operator: 'In', values: 'checkout-api' },
      { key: 'tier', operator: 'In', values: 'web' },
    ], topologyKey: 'kubernetes.io/hostname' }]
    const [deployment] = parse(form)
    const affinity = deployment.spec.template.spec.affinity
    expect(affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms).toEqual([{
      matchExpressions: [
        { key: 'kubernetes.io/os', operator: 'In', values: ['linux'] },
        { key: 'disk', operator: 'In', values: ['ssd'] },
      ],
    }])
    expect(affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution).toEqual([{
      labelSelector: { matchExpressions: [
        { key: 'app', operator: 'In', values: ['checkout-api'] },
        { key: 'tier', operator: 'In', values: ['web'] },
      ] },
      topologyKey: 'kubernetes.io/hostname',
    }])
    // 第二条条件缺值同样被校验拦截。
    form.podAntiAffinity[0].conditions[1].values = ''
    expect(stepIssue(form, 3)).toContain('at least one value')
  })

  it('stamps the app group as app.kubernetes.io/name on the Deployment and Pods', () => {
    const form = valid()
    form.appGroup = 'shop'
    const [deployment] = parse(form)
    expect(deployment.metadata.labels).toEqual({ app: 'checkout-api', 'app.kubernetes.io/name': 'shop' })
    expect(deployment.spec.template.metadata.labels).toEqual({ app: 'checkout-api', 'app.kubernetes.io/name': 'shop' })
    // The selector stays derived from the name, never from the group.
    expect(deployment.spec.selector.matchLabels).toEqual({ app: 'checkout-api' })
    // Manual labels keep the final say over the generated group label.
    form.labels = [{ key: 'app.kubernetes.io/name', value: 'custom' }]
    const [overridden] = parse(form)
    expect(overridden.metadata.labels['app.kubernetes.io/name']).toBe('custom')
    // Empty group leaves the manifest untouched.
    form.appGroup = '  '
    form.labels = []
    const [plain] = parse(form)
    expect(plain.metadata.labels).toEqual({ app: 'checkout-api' })
  })

  it('parses commands as JSON arrays or shell-ish strings', () => {
    expect(parseCommand('["sleep","3600"]')).toEqual(['sleep', '3600'])
    expect(parseCommand('sleep 3600')).toEqual(['sleep', '3600'])
    expect(parseCommand('  ')).toEqual([])
    expect(parseCommand('[broken')).toEqual(['[broken'])
  })
})

describe('deploymentForm Secret environment references', () => {
  it('emits envFrom secretRef and env secretKeyRef without ever carrying values', () => {
    const form = valid()
    const c = form.containers[0]
    c.env = [{ name: 'MODE', value: 'prod' }, { name: 'PASSWORD', secret: 'db-creds', key: 'password' }]
    c.secretEnvFrom = [{ secret: 'db-creds', prefix: 'DB_' }, { secret: 'api-keys', prefix: '' }]
    const [deployment] = parse(form)
    const main = deployment.spec.template.spec.containers[0]
    expect(main.env).toEqual([
      { name: 'MODE', value: 'prod' },
      { name: 'PASSWORD', valueFrom: { secretKeyRef: { name: 'db-creds', key: 'password' } } },
    ])
    expect(main.envFrom).toEqual([
      { prefix: 'DB_', secretRef: { name: 'db-creds' } },
      { secretRef: { name: 'api-keys' } },
    ])
    // Untouched empty rows never reach the manifest.
    c.secretEnvFrom = [{ secret: '', prefix: '' }]
    c.env = [{ name: 'MODE', value: 'prod' }, { name: '', secret: '', key: '' }]
    const [clean] = parse(form)
    expect(clean.spec.template.spec.containers[0].env).toEqual([{ name: 'MODE', value: 'prod' }])
    expect(clean.spec.template.spec.containers[0].envFrom).toBeUndefined()
  })

  it('validates Secret rows on step 2', () => {
    const form = valid()
    const c = form.containers[0]
    // Empty rows are tolerated — the editor may leave a blank line behind.
    c.secretEnvFrom = [{ secret: '', prefix: '' }]
    c.env = [{ name: '', secret: '', key: '' }]
    expect(stepIssue(form, 2)).toBeUndefined()
    c.secretEnvFrom = [{ secret: '', prefix: 'DB_' }]
    expect(stepIssue(form, 2)).toContain('envFrom needs a credential')
    c.secretEnvFrom = [{ secret: 'db-creds', prefix: '9bad' }]
    expect(stepIssue(form, 2)).toContain('prefix')
    c.secretEnvFrom = [{ secret: 'db-creds', prefix: 'DB_' }]
    expect(stepIssue(form, 2)).toBeUndefined()
    c.env = [{ name: 'PASSWORD', secret: '', key: '' }]
    expect(stepIssue(form, 2)).toContain('needs a credential')
    c.env = [{ name: 'PASSWORD', secret: 'db-creds', key: '' }]
    expect(stepIssue(form, 2)).toContain('needs a key')
    c.env = [{ name: '', secret: 'db-creds', key: 'password' }]
    expect(stepIssue(form, 2)).toContain('needs a name')
    c.env = [{ name: 'PASSWORD', secret: 'db-creds', key: 'password' }]
    expect(stepIssue(form, 2)).toBeUndefined()
  })
})