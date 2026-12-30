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
import { ackIssueReason, type AckInputBatch } from './AckInvestigationDisclosure'

const api = vi.hoisted(() => ({ createRun: vi.fn(), getRun: vi.fn(), listRuns: vi.fn(), recordConsent: vi.fn(), subscribeRun: vi.fn(), addTurn: vi.fn(), resumeACKRun: vi.fn() }))
vi.mock('@radar-web/api/client', async importOriginal => ({
  ...await importOriginal<object>(),
  useContexts: () => ({ data: [{ name: 'ctx-alpha', isCurrent: true }] }),
}))
vi.mock('@radar-web/api/usage-data', () => ({ recordUsageEvent: vi.fn() }))
vi.mock('@radar-web/api/diagnose', async importOriginal => ({
  ...await importOriginal<object>(),
  fetchAgents: async () => ({ enabled: true, eligible: true, consented: { standard: true }, agents: [
    { name: 'ack-agent', label: 'ACK Agent', hosted: true, present: true, supported: true, ackClusterInstance: 'instance-alpha', questions: true, targetQuestions: true },
  ] }),
  listRuns: api.listRuns,
  createRun: api.createRun,
  getRun: api.getRun,
  recordConsent: api.recordConsent,
  subscribeRun: api.subscribeRun,
  addTurn: api.addTurn,
  resumeACKRun: api.resumeACKRun,
}))

let element: HTMLDivElement
let root: ReturnType<typeof createRoot>
let diagnose: ReturnType<typeof useDiagnose>
function Probe() {
  diagnose = useDiagnose()
  return useDiagnoseLayout().open ? <DiagnoseSurface /> : null
}

beforeEach(() => {
  document.documentElement.lang = 'zh-CN'
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  api.createRun.mockReset()
  api.recordConsent.mockReset()
  api.createRun.mockImplementation(() => new Promise(() => {}))
  api.getRun.mockReset()
  api.listRuns.mockReset().mockResolvedValue({ runs: [] })
  api.subscribeRun.mockReset().mockReturnValue(() => {})
  api.addTurn.mockReset()
  api.addTurn.mockResolvedValue(undefined)
  api.resumeACKRun.mockReset().mockResolvedValue(undefined)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  element = document.body.appendChild(document.createElement('div'))
  root = createRoot(element)
})
afterEach(async () => {
  await act(async () => root.unmount())
  element.remove()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('lang')
})

it('reuses the issue and resource buttons and requires an explicit first send', async () => {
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
  expect(api.createRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...target, ackConfirmed: true, ackLanguage: 'zh', ackIssueReason: 'CrashLoopBackOff', ackClusterInstance: 'instance-alpha' }), expect.objectContaining({ agent: 'ack-agent' }))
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
  expect(surface()?.textContent).toContain('Send resource information to ACK Agent?')
  expect(surface()?.textContent).toContain('Deployment shop/cart (apps)')
  expect(surface()?.textContent).not.toMatch(/Radar will send|In Agent mode, Radar also sends|ACK Agent may use its own tools|Radar has not verified|7 days/)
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

it('opens the ACK question composer without a time filter and sends the selected scope only after confirmation', async () => {
  await act(async () => root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
    <DiagnoseProvider browserURLState={false}>
      <Probe />
    </DiagnoseProvider>
  </QueryClientProvider>))
  await act(async () => diagnose.openQuestion({ namespaces: ['shop'], lookBack: '6h', askedAt: new Date().toISOString() }))
  const composer = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="What are you seeing?"]')!
  expect(composer).toBeTruthy()
  expect(element.querySelector('[aria-label="Started within"]')).toBeNull()
  expect(element.textContent).toContain('Pin a resource')
  expect(element.textContent).not.toContain('Radar’s read-only tools')
  const submit = composer.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
  expect(submit.disabled).toBe(true)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, 'Why are the pods restarting?')
    composer.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(submit.disabled).toBe(false)
  await act(async () => submit.click())
  expect(element.textContent).toContain('Send this question to ACK Agent?')
  expect(element.textContent).toContain('Why are the pods restarting?')
  expect(api.createRun).not.toHaveBeenCalled()
  await act(async () => diagnose.approveConsent())
  expect(api.createRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    kind: '', name: '', question: 'Why are the pods restarting?', namespaces: ['shop'], lookBack: undefined, askedAt: undefined,
    ackConfirmed: true, ackClusterInstance: 'instance-alpha', ackLanguage: 'zh',
  }), expect.objectContaining({ agent: 'ack-agent' }))
})

