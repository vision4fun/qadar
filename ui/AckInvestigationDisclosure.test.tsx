// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { SubscribeHandlers } from '@radar-web/api/diagnose'
import { InvestigationView } from '@radar-web/components/diagnose/InvestigationView'
import { DiagnoseProvider, useDiagnose, useDiagnoseLayout } from '@radar-web/components/diagnose/DiagnoseContext'
import { DiagnoseSurface } from '@radar-web/components/diagnose/DiagnoseSurface'
import { defaultDiagnoseAction, GlobalDiagnoseButton, IssueDiagnoseButton } from '@radar-web/components/diagnose/LocalDiagnoseAction'
import { AckFollowupPreview, ackIssueReason } from './AckInvestigationDisclosure'

const api = vi.hoisted(() => ({ createRun: vi.fn(), getRun: vi.fn(), listRuns: vi.fn(), recordConsent: vi.fn(), subscribeRun: vi.fn(), addTurn: vi.fn() }))
vi.mock('@radar-web/api/client', async importOriginal => ({
  ...await importOriginal<object>(),
  useContexts: () => ({ data: [{ name: 'ctx-alpha', isCurrent: true }] }),
}))
vi.mock('@radar-web/api/usage-data', () => ({ recordUsageEvent: vi.fn() }))
vi.mock('@radar-web/api/diagnose', async importOriginal => ({
  ...await importOriginal<object>(),
  fetchAgents: async () => ({ enabled: true, eligible: true, consented: { standard: true }, agents: [
    { name: 'ack-agent', label: 'ACK Agent', hosted: true, present: true, supported: true, ackClusterInstance: 'instance-alpha' },
  ] }),
  listRuns: api.listRuns,
  createRun: api.createRun,
  getRun: api.getRun,
  recordConsent: api.recordConsent,
  subscribeRun: api.subscribeRun,
  addTurn: api.addTurn,
}))

let element: HTMLDivElement
let root: ReturnType<typeof createRoot>
let diagnose: ReturnType<typeof useDiagnose>
function Probe() {
  diagnose = useDiagnose()
  return useDiagnoseLayout().open ? <DiagnoseSurface /> : null
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  api.createRun.mockReset()
  api.recordConsent.mockReset()
  api.createRun.mockImplementation(() => new Promise(() => {}))
  api.getRun.mockReset()
  api.listRuns.mockReset().mockResolvedValue({ runs: [] })
  api.subscribeRun.mockReset().mockReturnValue(() => {})
  api.addTurn.mockReset()
  api.addTurn.mockResolvedValue(undefined)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  element = document.body.appendChild(document.createElement('div'))
  root = createRoot(element)
})
afterEach(async () => {
  await act(async () => root.unmount())
  element.remove()
  vi.unstubAllGlobals()
})

it('reuses the issue and resource buttons and never skips the per-send confirmation', async () => {
  const target = { kind: 'Deployment', group: 'apps', namespace: 'shop', name: 'cart' }
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  await act(async () => root.render(<QueryClientProvider client={queryClient}>
    <DiagnoseProvider browserURLState={false}>
      <Probe />
      <IssueDiagnoseButton {...target} issueId="issue" issueReason="CrashLoopBackOff" />
      {defaultDiagnoseAction({ ...target, health: 'problem' })}
    </DiagnoseProvider>
  </QueryClientProvider>))
  const [issue, resource] = [...element.querySelectorAll('button')]
  expect(issue).toBeTruthy()
  expect(resource).toBeTruthy()
  await act(async () => issue.click())
  const surface = () => element.querySelector('[role="dialog"][aria-label="AI investigations"]')
  expect(surface()?.textContent).toContain('Deployment shop/cart (apps)')
  expect(surface()?.textContent).toContain('CrashLoopBackOff')
  expect(diagnose.pendingTarget).toMatchObject({ ackIssueReason: 'CrashLoopBackOff', ackClusterInstance: 'instance-alpha' })
  expect(api.createRun).not.toHaveBeenCalled()
  await act(async () => diagnose.cancelConsent())
  expect(api.createRun).not.toHaveBeenCalled()
  await act(async () => issue.click())
  await act(async () => diagnose.approveConsent())
  expect(api.createRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...target, ackConfirmed: true, ackIssueReason: 'CrashLoopBackOff', ackClusterInstance: 'instance-alpha' }), expect.objectContaining({ agent: 'ack-agent' }))
  expect(api.recordConsent).not.toHaveBeenCalled()
  await act(async () => resource.click())
  expect(diagnose.pendingTarget).toMatchObject(target)
  expect(diagnose.pendingTarget?.ackIssueReason).toBeUndefined()
  expect(api.createRun).toHaveBeenCalledTimes(1)
})

