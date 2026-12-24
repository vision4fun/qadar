// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SetImageAction } from './SetImageAction'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

// SetImageDialog 打桩：捕获 props 断言开关与 onLoad/onConfirm 接线；其余
// （Tooltip / displayKindName / access 门控原语）走真实 k8s-ui。
const state = vi.hoisted(() => ({
  dialogProps: null as any,
  loadCalls: [] as any[],
  setCalls: [] as any[],
}))

vi.mock('@skyhook-io/k8s-ui', async (importOriginal) => {
  const actual = await importOriginal<any>()
  const { createElement } = await import('react')
  return {
    ...actual,
    SetImageDialog: (props: any) => {
      state.dialogProps = props
      return props.open ? createElement('div', { role: 'dialog', 'aria-label': 'set-image-stub' }) : null
    },
  }
})

// SelectedResource.kind 为复数小写形态（与 ResourceActionsBar 一致）。
const resource = { kind: 'deployments', namespace: 'prod', name: 'coffee', group: 'apps' }
const deployment = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'coffee', namespace: 'prod', uid: 'u1' },
  spec: { template: { spec: { containers: [{ name: 'app', image: 'nginx:1' }] } } },
}

const onLoadImages = async (params: any) => { state.loadCalls.push(params); return { containers: [] } as any }
const onSetImages = async (params: any) => { state.setCalls.push(params); return {} }

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  state.dialogProps = null
  state.loadCalls = []
  state.setCalls = []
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

function imageButton(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Set image',
  ) as HTMLButtonElement | undefined
}

async function click(el: Element | undefined) {
  expect(el).toBeDefined()
  await act(async () => { (el as HTMLElement).click() })
}

const renderAction = (extra: Record<string, any> = {}) =>
  render(
    <SetImageAction
      resource={resource as any}
      data={deployment}
      onLoadImages={onLoadImages}
      onSetImages={onSetImages}
      {...extra}
    />,
  )

describe('SetImageAction', () => {
  it('renders the Set image entry and opens the shared dialog on click', async () => {
    await renderAction()
    expect(imageButton()).toBeDefined()
    expect(state.dialogProps?.open).toBe(false)
    await click(imageButton())
    expect(state.dialogProps?.open).toBe(true)
    expect(state.dialogProps?.workloadLabel).toBe('Deployment prod/coffee')
    expect(state.dialogProps?.workloadName).toBe('coffee')
    expect(state.dialogProps?.workloadResource).toBe('deployments')
  })

  it('wires onLoad/onConfirm to the host callbacks with the resource coordinates', async () => {
    await renderAction()
    await click(imageButton())
    await act(async () => { await state.dialogProps.onLoad() })
    expect(state.loadCalls).toEqual([{ kind: 'deployments', namespace: 'prod', name: 'coffee' }])
    const updates = [{ container: 'app', image: 'nginx:2' }]
    await act(async () => { await state.dialogProps.onConfirm(updates) })
    expect(state.setCalls).toEqual([{ kind: 'deployments', namespace: 'prod', name: 'coffee', updates }])
  })

  it('closes the dialog via onClose', async () => {
    await renderAction()
    await click(imageButton())
    await act(async () => { state.dialogProps.onClose() })
    expect(state.dialogProps?.open).toBe(false)
  })

  it('hides without the host image channel or while deleting', async () => {
    await renderAction({ onLoadImages: undefined })
    expect(imageButton()).toBeUndefined()
    await renderAction({
      data: { ...deployment, metadata: { ...deployment.metadata, deletionTimestamp: '2026-01-01T00:00:00Z' } },
    })
    expect(imageButton()).toBeUndefined()
  })

  it('stays disabled with the Radar ceiling reason and does not open the dialog', async () => {
    await renderAction({ capabilityReasons: { 'workloadWrites.deployments': 'radar_ceiling' } })
    const btn = imageButton()
    expect(btn?.disabled).toBe(true)
    expect(btn?.getAttribute('aria-label')).toBe("Can't set image: Not enabled for Radar on this cluster")
    await click(btn)
    expect(state.dialogProps?.open).toBe(false)
  })

  it('appends the ceiling need to the disabled reason', async () => {
    await renderAction({
      capabilityReasons: { 'workloadWrites.deployments': 'radar_ceiling' },
      capabilityNeeds: { 'workloadWrites.deployments': { capabilities: ['workloadWrites.deployments'] } },
    })
    expect(imageButton()?.getAttribute('aria-label')).toBe(
      "Can't set image: Not enabled for Radar on this cluster: needs workloadWrites.deployments.",
    )
  })

  it('honors a per-action verdict over capability reasons', async () => {
    await renderAction({
      capabilityReasons: { 'workloadWrites.deployments': 'radar_ceiling' },
      workloadActionAccess: { setImage: { allowed: true } },
    })
    expect(imageButton()?.disabled).toBe(false)
    await renderAction({
      workloadActionAccess: { setImage: { allowed: false, reason: 'radar_disabled' } },
    })
    expect(imageButton()?.disabled).toBe(true)
    expect(imageButton()?.getAttribute('aria-label')).toBe("Can't set image: Turned off on this Radar by its operator")
  })

  it('passes ownership and pending state through to the dialog', async () => {
    const ownership = { ownedByWorkload: true } as any
    await renderAction({ imageOwnership: ownership, isSettingImages: true })
    await click(imageButton())
    expect(state.dialogProps?.ownership).toBe(ownership)
    expect(state.dialogProps?.pending).toBe(true)
  })
})