it('does not treat multiline details as an ACK issue reason', () => {
  expect(ackIssueReason('CrashLoopBackOff\nlog line')).toBeUndefined()
  expect(ackIssueReason('CrashLoopBackOff\n')).toBeUndefined()
})

it('refreshes ACK Findings with the latest completed reply and keeps earlier content in Activity', async () => {
  let stream!: SubscribeHandlers
  api.subscribeRun.mockImplementation((_id, handlers: SubscribeHandlers) => {
    stream = handlers
    return () => {}
  })
  const run = {
    id: 'ack-findings', agent: 'ack-agent', status: 'done' as const, context: 'ctx-alpha',
    kind: 'Deployment', group: 'apps', namespace: 'shop', name: 'cart',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  }
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}>
    <DiagnoseProvider browserURLState={false}>
      <InvestigationView run={run} agentLabel="ACK Agent" maximized />
    </DiagnoseProvider>
  </QueryClientProvider>))
  const openingHeading = 'Kubernetes troubleshooting: deployment/shop/cart'
  const reportBody = 'The current rollout needs additional verification.'
  const diagnosis = {
    ackGuidance: true, summary: 'Check the rollout events', rootCause: '', inconclusive: true,
    certainty: 'likely' as const, unresolved: ['No rollout events were available'],
    report: `## Kubernetes troubleshooting: \`deployment/shop/cart\`\n\n${reportBody}\n\n\`\`\`sh\nkubectl rollout status deployment/cart\n\`\`\``,
    remediation: ['Inspect rollout events'],
    steps: [{ kind: 'verify' as const, text: 'Inspect rollout events' }],
  }
  const findings = () => element.querySelector('[data-investigation-findings-scroll]')!.textContent
  const activityPane = () => element.querySelector<HTMLElement>('[data-investigation-activity-scroll]')!
  activityPane().scrollTo = vi.fn()
  const activity = () => activityPane().textContent!
  const toggle = () => [...activityPane().querySelectorAll('button')].find(b => /^(Show full reply|Show less)$/.test(b.textContent ?? ''))!
  await act(async () => {
    stream.onEvent({ type: 'turn', question: 'What is happening to this rollout?' }, 1)
    stream.onEvent({ type: 'thinking', token: diagnosis.report }, 2)
    stream.onEvent({ type: 'replay_complete' })
  })
  expect(activity()).toContain(openingHeading)
  await act(async () => stream.onEvent({ type: 'done', diagnosis }, 3))
  expect(findings()).toContain(diagnosis.summary)
  expect(activity()).toContain('What is happening to this rollout?')
  const preview = () => activityPane().querySelector('.line-clamp-2')
  expect(preview()?.textContent).toContain(openingHeading)
  expect(preview()?.querySelector('h2, code, pre')).toBeNull()
  expect(activity().split(openingHeading)).toHaveLength(2)
  expect(toggle().getAttribute('aria-expanded')).toBe('false')
  const fullReply = () => document.getElementById(toggle().getAttribute('aria-controls')!)!
  expect(fullReply().hidden).toBe(true)
  await act(async () => toggle().click())
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  expect(fullReply().hidden).toBe(false)
  expect(fullReply().querySelector('h2')?.textContent).toBe(openingHeading)
  expect(fullReply().querySelector('pre code')?.textContent).toContain('kubectl rollout status deployment/cart')
  await act(async () => toggle().click())
  expect(toggle().getAttribute('aria-expanded')).toBe('false')
  expect(preview()?.textContent).toContain(openingHeading)
  expect(activity()).not.toContain('No reasoning or tool activity')
  expect(activity()).toContain('Reply shown in Findings')
  expect(findings()).not.toContain('not verified')
  expect(findings()).toContain(diagnosis.unresolved[0])
  expect(findings()).toContain('Why')
  expect(findings()).toContain(reportBody)
  expect(findings()).toContain('Next steps')
  expect(findings()).toContain(diagnosis.steps[0].text)
  expect(findings()).not.toContain('Captured results')
  expect([...element.querySelectorAll('button')].some(button => button.textContent?.trim() === 'Apply')).toBe(false)

  const answer = 'Look at the latest rollout.'
  const plainReply = { ackGuidance: true, rootCause: '', report: answer, remediation: [] }
  await act(async () => stream.onEvent({ type: 'turn', question: 'Which rollout?' }, 4))
  expect(findings()).toContain(diagnosis.summary)
  await act(async () => {
    stream.onEvent({ type: 'thinking', token: answer }, 5)
    stream.onEvent({ type: 'done', diagnosis: plainReply }, 6)
  })
  expect(activity().split(answer)).toHaveLength(2)
  expect(preview()?.textContent).toContain(answer)
  expect(activity()).toContain(diagnosis.summary)
  expect(findings()).toContain(answer)
  expect(findings()).not.toContain(diagnosis.summary)
  expect(findings()).not.toContain(diagnosis.steps[0].text)
  expect(findings()).not.toContain('Next steps')

  const revision = {
    ...diagnosis, summary: 'The probe is likely failing', rootCause: 'Probe failure', inconclusive: false,
    report: 'The latest events point to the readiness probe.', revisesAssessment: true,
  }
  await act(async () => {
    stream.onEvent({ type: 'turn', question: 'Does the new data change the result?' }, 7)
    stream.onEvent({ type: 'done', diagnosis: revision }, 8)
  })
  expect(findings()).toContain(revision.summary)
  expect(findings()).toContain(revision.report)
  expect(findings()).not.toContain(answer)
  expect(activity()).toContain(answer)
  expect(activity()).toContain(revision.summary)
  expect(activity()).toContain('View Findings')

  await act(async () => {
    stream.onEvent({ type: 'turn', question: 'Can you check again?' }, 9)
    stream.onEvent({ type: 'thinking', token: 'I found a recent rollout event.' }, 10)
    stream.onEvent({ type: 'error', error: 'The follow-up failed.' }, 11)
  })
  expect(activity()).toContain('The follow-up failed.')
  expect(activity()).toContain('I found a recent rollout event.')
  expect(findings()).toContain(revision.summary)
  expect(findings()).not.toContain('The follow-up failed.')

  const replayedAnswer = 'Focus on the recent readiness events.'
  await act(async () => {
    stream.onReplayStart?.()
    stream.onEvent({ type: 'turn', question: 'Which events?' }, 12)
    stream.onEvent({ type: 'done', diagnosis: { ...plainReply, report: replayedAnswer } }, 13)
    stream.onEvent({ type: 'replay_complete' })
  })
  expect(preview()?.textContent).toBe(replayedAnswer)
  expect(findings()).toContain(replayedAnswer)
  expect(findings()).not.toContain(revision.summary)
})

