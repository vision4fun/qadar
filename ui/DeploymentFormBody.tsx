// 引导式 Deployment 表单主体：创建与编辑对话框共用同一布局（ACK 控制台
// 配置项同款，基本信息 / 容器配置（多容器）/ 高级配置同屏滚动）。
// HPA 不在表单范围（独立资源，Radar 原生管理）。
// edit 模式（传入 kept）下：名称/命名空间只读，
// 表单无法忠实表达的部分（kept 标记）显示"原样保留"提示而非可编辑控件，
// 合并生成时这些部分取自实时对象，见 deploymentForm.ts 的 mergeDeployment。
import { useState } from 'react'
import { ChevronDown, Plus } from 'lucide-react'
import { useNamespaces } from '@radar-web/api/client'
import {
  APP_WORKLOADS, appSelectorKey, defaultContainer, governingServiceName, timezoneOptions,
  type AppWorkloadKind, type ContainerForm, type DeploymentForm, type DeploymentKept, type FormWorkloadKind,
} from './deploymentForm'
import {
  AffinityEditor, CheckField, FIELD, Field, HelpTip, KvEditor, PortsEditor, ProbeEditor,
  ResourceFields, SectionCard, SelectField, TextField, TolerationsEditor, VolumesEditor,
} from './deploymentFields'
import { AcrImagePicker } from './AcrImagePicker'
import { SecretEnvEditor, EnvVarsEditor } from './SecretEnvEditor'

const KEPT_HINT = 'text-xs text-theme-text-tertiary'

