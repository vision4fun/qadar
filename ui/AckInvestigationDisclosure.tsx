import { useRef, useState } from 'react'
import type { DiagnoseConsentCopy } from '../radar/web/src/context/DiagnoseCustomization'

export const ACK_INVESTIGATION_AGENT = 'ack-agent'
export const ACK_AGENT_SETTINGS_CHANGED = 'radar:ack-agent-settings-changed'

export function ackPageLanguage(): 'zh' | 'en' {
  return /^en(?:-|$)/i.test(document.documentElement.lang) ? 'en' : 'zh'
}

export function ackIssueReason(reason?: string) {
  return reason && /^[A-Za-z][A-Za-z0-9_-]{0,79}(?![\s\S])/.test(reason) ? reason : undefined
}

export const ackInvestigationConsent: DiagnoseConsentCopy = {
  title: 'Send resource information to ACK Agent?',
  body: null,
  settingsLabel: null,
  approveLabel: 'Send to ACK Agent',
}

export const ackQuestionConsent: DiagnoseConsentCopy = {
  ...ackInvestigationConsent,
  title: 'Send this question to ACK Agent?',
}

const ackTargetFields = [
  ['clusterId', 'ACK/ACS cluster ID'],
  ['kind', 'Resource type'],
  ['namespace', 'Namespace'],
  ['name', 'Resource name'],
] as const

const ackApprovalBlocks = {
  agent_mode_required: 'Only Agent mode allows tool approval.',
  dual_production: 'This production cluster requires two-person approval. ACK tool approval is unavailable here.',
  permissions_unavailable: 'Radar could not check tool approval permissions.',
  admin_required: 'Only a Radar super admin who started the investigation can approve.',
  tool_details_missing: 'ACK did not provide a verifiable tool name or an approval message.',
  target_unavailable: 'Radar could not read the target from the tool parameters returned by ACK.',
  target_cluster_unavailable: 'Radar could not read a usable cluster ID from the ACK tool parameters.',
  target_not_verified: 'Approval is unavailable for this ACK tool request.',
} as const

export interface AckInputBatch {
  id: string
  items: {
    id: string
    reason: 'tool_call_approve' | 'ask_human'
    message?: string
    tool?: string
    canApprove?: boolean
    approvalBlock?: keyof typeof ackApprovalBlocks
    toolTarget?: Record<(typeof ackTargetFields)[number][0], string>
  }[]
}

export type AckInputAnswers = { id: string; answer: string }[]

export function AckInputPanel({ batch, target, disabled, onSend }: {
  batch: AckInputBatch
  target: string
  disabled: boolean
  onSend: (answers: AckInputAnswers) => Promise<void>
}) {
  const [answers, setAnswers] = useState(() => new Map<string, string>())
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const submitAnswers = batch.items.map(item => ({ id: item.id, answer: answers.get(item.id)?.trim() ?? '' }))
  const textBytes = batch.items.reduce((count, item, index) => item.reason === 'ask_human'
    ? count + new TextEncoder().encode(submitAnswers[index].answer).length : count, 0)
  const ready = !disabled && !sending && textBytes <= 4000 && submitAnswers.length > 0 && submitAnswers.every(item => item.answer !== '')
  async function submit() {
    if (!ready || inFlight.current) return
    inFlight.current = true
    setSending(true)
    setError('')
    try {
      await onSend(submitAnswers)
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not send the ACK Agent response.')
      inFlight.current = false
      setSending(false)
    }
  }
  const update = (id: string, value: string) => setAnswers(previous => new Map(previous).set(id, value))
  return <section aria-label="ACK Agent is waiting for your response" className="rounded-lg border border-amber-500/40 bg-theme-elevated p-3">
    <p role="status" className="text-sm font-medium text-theme-text-primary">ACK Agent is waiting for your response</p>
    <p className="mt-1 text-xs text-theme-text-secondary">Answer every item in this batch. Your responses are sent to Alibaba Cloud. Do not include credentials or sensitive data.</p>
    <div className="mt-3 max-h-[min(34vh,22rem)] space-y-2 overflow-y-auto pr-1">
      {batch.items.map(item => <div key={item.id} className="rounded-md border border-theme-border bg-theme-surface p-2.5">
        <p className="text-xs font-semibold text-theme-text-primary">{item.reason === 'tool_call_approve' ? 'Tool action approval' : 'Additional information'}</p>
        {item.message && <p dir="auto" data-no-translate className="mt-1 whitespace-pre-wrap text-sm text-theme-text-primary [overflow-wrap:anywhere]">{item.message}</p>}
        {item.reason === 'tool_call_approve' ? <>
          {item.tool && <p className="mt-1 text-xs text-theme-text-secondary"><span>Requested tool</span>{' › '}<code dir="ltr">{item.tool}</code></p>}
          <p className="mt-1 text-xs text-theme-text-secondary"><span>Investigation target</span>{' › '}<code dir="ltr" data-no-translate className="break-words">{target}</code></p>
          <p className="mt-2 text-xs font-medium text-theme-text-primary">ACK tool target</p>
          <dl aria-label="ACK tool target" className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1 rounded border border-theme-border px-2 py-1.5 text-xs">
            {ackTargetFields.map(([key, label]) => <div key={key} className="min-w-0">
              <dt className="text-theme-text-secondary">{label}</dt>
              <dd><code dir="ltr" data-no-translate className="break-all text-theme-text-primary">{item.toolTarget?.[key] || '—'}</code></dd>
            </div>)}
          </dl>
          {!item.canApprove && <p className="mt-2 text-xs text-theme-text-secondary">{(item.approvalBlock && ackApprovalBlocks[item.approvalBlock]) || 'Approval is unavailable for this ACK tool request.'}</p>}
          <select aria-label="Decision for ACK tool action" value={answers.get(item.id) ?? ''} onChange={event => update(item.id, event.target.value)} disabled={disabled || sending}
            className="mt-2 w-full rounded-md border border-theme-border bg-theme-elevated px-2 py-1.5 text-sm text-theme-text-primary">
            <option value="" disabled>Select a decision</option>
            <option value="no">Reject action</option>
            {item.canApprove && <option value="yes">Approve action</option>}
          </select>
        </> : <textarea aria-label="Reply to ACK Agent" rows={2} maxLength={4000} value={answers.get(item.id) ?? ''} onChange={event => update(item.id, event.target.value)} disabled={disabled || sending}
          className="mt-2 w-full resize-y rounded-md border border-theme-border bg-theme-elevated px-2 py-1.5 text-sm text-theme-text-primary" />}
      </div>)}
    </div>
    {(error || textBytes > 4000) && <p role="alert" className="mt-2 text-xs text-red-400">{error || 'ACK Agent text responses must fit within 4000 UTF-8 bytes in total.'}</p>}
    <div className="mt-3 flex justify-end">
      <button type="button" disabled={!ready} onClick={() => void submit()} className="btn-brand rounded-md px-3 py-1.5 text-xs disabled:opacity-40">
        {sending ? 'Waiting for ACK Agent…' : 'Send responses to ACK Agent'}
      </button>
    </div>
  </section>
}
