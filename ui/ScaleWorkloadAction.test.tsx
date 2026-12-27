// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScaleWorkloadAction } from './ScaleWorkloadAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// 上游接线打桩：命名空间能力 / reviewed-action adapter / scale mutation /
// react-query 失效捕获。adapter.support 切换 legacy 与 d4 审批两条弹窗轨道。
const state = vi.hoisted(() => ({
  caps: {
    workloadWrites: { deployments: true, statefulSets: true } as Record<string, boolean>,
    workloadWritesPending: false,
    reasons: {} as Record<string, string>,
  },
  adapterSupport: 'unsupported' as 'supported' | 'unsupported' | 'unknown',
  adapterBlockedReason: undefined as string | undefined,
  discoveryPending: false,
  scalerLists: {} as Record<string, any[]>,
  scaleCalls: [] as any[],
  scaleError: null as any,
  previewCalls: [] as any[],
  invalidations: [] as any[],
}))

vi.mock('@radar-web/api/apiResources', () => ({
  useAPIResources: () => ({
    data: Object.keys(state.scalerLists).map((name) => ({ name, group: 'autoscaling.alibabacloud.com' })),
    isPending: state.discoveryPending,
  }),
}))
vi.mock('@radar-web/api/client', () => ({
  useResources: (kind: string, _namespace: string, _group: string, options: { enabled: boolean }) => ({ data: options.enabled ? state.scalerLists[kind] : undefined }),
  useScaleWorkload: () => ({
    isPending: false,
    mutateAsync: async (args: any) => {
      state.scaleCalls.push(args)
      if (state.scaleError) throw state.scaleError
      return {}
    },
  }),
}))
vi.mock('@radar-web/api/resourceActions', () => ({
  useResourceActionAdapter: () => ({
    support: state.adapterSupport,
    blockedReason: state.adapterBlockedReason,
    supportsAction: () => state.adapterSupport === 'supported',
    getOutcomeError: () => null,
    preview: async (params: any) => {
      state.previewCalls.push(params)
      throw new Error('preview not expected in this test')
    },
    execute: async () => { throw new Error('execute not expected in this test') },
  }),
}))
vi.mock('@radar-web/contexts/CapabilitiesContext', () => ({
  useNamespacedCapabilities: () => state.caps,
}))
vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    useQueryClient: () => ({ invalidateQueries: (args: any) => state.invalidations.push(args) }),
  }
})

const deployment = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'coffee', namespace: 'prod', uid: 'u1' },
  spec: { replicas: 5 },
  status: { readyReplicas: 5 },
}
const statefulSet = {
  apiVersion: 'apps/v1', kind: 'StatefulSet',
  metadata: { name: 'db', namespace: 'prod', uid: 'u2' },
  spec: { replicas: 3 },
}
const hpaRef = { kind: 'HorizontalPodAutoscaler', namespace: 'prod', name: 'coffee' }

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  state.caps = {
    workloadWrites: { deployments: true, statefulSets: true },
    workloadWritesPending: false,
    reasons: {},
  }
  state.adapterSupport = 'unsupported'
  state.adapterBlockedReason = undefined
  state.discoveryPending = false
  state.scalerLists = {}
  state.scaleCalls = []
  state.scaleError = null
  state.previewCalls = []
  state.invalidations = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function render(ui: React.ReactElement) {
  await act(async () => { root.render(ui) })
}

function button(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined
}

function buttonByAria(label: string): HTMLButtonElement | undefined {
  return document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | undefined
}

async function click(el: Element | undefined) {
  expect(el).toBeDefined()
  await act(async () => { (el as HTMLElement).click() })
}

function dialogTitle(): string | null {
  return document.querySelector('h3')?.textContent ?? null
}

// DialogPortal 逻辑关闭后 DOM 会保留一个退出动画窗口（useAnimatedUnmount），
// 但外层立即置 inert；以“是否存在非 inert 的 dialog”判定开关态。
function dialogOpen(): boolean {
  return [...document.querySelectorAll('[role="dialog"]')].some((d) => !d.closest('[inert]'))
}