it('stays open when the router selects an ACK run and when expanded to the investigation workspace', async () => {
  const target = { kind: 'Deployment', group: 'apps', namespace: 'shop', name: 'cart' }
  const run = {
    ...target, id: 'ack-run', context: 'ctx-alpha', agent: 'ack-agent', status: 'running',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  }
  api.createRun.mockImplementation(async () => {
    api.listRuns.mockResolvedValue({ runs: [run] })
    return run
  })
  api.getRun.mockResolvedValue(run)
  let route = ''
  function RouteProbe() {
    const { pathname, search } = useLocation()
    route = pathname + search
    return <Probe />
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  await act(async () => root.render(<QueryClientProvider client={queryClient}>
    <MemoryRouter basename="/c/alpha" initialEntries={['/c/alpha/issues']}>
      <DiagnoseProvider forceRouterURLState>
        <IssueDiagnoseButton {...target} />
        <GlobalDiagnoseButton />
        <RouteProbe />
      </DiagnoseProvider>
    </MemoryRouter>
  </QueryClientProvider>))
  const surface = () => element.querySelector('[role="dialog"][aria-label="AI investigations"]')
  const workspace = element.querySelector<HTMLButtonElement>('button[aria-label="AI investigations"]')!
  await act(async () => workspace.click())
  expect(route).toBe('/investigations')
  expect(surface()).not.toBeNull()
  await act(async () => surface()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click())
  expect(route).toBe('/issues')
  await act(async () => element.querySelector('button')!.click())
  const send = [...surface()!.querySelectorAll('button')].find(b => b.textContent === 'Send to ACK Agent')!
  expect(api.createRun).not.toHaveBeenCalled()
  await act(async () => send.click())
  expect(route).toBe('/issues?ai-run=ack-run')
  expect(surface()).not.toBeNull()
  expect(diagnose.activeRunId).toBe('ack-run')
  await act(async () => surface()!.querySelector<HTMLButtonElement>('[aria-label="Expand"]')!.click())
  expect(route).toBe('/investigations/ack-run')
  expect(surface()).not.toBeNull()
  expect(diagnose.activeRunId).toBe('ack-run')
  expect(api.createRun).toHaveBeenCalledTimes(1)
})

it('keeps a follow-up local until Send and enforces the UTF-8 limit', async () => {
  const send = vi.fn(), edit = vi.fn()
  const question = 'Which status?\n下一步是什么？'
  await act(async () => root.render(<AckFollowupPreview question={question} onSend={send} onEdit={edit} />))
  expect(element.querySelector('[data-no-translate]')?.textContent).toBe(question)
  const buttons = () => [...element.querySelectorAll('button')]
  expect(document.activeElement).toBe(buttons()[0])
  await act(async () => buttons()[0].click())
  expect(edit).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
  await act(async () => buttons()[1].click())
  expect(send).toHaveBeenCalledOnce()
  await act(async () => root.render(<AckFollowupPreview question={'问'.repeat(1334)} onSend={send} onEdit={edit} />))
  expect(buttons()[1].disabled).toBe(true)
  expect(ackIssueReason('CrashLoopBackOff\nlog line')).toBeUndefined()
  expect(ackIssueReason('CrashLoopBackOff\n')).toBeUndefined()
})

it('sends from the investigation view only after preview and removes the transcript on revocation', async () => {
  let stream!: SubscribeHandlers
  api.subscribeRun.mockImplementation((_id, handlers: SubscribeHandlers) => {
    stream = handlers
    return () => {}
  })
  const run = {
    id: 'ack-run', agent: 'ack-agent', status: 'done' as const, context: 'ctx-alpha',
    kind: 'Deployment', group: 'apps', namespace: 'shop', name: 'cart',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    visibility: 'private' as const, ownedByMe: true, canContinue: true,
  }
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}>
    <DiagnoseProvider browserURLState={false}>
      <InvestigationView run={run} agentLabel="ACK Agent" maximized />
    </DiagnoseProvider>
  </QueryClientProvider>))
  const report = 'Review the workload status before changing anything.'
  await act(async () => {
    stream.onEvent({ type: 'turn' }, 1)
    stream.onEvent({ type: 'done', diagnosis: { rootCause: 'ACK Agent guidance (not verified)', report, remediation: [] } }, 2)
    stream.onEvent({ type: 'replay_complete' })
  })
  expect(element.textContent).toContain(report)
  const question = 'Which status should I check?'
  const input = element.querySelector('textarea')!
  expect(input.disabled).toBe(false)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, question)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const button = (text: string) => [...element.querySelectorAll('button')].find(b => b.textContent === text)!
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="Preview follow-up"]')!.click())
  expect(element.querySelector('[data-no-translate]')?.textContent).toBe(question)
  expect(api.addTurn).not.toHaveBeenCalled()
  await act(async () => button('Edit message').click())
  expect(element.querySelector('textarea')?.value).toBe(question)
  expect(api.addTurn).not.toHaveBeenCalled()
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="Preview follow-up"]')!.click())
  await act(async () => button('Send to ACK Agent').click())
  expect(api.addTurn).toHaveBeenCalledExactlyOnceWith(run.id, { question, ackConfirmed: true })
  const unavailable = 'This investigation is no longer available.'
  await act(async () => stream.onEvent({ type: 'history_unavailable', error: unavailable, retryable: false }))
  expect(element.textContent).toContain(unavailable)
  expect(element.textContent).not.toContain(report)
  expect(element.querySelector('textarea')?.disabled ?? true).toBe(true)
})