// 高级属性（GPU/stdin/tty/特权/初始化容器）不常用，默认折叠；
// 当前容器已配置任一项时自动展开，避免编辑时藏住存量设置。
function AdvancedProperties({ container, setContainer, resourcesKept, timezoneKept }: {
  container: ContainerForm
  setContainer: (patch: Partial<ContainerForm>) => void
  resourcesKept: boolean
  timezoneKept: boolean
}) {
  const [open, setOpen] = useState(container.gpu !== 'none' || container.stdin || container.tty || container.privileged || container.init || container.timezone !== '')
  return (
    <section className="rounded-lg border border-theme-border p-3">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-1.5 text-xs font-semibold text-theme-text-primary">
        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? '' : '-rotate-90'}`} />
        Advanced properties
        <HelpTip text="Rarely used per-container settings. They stay available here without cluttering the main form." />
      </button>
      <div className={open ? 'mt-2 space-y-2' : 'hidden'}>
        {!resourcesKept && (
          <div className="grid gap-2 sm:grid-cols-2">
            <SelectField label="GPU resources" value={container.gpu} onChange={(gpu) => setContainer({ gpu })} options={[
              { value: 'none', label: 'Not used' },
              { value: 'exclusive', label: 'Exclusive GPU (nvidia.com/gpu)' },
              { value: 'shared', label: 'Shared GPU (aliyun.com/gpu-mem)' },
            ]} />
            {container.gpu !== 'none' && <TextField label={container.gpu === 'exclusive' ? 'GPU count' : 'GPU memory (GiB)'} value={container.gpuCount} onChange={(gpuCount) => setContainer({ gpuCount })} type="number" />}
          </div>
        )}
        <div className="flex flex-wrap gap-4">
          <CheckField label="stdin" checked={container.stdin} onChange={(stdin) => setContainer({ stdin })} hint="Allocates a stdin buffer for the container. Needed for interactive processes that read input; usually paired with tty." />
          <CheckField label="tty" checked={container.tty} onChange={(tty) => setContainer({ tty })} hint="Allocates a TTY so the container can run interactive shells. Requires stdin to be useful." />
          <CheckField label="Privileged container" checked={container.privileged} onChange={(privileged) => setContainer({ privileged })} hint="Grants the container nearly all host capabilities and device access, bypassing most isolation. Only use it for trusted system-level workloads such as node agents." />
          <CheckField label="Run as init container" checked={container.init} onChange={(init) => setContainer({ init })} hint="Runs this container to completion before the regular containers start, in the order listed. Use it for one-time setup such as migrations or waiting for a dependency." />
        </div>
        {timezoneKept ? (
          <p className={KEPT_HINT}>TZ references a Secret or ConfigMap and stays unchanged. Edit it in the YAML step.</p>
        ) : (
          <SelectField label="Time zone" value={container.timezone} onChange={(timezone) => setContainer({ timezone })} options={timezoneOptions(container.timezone)} hint="Sets the TZ environment variable on this container (e.g. Asia/Shanghai). Leave as Default to use the image default; no hostPath mount is required." />
        )}
      </div>
    </section>
  )
}

export function DeploymentFormBody({ form, set, containerIndex, setContainerIndex, idPrefix, kept, workloadKind = 'Deployment', onWorkloadKindChange, replicaLock }: {
  form: DeploymentForm
  set: (patch: Partial<DeploymentForm>) => void
  containerIndex: number
  setContainerIndex: (index: number) => void
  /** DOM id 前缀：gw-create-deployment / gw-edit-deployment。 */
  idPrefix: string
  /** 编辑模式：实时对象中表单无法表达、将原样保留的部分。 */
  kept?: DeploymentKept
  workloadKind?: FormWorkloadKind
  /** 只有创建时可选择工作负载类型。 */
  onWorkloadKindChange?: (kind: AppWorkloadKind) => void
  replicaLock?: { value: string; reason: string }
}) {
  const availableNamespaces = useNamespaces()
  const stateful = workloadKind === 'StatefulSet'
  const daemon = workloadKind === 'DaemonSet'
  const selectorKey = !kept && (stateful || daemon) ? appSelectorKey(workloadKind) : undefined
  const index = Math.min(containerIndex, form.containers.length - 1)
  const container = form.containers[index]
  const setContainer = (patch: Partial<ContainerForm>) => set({
    containers: form.containers.map((c, i) => (i === index ? { ...c, ...patch } : c)),
  })
  const containerKept = kept?.containers.find((item) => item.name === container.name)
  const probeHint = (kind: 'liveness' | 'readiness' | 'startup') => containerKept?.probes.includes(kind)
    ? <p className={KEPT_HINT}>The existing probe uses settings this form cannot show. It stays unchanged unless you enable and define a replacement.</p>
    : null

  return (
    <div className="space-y-4">
      <h3 className="text-sm font-semibold text-theme-text-primary">Basic information</h3>
      <div className="space-y-3">
          <TextField id={`${idPrefix}-app-group`} label="Application group" value={form.appGroup} onChange={(appGroup) => set({ appGroup })} placeholder="shop" hint="Optional. Sets app.kubernetes.io/name on the workload and its Pods; workloads with the same group in this namespace are grouped as one application." />
          <div className="grid gap-3 sm:grid-cols-2">
            {kept ? (
              <Field label="Application name"><div className={`${FIELD} text-theme-text-tertiary`}>{form.name}</div></Field>
            ) : (
              <TextField id={`${idPrefix}-name`} label="Application name" value={form.name} onChange={(name) => set({ name })} placeholder="checkout-api" hint="1–63 characters: lowercase letters, digits and hyphens; must not start with a hyphen." />
            )}
            {kept ? (
              <Field label="Namespace"><div className={`${FIELD} text-theme-text-tertiary`}>{form.namespace}</div></Field>
            ) : (
              <TextField id={`${idPrefix}-namespace`} label="Namespace" value={form.namespace} onChange={(namespace) => set({ namespace })} placeholder="Choose a namespace" list={`${idPrefix}-namespaces`} />
            )}
            {onWorkloadKindChange ? (
              <SelectField<AppWorkloadKind> label="Workload type" value={workloadKind === 'Rollout' ? 'Deployment' : workloadKind} onChange={onWorkloadKindChange} options={Object.keys(APP_WORKLOADS).map((kind) => ({ value: kind as AppWorkloadKind, label: kind }))} />
            ) : (
              <Field label="Type"><div className={`${FIELD} text-theme-text-tertiary`}>{stateful ? 'Stateful (StatefulSet)' : daemon ? 'Per node (DaemonSet)' : workloadKind === 'Rollout' ? 'Rollout (Argo)' : 'Stateless (Deployment)'}</div></Field>
            )}
            {daemon ? <p className={`${KEPT_HINT} self-center`}>DaemonSet runs one Pod on each eligible node. Use node affinity and tolerations to control placement.</p> : (
              <TextField
                id={`${idPrefix}-replicas`}
                label="Replicas"
                value={replicaLock?.value ?? form.replicas}
                onChange={(replicas) => { if (!replicaLock) set({ replicas }) }}
                type="number"
                disabled={Boolean(replicaLock)}
                describedBy={replicaLock ? `${idPrefix}-replicas-reason` : undefined}
              />
            )}
          </div>
          {!kept && stateful && (
            <SectionCard title="Governing Service" hint="A headless Service gives StatefulSet Pods stable DNS names. Use a separate Service for application traffic.">
              <div className="grid gap-2 sm:grid-cols-2">
                <SelectField label="Governing Service mode" value={form.governingServiceMode} onChange={(governingServiceMode) => set({ governingServiceMode, governingServiceName: '' })} options={[
                  { value: 'create', label: 'Create headless Service' },
                  { value: 'existing', label: 'Use existing headless Service' },
                ]} />
                <TextField id={`${idPrefix}-service-name`} label="Governing Service name" value={form.governingServiceName} onChange={(governingServiceName) => set({ governingServiceName })} placeholder={governingServiceName({ ...form, governingServiceName: '' }) || 'Enter the Service name'} />
              </div>
              {form.governingServiceMode === 'existing' && <p className={KEPT_HINT}>The Service must already exist in this namespace and select this StatefulSet’s Pods. It is not modified by this form.</p>}
            </SectionCard>
          )}
          {selectorKey && <p className={KEPT_HINT}>Generated Pod selector label: <code>{selectorKey}={form.name.trim() || '…'}</code></p>}
          {replicaLock && <p id={`${idPrefix}-replicas-reason`} className={KEPT_HINT}>{replicaLock.reason}</p>}
          {!kept && (
            <datalist id={`${idPrefix}-namespaces`}>
              {(availableNamespaces.data ?? []).map((item) => <option key={item.name} value={item.name} />)}
            </datalist>
          )}
          {!kept && availableNamespaces.isError && <p className="text-xs text-theme-text-tertiary">Namespace suggestions could not be read. You can enter a name directly; access is checked at manifest review.</p>}
          {/* 工作负载级与 Pod 级元数据并排两个区域，各自附说明区分作用对象 */}
          <div className="grid gap-3 lg:grid-cols-2">
            <SectionCard title="Workload labels and annotations" hint={`On the ${workloadKind} object itself: use them to organize and filter workloads. They never appear on Pods.`}>
              <div className="space-y-1"><span className="text-xs font-medium text-theme-text-secondary">Labels</span><KvEditor rows={form.labels} onChange={(labels) => set({ labels: labels as DeploymentForm['labels'] })} what="label" /></div>
              <div className="space-y-1"><span className="text-xs font-medium text-theme-text-secondary">Annotations</span><KvEditor rows={form.annotations} onChange={(annotations) => set({ annotations: annotations as DeploymentForm['annotations'] })} what="annotation" /></div>
            </SectionCard>
            <SectionCard title="Pod labels and annotations" hint={`On every Pod this workload creates: Service selectors, monitoring discovery and sidecar injection read these.${kept ? ' Pod labels must keep the workload selector labels; the selector is immutable.' : ''}`}>
              <div className="space-y-1"><span className="text-xs font-medium text-theme-text-secondary">Pod labels</span><KvEditor rows={form.podLabels} onChange={(podLabels) => set({ podLabels: podLabels as DeploymentForm['podLabels'] })} what="Pod label" /></div>
              <div className="space-y-1"><span className="text-xs font-medium text-theme-text-secondary">Pod annotations</span><KvEditor rows={form.podAnnotations} onChange={(podAnnotations) => set({ podAnnotations: podAnnotations as DeploymentForm['podAnnotations'] })} what="Pod annotation" /></div>
            </SectionCard>
          </div>
      </div>

      {/* 容器配置整体装箱：外框 + tab 栏标识"这一整块属于容器"，每个容器一个 tab */}
      <section className="rounded-lg border border-theme-border">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-3">
          <h3 className="text-sm font-semibold text-theme-text-primary">Container configuration</h3>
          {form.containers.length > 1 && (
            <button type="button" aria-label="Remove container" onClick={() => { set({ containers: form.containers.filter((_, i) => i !== index) }); setContainerIndex(0) }} className="text-xs text-theme-text-tertiary hover:text-red-400">
              Remove container
            </button>
          )}
        </div>
        <div role="tablist" aria-label="Containers" className="mt-2 flex flex-wrap items-end gap-1 border-b border-theme-border px-3">
          {form.containers.map((c, i) => (
            <button
              key={i}
              type="button"
              role="tab"
              aria-selected={i === index}
              onClick={() => setContainerIndex(i)}
              className={`-mb-px border-b-2 px-3 py-2 text-xs transition-colors ${i === index ? 'border-accent-text font-medium text-accent-text' : 'border-transparent text-theme-text-secondary hover:text-theme-text-primary'}`}
            >
              {c.name.trim() || `Container ${i + 1}`}{c.init ? ' · init' : ''}
            </button>
          ))}
          <button
            type="button"
            aria-label="Add container"
            title="Add container"
            onClick={() => { set({ containers: [...form.containers, defaultContainer(form.containers.length)] }); setContainerIndex(form.containers.length) }}
            className="-mb-px border-b-2 border-transparent px-2 py-2 text-theme-text-tertiary hover:text-accent-text"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="space-y-3 p-3">
          <SectionCard title="Basic configuration">
            <div className="grid gap-2 sm:grid-cols-2">
              <TextField label="Container name" value={container.name} onChange={(name) => setContainer({ name })} />
              <SelectField label="Image pull policy" value={container.pullPolicy} onChange={(pullPolicy) => setContainer({ pullPolicy })} options={[
                { value: 'IfNotPresent', label: 'IfNotPresent' },
                { value: 'Always', label: 'Always' },
                { value: 'Never', label: 'Never' },
              ]} />
            </div>
            <Field label="Image">
              {/* 网关形态下的 ACR 镜像级联 combobox（随选随取，可全自定义输入）；独立 Radar 退化为普通输入框 */}
              <AcrImagePicker
                value={container.image}
                onChange={(image) => setContainer({ image })}
                ariaLabel="Image"
                placeholder="nginx:latest"
                inputClassName={`${FIELD} pr-8 font-mono outline-none focus:border-skyhook-500`}
              />
            </Field>
            {containerKept?.resources ? (
              <p className={KEPT_HINT}>Resource settings use values this form cannot show; they stay unchanged. Edit them in the YAML step.</p>
            ) : (
              <ResourceFields key={index} container={container} onChange={setContainer} />
            )}
          </SectionCard>
          <SectionCard title="Ports">
            {containerKept?.ports ? (
              <p className={KEPT_HINT}>Ports use settings this form cannot show (e.g. hostPort); they stay unchanged. Edit them in the YAML step.</p>
            ) : (
              <PortsEditor rows={container.ports} onChange={(ports) => setContainer({ ports })} />
            )}
          </SectionCard>
          <SectionCard title="Volumes">
            <VolumesEditor rows={container.volumes} onChange={(volumes) => setContainer({ volumes })} allowClaimTemplates={!kept && stateful} />
            {Boolean(kept?.volumes.length) && (
              <p className={KEPT_HINT}>Volumes kept unchanged: <code>{kept!.volumes.join(', ')}</code></p>
            )}
          </SectionCard>
          <SectionCard title="Environment variables" hint={`Plain values are stored on the workload. Reference credentials managed from Credentials on the Applications page. To reference a credential, pick a Secret/key suggestion in the value field. Values are injected by the cluster and never shown here.`}>
            <EnvVarsEditor idPrefix={idPrefix} namespace={form.namespace} rows={container.env} onChange={(env) => setContainer({ env })} />
            {Boolean(containerKept?.envValueFrom) && (
              <p className={KEPT_HINT}><code>{containerKept!.envValueFrom}</code> environment variable(s) reference Secrets or ConfigMaps and stay unchanged.</p>
            )}
            {containerKept?.envFrom && <p className={KEPT_HINT}>envFrom references stay unchanged.</p>}
            {/* 凭据引用仅创建流程建模，并入同一卡片；编辑模式的存量 envFrom/valueFrom 走 kept 契约 */}
            {!kept && (
              <SecretEnvEditor idPrefix={idPrefix} namespace={form.namespace} container={container} onChange={setContainer} />
            )}
          </SectionCard>
          <SectionCard title="Health checks" hint="Probes let Kubernetes judge container health. Liveness restarts a stuck container; readiness gates traffic; startup protects slow starters from the other two.">
            {probeHint('liveness')}
            <ProbeEditor title="Liveness probe" probe={container.liveness} onChange={(liveness) => setContainer({ liveness })} hint="Fails repeatedly restart the container. Use it to catch deadlocks, not slow startup." />
            {probeHint('readiness')}
            <ProbeEditor title="Readiness probe" probe={container.readiness} onChange={(readiness) => setContainer({ readiness })} hint="While failing, the Pod is removed from Service endpoints and receives no traffic. It does not restart the container." />
            {probeHint('startup')}
            <ProbeEditor title="Startup probe" probe={container.startup} onChange={(startup) => setContainer({ startup })} hint="While it has not succeeded, liveness and readiness are disabled. Use it for containers with a long, variable startup." />
          </SectionCard>
          <SectionCard title="Lifecycle" hint="Commands accept a shell-ish string or a JSON array.">
            <div className="grid gap-2 sm:grid-cols-2">
              <TextField label="Command" value={container.command} onChange={(command) => setContainer({ command })} placeholder='sleep 3600 or ["sleep","3600"]' />
              <TextField label="Args" value={container.args} onChange={(args) => setContainer({ args })} placeholder='--log_dir=/test' />
              <TextField label="Post-start hook" value={container.postStart} onChange={(postStart) => setContainer({ postStart })} placeholder="echo hello world" hint="Runs immediately after the container is created. The container is not marked Running until it finishes, and a failure restarts the container. Typical use: initialization or service registration." />
              <TextField label="Pre-stop hook" value={container.preStop} onChange={(preStop) => setContainer({ preStop })} placeholder="echo hello world" hint="Runs before the container is terminated, ahead of SIGTERM. It must finish within the termination grace period (default 30 seconds). Typical use: drain connections or deregister from service discovery, for example sleep 10." />
            </div>
            {containerKept?.lifecycle && <p className={KEPT_HINT}>Non-exec lifecycle hooks stay unchanged unless you type a replacement command.</p>}
          </SectionCard>
          {/* 不常用开关收纳进折叠卡片；内容常驻 DOM 仅 CSS 隐藏（汉化 observer 与测试可见）。
              key={index} 使切换容器 tab 时重挂载，按新容器的存量设置重新决定展开态。 */}
          <AdvancedProperties key={index} container={container} setContainer={setContainer} resourcesKept={Boolean(containerKept?.resources)} timezoneKept={Boolean(containerKept?.timezoneKept)} />
        </div>
      </section>

      <h3 className="border-t border-theme-border pt-3 text-sm font-semibold text-theme-text-primary">Advanced configuration</h3>
      <div className="space-y-3">
          <SectionCard title="Scheduling">
            {(stateful || daemon) ? (
              kept ? (
                <p className={KEPT_HINT}>{stateful
                  ? 'The StatefulSet update strategy, governing Service and volume claim templates are not covered by this form and stay unchanged.'
                  : 'The DaemonSet update strategy stays unchanged. Edit it in the YAML step.'}</p>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2">
                  <SelectField label="Update strategy" value={form.updateStrategy} onChange={(updateStrategy) => set({ updateStrategy })} options={[
                    { value: '', label: 'Kubernetes default' },
                    { value: 'RollingUpdate', label: 'RollingUpdate' },
                    { value: 'OnDelete', label: 'OnDelete' },
                  ]} />
                  {stateful && <SelectField label="Pod management policy" value={form.podManagementPolicy} onChange={(podManagementPolicy) => set({ podManagementPolicy })} options={[
                    { value: 'OrderedReady', label: 'OrderedReady' },
                    { value: 'Parallel', label: 'Parallel' },
                  ]} />}
                  {form.updateStrategy === 'RollingUpdate' && (stateful ? (
                    <TextField label="Partition" value={form.partition} onChange={(partition) => set({ partition })} placeholder="0" hint="Only Pods with an ordinal at or above the partition are updated." />
                  ) : (
                    <TextField label="Max unavailable" value={form.daemonMaxUnavailable} onChange={(daemonMaxUnavailable) => set({ daemonMaxUnavailable })} placeholder="1" />
                  ))}
                  <TextField label="Min ready seconds" value={form.minReadySeconds} onChange={(minReadySeconds) => set({ minReadySeconds })} placeholder="0" />
                </div>
              )
            ) : workloadKind === 'Rollout' ? (
              <p className={KEPT_HINT}>The Rollout canary strategy (batches, pauses, traffic routing) is not covered by this form and stays unchanged.</p>
            ) : (
              <>
                <CheckField label="Custom upgrade strategy" checked={form.strategy} onChange={(strategy) => set({ strategy })} />
                {form.strategy && (
                  <div className="grid gap-2 sm:grid-cols-3">
                    <SelectField label="Strategy" value={form.strategyType} onChange={(strategyType) => set({ strategyType })} options={[
                      { value: 'RollingUpdate', label: 'RollingUpdate' },
                      { value: 'Recreate', label: 'Recreate' },
                    ]} />
                  </div>
                )}
                {/* 三个短字段共用一行；spec.minReadySeconds 是 spec 级字段，两种策略都生效，
                    故不随策略开关隐藏，未开开关时也保持 1/3 宽 */}
                <div className="grid gap-2 sm:grid-cols-3">
                  {form.strategy && form.strategyType === 'RollingUpdate' && <>
                    <TextField label="Max surge" value={form.maxSurge} onChange={(maxSurge) => set({ maxSurge })} placeholder="25%" />
                    <TextField label="Max unavailable" value={form.maxUnavailable} onChange={(maxUnavailable) => set({ maxUnavailable })} placeholder="25%" />
                  </>}
                  <TextField label="Min ready seconds" value={form.minReadySeconds} onChange={(minReadySeconds) => set({ minReadySeconds })} placeholder="0" hint="Minimum seconds a newly created Pod must stay Ready before it counts as available. Applies to both strategies and slows rollouts so crash-looping Pods are caught before moving on. Leave empty for 0." />
                </div>
              </>
            )}
            {kept?.affinity ? (
              <p className={KEPT_HINT}>Affinity uses settings this form cannot show; it stays unchanged. Edit it in the YAML step.</p>
            ) : (
              <>
                <div className="space-y-1"><span className="flex items-center gap-1.5 text-xs font-medium text-theme-text-secondary">Node affinity<HelpTip text="Restricts scheduling to nodes with matching labels. Required is a hard constraint; preferred is a soft preference." /></span><AffinityEditor rows={form.nodeAffinity} onChange={(nodeAffinity) => set({ nodeAffinity })} what="node affinity" needsTopology={false} /></div>
                <div className="space-y-1"><span className="flex items-center gap-1.5 text-xs font-medium text-theme-text-secondary">Pod affinity<HelpTip text="Schedules this Pod near Pods with matching labels, such as co-locating with a cache it depends on. The topology key defines what near means (node, zone)." /></span><AffinityEditor rows={form.podAffinity} onChange={(podAffinity) => set({ podAffinity })} what="pod affinity" needsTopology /></div>
                <div className="space-y-1"><span className="flex items-center gap-1.5 text-xs font-medium text-theme-text-secondary">Pod anti-affinity<HelpTip text="Keeps this Pod away from Pods with matching labels, such as spreading replicas across nodes for high availability. The topology key defines the spread scope (node, zone)." /></span><AffinityEditor rows={form.podAntiAffinity} onChange={(podAntiAffinity) => set({ podAntiAffinity })} what="pod anti-affinity" needsTopology presetAppKey={selectorKey} /></div>
              </>
            )}
            {kept?.tolerations ? (
              <p className={KEPT_HINT}>Tolerations use settings this form cannot show; they stay unchanged. Edit them in the YAML step.</p>
            ) : (
              <div className="space-y-1"><span className="flex items-center gap-1.5 text-xs font-medium text-theme-text-secondary">Tolerations<HelpTip text="Allows scheduling onto nodes with matching taints; without a toleration, tainted nodes reject this Pod. An empty key with Exists matches every taint key." /></span><TolerationsEditor rows={form.tolerations} onChange={(tolerations) => set({ tolerations })} /></div>
            )}
          </SectionCard>
      </div>
    </div>
  )
}