function replicasInput(): HTMLInputElement {
  return document.querySelector('input[aria-label="Replicas"]') as HTMLInputElement
}

const renderDeployment = (extra: Record<string, any> = {}) =>
  render(<ScaleWorkloadAction data={deployment} apiKind="deployments" namespace="prod" {...extra} />)

describe('ScaleWorkloadAction gating', () => {
  it('offers Scale for an apps/v1 Deployment with workload write permission', async () => {
    await renderDeployment()
    const scale = button('Scale')
    expect(scale).toBeDefined()
    expect(scale!.disabled).toBe(false)
  })

  it('offers Scale for StatefulSets', async () => {
    await render(<ScaleWorkloadAction data={statefulSet} apiKind="statefulsets" namespace="prod" />)
    expect(button('Scale')).toBeDefined()
  })

  it('hides for non-scalable kinds, foreign groups and deleted workloads', async () => {
    await render(<ScaleWorkloadAction data={{ ...deployment, kind: 'DaemonSet' }} apiKind="daemonsets" namespace="prod" />)
    expect(button('Scale')).toBeUndefined()
    await render(<ScaleWorkloadAction data={{ ...deployment, apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout' }} apiKind="rollouts" namespace="prod" />)
    expect(button('Scale')).toBeUndefined()
    await render(<ScaleWorkloadAction data={{ ...deployment, apiVersion: 'example.com/v1' }} apiKind="deployments" namespace="prod" />)
    expect(button('Scale')).toBeUndefined()
    await renderDeployment({ data: { ...deployment, metadata: { ...deployment.metadata, deletionTimestamp: '2026-01-01T00:00:00Z' } } })
    expect(button('Scale')).toBeUndefined()
  })

  it('hides when the user lacks workload write permission', async () => {
    state.caps.workloadWrites = {}
    await renderDeployment()
    expect(button('Scale')).toBeUndefined()
  })

  it('stays offered but disabled with the Radar ceiling reason', async () => {
    state.caps.workloadWrites = {}
    state.caps.reasons = { 'workloadWrites.deployments': 'radar_ceiling' }
    await renderDeployment()
    const scale = button('Scale')
    expect(scale).toBeDefined()
    expect(scale!.disabled).toBe(true)
    expect(scale!.getAttribute('aria-label')).toContain('Not enabled for Radar on this cluster')
  })

  it('disables manual scaling when an HPA controls replicas', async () => {
    await renderDeployment({ relationships: { scalers: [hpaRef] } })
    const scale = button('Scale')
    expect(scale).toBeDefined()
    expect(scale!.disabled).toBe(true)
    expect(scale!.getAttribute('aria-label')).toBe(
      'Manual scaling is disabled because replicas are controlled by HorizontalPodAutoscaler prod/coffee. Manage scaling there instead.',
    )
    await click(scale)
    expect(dialogTitle()).toBeNull()
    expect(state.scaleCalls).toHaveLength(0)
  })

  it.each([
    ['cronhorizontalpodautoscalers', 'CronHorizontalPodAutoscaler'],
    ['advancedhorizontalpodautoscalers', 'AdvancedHorizontalPodAutoscaler'],
  ])('locks scaling when %s has a matching target', async (plural, kind) => {
    state.scalerLists[plural] = [{
      metadata: { namespace: 'prod', name: 'coffee-scaler' },
      spec: { scaleTargetRef: { kind: 'Deployment', apiVersion: 'apps/v1', name: 'coffee' } },
    }]
    await renderDeployment()
    const scale = button('Scale')!
    expect(scale.disabled).toBe(true)
    expect(scale.getAttribute('aria-label')).toContain(`${kind} prod/coffee-scaler`)
    await click(scale)
    expect(dialogOpen()).toBe(false)
    expect(state.scaleCalls).toHaveLength(0)

    await renderDeployment({ data: { ...deployment, metadata: { ...deployment.metadata, name: 'other' } } })
    expect(button('Scale')!.disabled).toBe(false)
  })

  it('waits for discovery, ignores other namespaces and ignores CronHPA targeting an HPA directly', async () => {
    state.discoveryPending = true
    await renderDeployment()
    expect(button('Scale')!.disabled).toBe(true)
    expect(button('Scale')!.getAttribute('aria-label')).toBe('Checking autoscaling controllers…')
    state.discoveryPending = false
    state.scalerLists.cronhorizontalpodautoscalers = [
      { metadata: { namespace: 'other', name: 'other-cron' }, spec: { scaleTargetRef: { kind: 'Deployment', name: 'coffee' } } },
      { metadata: { namespace: 'prod', name: 'hpa-cron' }, spec: { scaleTargetRef: { kind: 'HorizontalPodAutoscaler', name: 'coffee' } } },
    ]
    await renderDeployment()
    expect(button('Scale')!.disabled).toBe(false)
    await renderDeployment({ relationships: { scalers: [hpaRef] } })
    expect(button('Scale')!.getAttribute('aria-label')).toContain('HorizontalPodAutoscaler prod/coffee.')
    expect(button('Scale')!.getAttribute('aria-label')).not.toContain('hpa-cron')
  })

  it('disables with the adapter blocked reason while support is unknown', async () => {
    state.adapterSupport = 'unknown'
    state.adapterBlockedReason = 'Checking cluster support'
    await renderDeployment()
    const scale = button('Scale')
    expect(scale).toBeDefined()
    expect(scale!.disabled).toBe(true)
    expect(scale!.getAttribute('aria-label')).toBe('Checking cluster support')
  })
})

describe('ScaleWorkloadAction legacy dialog', () => {
  it('scales through the workload scale endpoint and closes on success', async () => {
    await renderDeployment()
    await click(button('Scale'))
    expect(dialogTitle()).toBe('Scale coffee')
    expect(replicasInput().value).toBe('5')
    // 未改动副本数时 Apply 禁用
    expect(button('Apply')!.disabled).toBe(true)
    await click(buttonByAria('Increase replicas'))
    expect(replicasInput().value).toBe('6')
    expect(button('Apply')!.disabled).toBe(false)
    await click(button('Apply'))
    expect(state.scaleCalls).toEqual([
      { kind: 'deployments', namespace: 'prod', name: 'coffee', replicas: 6 },
    ])
    expect(dialogOpen()).toBe(false)
  })

  it('keeps the dialog open when the scale call fails', async () => {
    state.scaleError = new Error('boom')
    await renderDeployment()
    await click(button('Scale'))
    await click(buttonByAria('Increase replicas'))
    await click(button('Apply'))
    expect(state.scaleCalls).toHaveLength(1)
    expect(dialogTitle()).toBe('Scale coffee')
  })

  it('closes without scaling on Cancel', async () => {
    await renderDeployment()
    await click(button('Scale'))
    await click(buttonByAria('Increase replicas'))
    await click(button('Cancel'))
    expect(dialogOpen()).toBe(false)
    expect(state.scaleCalls).toHaveLength(0)
  })

  it('clamps the stepper at zero', async () => {
    await renderDeployment()
    await click(button('Scale'))
    const decrease = buttonByAria('Decrease replicas')!
    for (let i = 0; i < 7; i++) await click(decrease)
    expect(replicasInput().value).toBe('0')
    expect(decrease.disabled).toBe(true)
  })
})

describe('ScaleWorkloadAction reviewed mode', () => {
  it('opens the reviewed dialog with deferred preview and never calls the legacy mutation', async () => {
    state.adapterSupport = 'supported'
    await renderDeployment()
    await click(button('Scale'))
    expect(dialogTitle()).toBe('Scale coffee')
    // deferPreview：打开即渲染 fallback effect，不先调 preview
    expect(document.body.textContent).toContain('Set desired replicas from 5 to 5.')
    expect(state.previewCalls).toHaveLength(0)
    expect(state.scaleCalls).toHaveLength(0)
    expect(replicasInput().value).toBe('5')
  })
})