it('sends live and archived follow-ups directly and only reopens the archived stream after acceptance', async () => {
  type ACKSubscribeHandlers = SubscribeHandlers & { onAckArchiveReset?: (canContinue: boolean) => void }
  let stream!: ACKSubscribeHandlers
  const close = vi.fn()
  api.subscribeRun.mockImplementation((_id, handlers: ACKSubscribeHandlers) => {
    stream = handlers
    return close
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
    stream.onEvent({ type: 'done', diagnosis: { rootCause: 'ACK Agent guidance', report, remediation: [] } }, 2)
    stream.onEvent({ type: 'replay_complete' })
  })
  expect(element.textContent).toContain(report)
  expect(element.textContent).not.toMatch(/ACK Agent may use its own tools|Radar does not execute those tools/)
  const composer = () => element.querySelector('textarea')!
  const send = () => element.querySelector<HTMLButtonElement>('[aria-label="Send follow-up"]')!
  const typeQuestion = (text: string) => act(async () => {
    const input = composer()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const pressEnter = (modifiers: KeyboardEventInit = {}) => act(async () => {
    composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...modifiers }))
  })
  expect(composer().disabled).toBe(false)
  await typeQuestion('问'.repeat(1334))
  expect(send().disabled).toBe(true)
  expect(element.textContent).toContain('The message exceeds the 4000-byte limit.')
  await pressEnter()
  expect(api.addTurn).not.toHaveBeenCalled()

  const fullQuestion = '问'.repeat(1333) + '?'
  await typeQuestion(`  ${fullQuestion}  `)
  expect(send().disabled).toBe(false)
  await pressEnter({ isComposing: true })
  await pressEnter({ shiftKey: true })
  expect(api.addTurn).not.toHaveBeenCalled()
  expect(composer().value).toBe(`  ${fullQuestion}  `)
  await pressEnter()
  expect(api.addTurn).toHaveBeenCalledExactlyOnceWith(run.id, { question: fullQuestion, ackLanguage: 'zh' })
  expect(api.subscribeRun).toHaveBeenCalledTimes(1)
  const archivedReport = 'Restored report from the ACK session.'
  await act(async () => {
    stream.onReplayStart?.()
    stream.onAckArchiveReset?.(false)
    stream.onEvent({ type: 'turn' })
    stream.onEvent({ type: 'done', diagnosis: { rootCause: 'ACK Agent guidance', report: archivedReport, remediation: [] } })
    stream.onEvent({ type: 'replay_complete' })
  })
  expect(element.textContent).not.toContain(report)
  expect(element.textContent).toContain(archivedReport)
  expect(element.textContent).toContain('Restored ACK Agent history is read-only.')
  expect(element.querySelector('textarea')).toBeNull()
  await act(async () => {
    stream.onReplayStart?.()
    stream.onAckArchiveReset?.(true)
    stream.onEvent({ type: 'turn' })
    stream.onEvent({ type: 'done', diagnosis: { rootCause: 'ACK Agent guidance', report: archivedReport, remediation: [] } })
    stream.onEvent({ type: 'replay_complete' })
  })
  expect(composer().disabled).toBe(false)
  api.addTurn.mockClear()
  let accept!: () => void
  api.addTurn.mockReturnValueOnce(new Promise<void>(resolve => { accept = resolve }))
  const question = 'Which status should I check?'
  await typeQuestion(question)
  expect(api.addTurn).not.toHaveBeenCalled()
  document.documentElement.lang = 'en'
  await act(async () => send().click())
  expect(api.addTurn).toHaveBeenCalledExactlyOnceWith(run.id, { question, ackLanguage: 'en' })
  expect(api.subscribeRun).toHaveBeenCalledTimes(1)
  await act(async () => accept())
  expect(close).toHaveBeenCalledOnce()
  expect(api.subscribeRun).toHaveBeenCalledTimes(2)
  expect(api.subscribeRun.mock.calls[1][0]).toBe(run.id)
  await act(async () => {
    stream.onReplayStart?.()
    stream.onEvent({ type: 'turn' }, 1)
    stream.onEvent({ type: 'done', diagnosis: { rootCause: 'ACK Agent guidance', report: archivedReport, remediation: [] } }, 2)
    stream.onEvent({ type: 'replay_complete' })
  })
  expect(element.textContent).toContain(archivedReport)
  const unavailable = 'This investigation is no longer available.'
  await act(async () => stream.onEvent({ type: 'history_unavailable', error: unavailable, retryable: false }))
  expect(element.textContent).toContain(unavailable)
  expect(element.textContent).not.toContain(archivedReport)
  expect(element.querySelector('textarea')?.disabled ?? true).toBe(true)
})

