import { useEffect, useRef } from 'react'
import type { DiagnoseConsentCopy } from '../radar/web/src/context/DiagnoseCustomization'

export const ACK_INVESTIGATION_AGENT = 'ack-agent'
export const ACK_AGENT_SETTINGS_CHANGED = 'radar:ack-agent-settings-changed'
export const ACK_INVESTIGATION_NOTICE = 'ACK Agent provides guidance only. Radar did not verify the answer against cluster evidence.'

export function ackIssueReason(reason?: string) {
  return reason && /^[A-Za-z][A-Za-z0-9_-]{0,79}(?![\s\S])/.test(reason) ? reason : undefined
}

export const ackInvestigationConsent: DiagnoseConsentCopy = {
  title: 'Send resource information to ACK Agent?',
  body: 'Radar sends the resource identifiers above and, if shown, the issue reason to Alibaba Cloud ACK Agent.',
  bullets: [
    'No logs, YAML, Secret contents, or issue messages are collected or sent. No tools or changes are run.',
    ACK_INVESTIGATION_NOTICE,
    'Radar history is private to you, expires after two hours of inactivity, and is lost when the gateway restarts.',
  ],
  settingsLabel: null,
  approveLabel: 'Send to ACK Agent',
}

export function AckFollowupPreview({ question, onSend, onEdit }: {
  question: string
  onSend: () => void
  onEdit: () => void
}) {
  const edit = useRef<HTMLButtonElement>(null)
  useEffect(() => { edit.current?.focus() }, [])
  const tooLong = new TextEncoder().encode(question).length > 4000
  return <section aria-label="Review ACK Agent follow-up" className="rounded-lg border border-theme-border bg-theme-elevated p-3">
    <p className="text-sm font-medium text-theme-text-primary">Review ACK Agent follow-up</p>
    <p className="mt-1 text-xs text-theme-text-secondary">This message will be sent to Alibaba Cloud in the same conversation. Do not include credentials or sensitive data.</p>
    <p data-no-translate className="mt-2 max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded border border-theme-border bg-theme-surface p-2 text-sm text-theme-text-primary" tabIndex={0}>{question}</p>
    {tooLong && <p role="alert" className="mt-2 text-xs text-red-400">The message exceeds the 4000-byte limit.</p>}
    <div className="mt-3 flex justify-end gap-2">
      <button ref={edit} type="button" onClick={onEdit} className="rounded-md border border-theme-border px-3 py-1.5 text-xs text-theme-text-secondary hover:bg-theme-hover">Edit message</button>
      <button type="button" onClick={onSend} disabled={tooLong} className="btn-brand rounded-md px-3 py-1.5 text-xs disabled:opacity-40">Send to ACK Agent</button>
    </div>
  </section>
}