it('replays a pending batch, requires each explicit answer, and resumes without using ordinary follow-up', async () => {
  let stream!: SubscribeHandlers
  api.subscribeRun.mockImplementation((_id, handlers: SubscribeHandlers) => {
    stream = handlers
    return () => {}
  })
  const run = {
    id: 'ack-run', agent: 'ack-agent', status: 'running' as const, context: 'ctx-alpha',
    kind: 'Deployment', group: 'apps', namespace: 'shop', name: 'cart',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    visibility: 'private' as const, ownedByMe: true, canContinue: false,
  }
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}>
    <DiagnoseProvider browserURLState={false}>
      <InvestigationView run={run} agentLabel="ACK Agent" maximized />
    </DiagnoseProvider>
  </QueryClientProvider>))
  const batch: AckInputBatch = { id: 'batch-1', items: [
    { id: 'ask', reason: 'ask_human', message: 'Which time range?' },
    { id: 'approve', reason: 'tool_call_approve', message: 'Run the check?', tool: 'check', canApprove: true,
      toolTarget: { clusterId: 'c-expected', kind: 'Deployment', namespace: 'shop', name: 'cart' } },
    { id: 'unspecified', reason: 'tool_call_approve', message: 'Proceed?', tool: 'k8s_resource_patch', approvalBlock: 'target_cluster_unavailable',
      toolTarget: { clusterId: '', kind: 'deployment', namespace: 'shop', name: 'cart' } },
  ] }
  const emitInput = (ackInput: AckInputBatch | null) => {
    stream.onEvent({ type: 'ack_input', ackInput } as unknown as Parameters<SubscribeHandlers['onEvent']>[0])
  }
  await act(async () => {
    stream.onEvent({ type: 'turn' }, 1)
    stream.onEvent({ type: 'thinking', token: 'Preparing checks.' }, 2)
    emitInput(batch)
    stream.onEvent({ type: 'replay_complete' })
  })
  const panel = element.querySelector('[aria-label="ACK Agent is waiting for your response"]')!
  expect(panel.textContent).toContain('Which time range?')
  const [verified, blocked] = [...panel.querySelectorAll('[aria-label="ACK tool target"]')]
  expect([...verified.querySelectorAll('dd')].map(dd => dd.textContent)).toEqual(['c-expected', 'Deployment', 'shop', 'cart'])
  expect(blocked.parentElement?.textContent).toContain('Investigation target › Deployment shop/cart')
  expect(blocked.parentElement?.textContent).toContain('k8s_resource_patch')
  expect(blocked.parentElement?.textContent).toContain('Radar could not read a usable cluster ID from the ACK tool parameters.')
  expect([...blocked.querySelectorAll('dd')].map(dd => dd.textContent)).toEqual(['—', 'deployment', 'shop', 'cart'])
  expect(panel.textContent).not.toMatch(/Does not match|Radar checks the target|You can reject it/)
  expect(element.querySelector('[aria-label="Send follow-up"]')).toBeNull()
  const submit = panel.querySelector('button')!
  const [first, second] = [...panel.querySelectorAll('select')]
  expect(submit.disabled).toBe(true)
  expect(first.querySelector('[value="yes"]')).not.toBeNull()
  expect(second.querySelector('[value="yes"]')).toBeNull()
  expect([first.value, second.value]).toEqual(['', ''])
  await act(async () => {
    const input = panel.querySelector('textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Last 30 minutes')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    first.value = 'yes'
    first.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(submit.disabled).toBe(true)
  await act(async () => {
    second.value = 'no'
    second.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(submit.disabled).toBe(false)
  expect(api.resumeACKRun).not.toHaveBeenCalled()
  document.documentElement.lang = 'en'
  await act(async () => submit.click())
  expect(api.resumeACKRun).toHaveBeenCalledExactlyOnceWith(run.id, {
    batchId: batch.id, ackLanguage: 'en', answers: [
      { id: 'ask', answer: 'Last 30 minutes' }, { id: 'approve', answer: 'yes' }, { id: 'unspecified', answer: 'no' },
    ],
  })
  expect(api.addTurn).not.toHaveBeenCalled()
  expect(submit.disabled).toBe(true)
  await act(async () => emitInput(null))
  expect(panel.isConnected).toBe(false)
})
