// 网关前端补丁清单：构建期由 vite transform 钩子应用到纯净上游源码，
// radar 仓库本身零修改。每条 find 必须在目标文件中恰好命中一次，
// 否则构建立即报错——上游演进改了锚点时第一时间暴露，而不是静默丢功能。
//
// 组件 import 走 '@gw' 别名（指向本目录），由 vite.config.gateway.ts 定义。
// file 路径相对 radar 仓库根目录。

// 与运行时 /api/capabilities 注入同源，只扩展网关项目内的类型。
declare module '@skyhook-io/k8s-ui/types/core' {
  interface Capabilities {
    multiClusterGateway?: boolean
  }
}

export interface SourcePatch {
  file: string
  find: string
  replace: string
}

export const gatewayPatches: SourcePatch[] = [
  // ── ACK Agent：保留原调查入口和视图，每轮发送前确认 ──
  {
    file: 'web/src/api/diagnose.ts',
    find: `export interface AgentInfo {`,
    replace: `import type { AckInputBatch, AckInputAnswers } from '@gw/AckInvestigationDisclosure';

export interface AgentInfo {`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `export interface Diagnosis {
  healthy?: boolean;`,
    replace: `export interface Diagnosis {
  ackGuidance?: boolean;
  healthy?: boolean;`,
  },
  {
    file: 'web/src/components/diagnose/AssessmentCard.tsx',
    find: `              tone === "healthy"
                ? HEALTHY_DEFINITION[diagnosis.certainty]
                : CERTAINTY_DEFINITION[diagnosis.certainty]`,
    replace: `              diagnosis.ackGuidance
                ? "ACK Agent guidance"
                : tone === "healthy"
                  ? HEALTHY_DEFINITION[diagnosis.certainty]
                  : CERTAINTY_DEFINITION[diagnosis.certainty]`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `    | "replay_complete";
  phase?: string;`,
    replace: `    | "replay_complete"
    | "ack_input";
  ackInput?: AckInputBatch | null;
  phase?: string;`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `  status: "running" | "stopping" | "done" | "error" | "stopped" | "stale";`,
    replace: `  status: "running" | "stopping" | "done" | "error" | "stopped" | "stale" | "awaiting_input";`,
  },
  {
    file: 'web/src/components/diagnose/Home.tsx',
    find: `const historyStatuses = {`,
    replace: `const historyStatuses = {
  awaiting_input: {
    label: "Waiting for a response",
    short: "Waiting for a response",
    Icon: CircleAlert,
    className: "text-warning-text",
  },`,
  },
  {
    file: 'web/src/components/diagnose/Home.tsx',
    find: `  switch (status) {
    case "running":`,
    replace: `  switch (status) {
    case "awaiting_input":
      return { text: "Waiting for a response", cls: "text-warning-text" };
    case "running":`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `// stopRun cancels a run's in-flight agent.`,
    replace: `export async function resumeACKRun(id: string, body: { batchId: string; answers: AckInputAnswers; ackLanguage: 'zh' | 'en' }): Promise<void> {
  const res = await fetch(\`\${RUNS()}/\${encodeURIComponent(id)}/resume\`, {
    method: "POST",
    credentials: getCredentialsMode(),
    headers: { "Content-Type": "application/json", ...getAuthHeaders(), ...connectionHeaders(connectionHeaderValue()) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await diagnoseError(res);
}

// stopRun cancels a run's in-flight agent.`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `    "replay_complete",
  ] as const)`,
    replace: `    "replay_complete",
    "ack_input",
  ] as const)`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `  onReplayStart?: () => void;`,
    replace: `  onReplayStart?: () => void;
  onAckArchiveReset?: (canContinue: boolean) => void;`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `  es.onopen = () => handlers.onReplayStart?.();`,
    replace: `  es.onopen = () => handlers.onReplayStart?.();
  es.addEventListener("ack_archive_reset", (event: MessageEvent) => {
    if (closed) return;
    let canContinue = false;
    try { canContinue = JSON.parse(event.data)?.canContinue === true; } catch { /* 默认禁用追问 */ }
    handlers.onAckArchiveReset?.(canContinue);
  });
  es.addEventListener("ack_archive_complete", close);`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `      onReplayStart: () => {`,
    replace: `      onAckArchiveReset: (canContinue) => {
        if (!ackInvestigation) return;
        setACKArchiveCanContinue(canContinue);
        discardACKHistory();
        lastProgressAt.current = undefined;
        setHistoryUnavailable(null);
      },
      onReplayStart: () => {`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `  hosted?: boolean;`,
    replace: `  hosted?: boolean;
  ackClusterInstance?: string;`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `    // The backend validates this issue against the investigated resource.`,
    replace: `    ackConfirmed?: boolean;
    ackLanguage?: 'zh' | 'en';
    ackIssueReason?: string;
    ackClusterInstance?: string;
    // The backend validates this issue against the investigated resource.`,
  },
  {
    file: 'web/src/api/diagnose.ts',
    find: `    explainAssessment?: number;
  },
): Promise<void> {`,
    replace: `    explainAssessment?: number;
    ackLanguage?: 'zh' | 'en';
  },
): Promise<void> {`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `export interface Target {
  kind: string;`,
    replace: `import { ACK_INVESTIGATION_AGENT, ACK_AGENT_SETTINGS_CHANGED, ackPageLanguage } from '@gw/AckInvestigationDisclosure';

export interface Target {
  ackIssueReason?: string;
  ackClusterInstance?: string;
  kind: string;`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `    void recheckAgents();
  }, [recheckAgents]);`,
    replace: `    void recheckAgents();
    const onSettingsChange = () => void recheckAgents();
    window.addEventListener(ACK_AGENT_SETTINGS_CHANGED, onSettingsChange);
    return () => window.removeEventListener(ACK_AGENT_SETTINGS_CHANGED, onSettingsChange);
  }, [recheckAgents]);`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `const AGENT_LABELS: Record<string, string> = {
  claude:`,
    replace: `const AGENT_LABELS: Record<string, string> = {
  [ACK_INVESTIGATION_AGENT]: "ACK Agent",
  claude:`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `  const hosted = !!selectedAgentInfo?.hosted;`,
    replace: `  const hosted = !!selectedAgentInfo?.hosted;
  const ackInvestigation = selectedAgent === ACK_INVESTIGATION_AGENT;
  const ackClusterInstance = selectedAgentInfo?.ackClusterInstance;`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `  const startRunRef = useRef<(t: Target) => void>(() => {});
  startRunRef.current = (t: Target) => {`,
    replace: `  const startRunRef = useRef<(t: Target, ackConfirmed?: boolean) => void>(() => {});
  startRunRef.current = (t: Target, ackConfirmed) => {`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `        kind: knownKindForPluralWithGroup(t.kind, t.group) ?? t.kind,
        group: t.group,`,
    replace: `        kind: ackInvestigation ? t.kind : (knownKindForPluralWithGroup(t.kind, t.group) ?? t.kind),
        ...(ackInvestigation && { ackConfirmed, ackLanguage: ackPageLanguage(), ackIssueReason: t.ackIssueReason, ackClusterInstance: t.ackClusterInstance }),
        group: t.group,`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `        lookBack: t.lookBack,
        askedAt: t.askedAt,
      },`,
    replace: `        lookBack: ackInvestigation ? undefined : t.lookBack,
        askedAt: ackInvestigation ? undefined : t.askedAt,
      },`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `        model: model || undefined,
        effort: effort || undefined,`,
    replace: `        model: ackInvestigation ? undefined : (model || undefined),
        effort: ackInvestigation ? undefined : (effort || undefined),`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `      if (!consentedRef.current[consentSurface]) {
        setPendingTarget(t);`,
    replace: `      if (ackInvestigation || !consentedRef.current[consentSurface]) {
        if (ackInvestigation) setActiveRunId(null);
        setPendingTarget(ackInvestigation ? { ...t, ackClusterInstance } : t);`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `    [consentSurface, hosted, giveQuestionBack],`,
    replace: `    [consentSurface, hosted, giveQuestionBack, ackInvestigation, ackClusterInstance],`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `    if (consentBusyRef.current) return;
    if (!consentSurface) {`,
    replace: `    if (consentBusyRef.current) return;
    if (ackInvestigation) {
      if (!pendingTarget || (pendingTarget.context && currentContextRef.current &&
          pendingTarget.context !== currentContextRef.current)) return;
      setConsentError(null);
      setPendingTarget(null);
      writeFocusedRunID(null, false);
      startRunRef.current(pendingTarget, true);
      return;
    }
    if (!consentSurface) {`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseContext.tsx',
    find: `  }, [consentSurface, pendingTarget]);`,
    replace: `  }, [consentSurface, pendingTarget, ackInvestigation, writeFocusedRunID]);`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseSurface.tsx',
    find: `import type { ConsentSubject } from "./AgentControls";`,
    replace: `import type { ConsentSubject } from "./AgentControls";
import { ACK_INVESTIGATION_AGENT, ackInvestigationConsent, ackQuestionConsent } from '@gw/AckInvestigationDisclosure';`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseSurface.tsx',
    find: `  const exampleOpen = isExampleInvestigation(d.activeRunId);`,
    replace: `  const ackInvestigation = d.selectedAgent === ACK_INVESTIGATION_AGENT;
  const pending = d.pendingTarget;
  const pendingSubject = ackInvestigation && pending && !pending.question ? {
    title: [pending.kind, pending.namespace ? pending.namespace + '/' + pending.name : pending.name,
      pending.group ? '(' + pending.group + ')' : '(core API)'].join(' '),
    detail: pending.ackIssueReason,
  } : consentSubject(pending);
  const exampleOpen = isExampleInvestigation(d.activeRunId);`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseSurface.tsx',
    find: `  const openExample = exampleInvestigationOffered({`,
    replace: `  const openExample = !ackInvestigation && exampleInvestigationOffered({`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseSurface.tsx',
    find: `          copy={consentCopy}
          subject={consentSubject(d.pendingTarget)}
          onOpenSettings={openSettings ?? undefined}`,
    replace: `          copy={ackInvestigation ? (pending?.question ? ackQuestionConsent : ackInvestigationConsent) : consentCopy}
          subject={pendingSubject}
          onOpenSettings={openSettings ?? undefined}`,
  },
  {
    file: 'web/src/components/diagnose/DiagnoseSurface.tsx',
    find: `        copy={consentCopy}
        subject={consentSubject(d.pendingTarget)}
        onOpenSettings={openSettings ?? undefined}`,
    replace: `        copy={ackInvestigation ? (pending?.question ? ackQuestionConsent : ackInvestigationConsent) : consentCopy}
        subject={pendingSubject}
        onOpenSettings={openSettings ?? undefined}`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `import { useDiagnose } from "./DiagnoseContext";`,
    replace: `import { useDiagnose } from "./DiagnoseContext";
import { ACK_INVESTIGATION_AGENT } from '@gw/AckInvestigationDisclosure';`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `  const { openInvestigation, agentLabel, questionDraft, saveQuestionDraft } =
    useDiagnose();`,
    replace: `  const { openInvestigation, agentLabel, selectedAgent, questionDraft, saveQuestionDraft } =
    useDiagnose();
  const ackQuestion = selectedAgent === ACK_INVESTIGATION_AGENT;
  const maxNamespaces = ackQuestion ? 1 : MAX_START_NAMESPACES;
  const maxLength = ackQuestion ? 4000 : MAX_QUESTION_LENGTH;`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `  const tooMany = picked.length > MAX_START_NAMESPACES;`,
    replace: `  const tooMany = picked.length > maxNamespaces;`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `  const tooLong = [...question].length > MAX_QUESTION_LENGTH;`,
    replace: `  const questionLength = ackQuestion ? new TextEncoder().encode(question).length : [...question].length;
  const tooLong = questionLength > maxLength;`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `    startIn.length >= MAX_START_NAMESPACES`,
    replace: `    startIn.length >= maxNamespaces`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `        {requireResource ? "Choose a resource and describe what you want to investigate or change." : "Describe a problem, or ask whether something looks right."} {agentLabel}{" "}
        investigates it with Radar’s read-only tools and shows what it found,
        with the evidence.`,
    replace: `        {ackQuestion
          ? requireResource
            ? "Choose a resource and describe what you want ACK Agent to investigate."
            : "Ask ACK Agent a question, or pin a resource to give it a starting point."
          : <>{requireResource ? "Choose a resource and describe what you want to investigate or change." : "Describe a problem, or ask whether something looks right."} {agentLabel}{" "}
              investigates it with Radar’s read-only tools and shows what it found, with the evidence.</>}`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `          maxLength={MAX_QUESTION_LENGTH}`,
    replace: `          maxLength={maxLength}`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: 'content={`${picked.length} namespaces are selected; investigations start across the cluster past ${MAX_START_NAMESPACES}.`}',
    replace: 'content={ackQuestion ? "ACK Agent accepts one starting namespace. Select one to narrow the scope." : `${picked.length} namespaces are selected; investigations start across the cluster past ${MAX_START_NAMESPACES}.`}',
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `                    {tooMany ? \` (\${picked.length} selected)\` : ""}`,
    replace: `                    {tooMany && !ackQuestion ? \` (\${picked.length} selected)\` : ""}`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `          <span className="ml-auto flex items-center gap-1">
            <span className="text-xs text-theme-text-tertiary">`,
    replace: `          <span className="ml-auto flex items-center gap-1">
            {!ackQuestion && <>
            <span className="text-xs text-theme-text-tertiary">`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `              ))}
            </span>
            <button
              type="submit"`,
    replace: `              ))}
            </span>
            </>}
            <button
              type="submit"`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `            Questions can be up to {MAX_QUESTION_LENGTH} characters; this one
            has {[...question].length}.`,
    replace: `            {ackQuestion ? "Enter a question of up to 4000 UTF-8 bytes." : <>Questions can be up to {MAX_QUESTION_LENGTH} characters; this one has {questionLength}.</>}`,
  },
  {
    file: 'web/src/components/diagnose/QuestionComposer.tsx',
    find: `            inputRef={pickerInputRef}
            onPick=`,
    replace: `            inputRef={pickerInputRef}
            ackQuestion={ackQuestion}
            onPick=`,
  },
  {
    file: 'web/src/components/diagnose/ResourcePicker.tsx',
    find: `  onCancel,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;`,
    replace: `  onCancel,
  ackQuestion = false,
}: {
  ackQuestion?: boolean;
  inputRef: React.RefObject<HTMLInputElement | null>;`,
  },
  {
    file: 'web/src/components/diagnose/ResourcePicker.tsx',
    find: `        Pinning starts the investigation at that resource, and lets you apply a
        fix from it.`,
    replace: `        {ackQuestion
          ? "Pinning gives ACK Agent a resource to start with."
          : "Pinning starts the investigation at that resource, and lets you apply a fix from it."}`,
  },
  {
    file: 'web/src/components/diagnose/target.ts',
    find: `export function formatInvestigationTitle(run: InvestigationOpening): string {
  return`,
    replace: `export function formatInvestigationTitle(run: InvestigationOpening & { agent?: string }): string {
  if (run.agent === "ack-agent" && !run.kind && !run.name && !run.question) return "ACK Agent question";
  return`,
  },
  {
    file: 'web/src/components/diagnose/ActivityTurn.tsx',
    find: `  resultSequence?: number;
  explainAssessment?: number;`,
    replace: `  resultSequence?: number;
  ackOpeningQuestion?: string;
  explainAssessment?: number;`,
  },
  {
    file: 'web/src/components/diagnose/ActivityTurn.tsx',
    find: `import { AIMarkdown, CopyButton } from "./AIMarkdown";`,
    replace: `import { AIMarkdown, CopyButton } from "./AIMarkdown";
import ReactMarkdown from "react-markdown";`,
  },
  {
    file: 'web/src/components/diagnose/ActivityTurn.tsx',
    find: `  openingQuestion,
}: {
  turn: Turn;`,
    replace: `  openingQuestion,
  ackReplyPreview,
}: {
  turn: Turn;
  ackReplyPreview?: string;`,
  },
  {
    file: 'web/src/components/diagnose/ActivityTurn.tsx',
    find: `        ) : hideConclusion && hasResult ? (
          assessment ? (`,
    replace: `        ) : ackReplyPreview ? (
          <AckReplyPreview text={ackReplyPreview} />
        ) : hideConclusion && hasResult ? (
          assessment ? (`,
  },
  {
    file: 'web/src/components/diagnose/ActivityTurn.tsx',
    find: `function RunningStatus({`,
    replace: `function AckReplyPreview({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const reveal = useDisclosureReveal<HTMLDivElement>();
  return (
    <div ref={reveal.elementRef} className="space-y-1.5">
      {!expanded && (
        <p className="line-clamp-2 text-xs leading-relaxed text-theme-text-secondary [overflow-wrap:anywhere]">
          <ReactMarkdown allowedElements={[]} unwrapDisallowed>{text}</ReactMarkdown>
        </p>
      )}
      <div id={contentId} hidden={!expanded}>
        {expanded && <AIMarkdown className="text-xs leading-relaxed text-theme-text-secondary [overflow-wrap:anywhere]">{text}</AIMarkdown>}
      </div>
      <button
        type="button"
        aria-controls={contentId}
        aria-expanded={expanded}
        onClick={() => {
          setExpanded(!expanded);
          reveal.revealAfterToggle(!expanded);
        }}
        className="block text-[11px] font-medium text-theme-text-tertiary hover:text-accent-text"
      >
        {expanded ? "Show less" : "Show full reply"}
      </button>
      <p data-turn-assessment-pointer className="flex items-center gap-1.5 text-xs text-theme-text-tertiary">
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden />
        Reply shown in Findings
      </p>
    </div>
  );
}

function RunningStatus({`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                question: ev.question,
                actor: ev.actor,`,
    replace: `                question: ackInvestigation && prev.length === 0 ? undefined : ev.question,
                ackOpeningQuestion: ackInvestigation && prev.length === 0 ? ev.question : undefined,
                actor: ev.actor,`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                            index === 0 && !turn.question
                              ? run.question`,
    replace: `                            index === 0 && !turn.question
                              ? turn.ackOpeningQuestion ?? run.question`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  const questionOnly = isQuestionOnly(run);`,
    replace: `  const questionOnly = isQuestionOnly(run) || (ackInvestigation && !name);`,
  },
  {
    file: 'web/src/components/diagnose/LocalDiagnoseAction.tsx',
    find: `import { recordUsageEvent } from "../../api/usage-data";`,
    replace: `import { recordUsageEvent } from "../../api/usage-data";
import { ACK_INVESTIGATION_AGENT, ackIssueReason } from '@gw/AckInvestigationDisclosure';`,
  },
  {
    file: 'web/src/components/diagnose/LocalDiagnoseAction.tsx',
    find: `      : d.hosted
        ? problem`,
    replace: `      : d.selectedAgent === ACK_INVESTIGATION_AGENT
        ? "Review resource information before sending to ACK Agent"
        : d.hosted
        ? problem`,
  },
  {
    file: 'web/src/components/diagnose/LocalDiagnoseAction.tsx',
    find: `  issueId,
  kind,
  group,
  namespace,
  name,
  size = "default",
}: {
  issueId?: string;`,
    replace: `  issueId,
  issueReason,
  kind,
  group,
  namespace,
  name,
  size = "default",
}: {
  issueId?: string;
  issueReason?: string;`,
  },
  {
    file: 'web/src/components/diagnose/LocalDiagnoseAction.tsx',
    find: `      d.openInvestigation({ kind, group: group ?? "", namespace, name, issueId });`,
    replace: `      d.openInvestigation({ kind, group: group ?? "", namespace, name, issueId,
        ackIssueReason: ackIssueReason(issueReason) });`,
  },
  {
    file: 'web/src/components/diagnose/LocalDiagnoseAction.tsx',
    find: `            : d.hosted
              ? \`Sends this resource's context`,
    replace: `            : d.selectedAgent === ACK_INVESTIGATION_AGENT
              ? "Review resource information before sending to ACK Agent"
              : d.hosted
              ? \`Sends this resource's context`,
  },
  {
    file: 'web/src/components/home/HomeView.tsx',
    find: `<IssueDiagnoseButton size="compact" issueId={issue.id} kind={ref.kind}`,
    replace: `<IssueDiagnoseButton size="compact" issueId={issue.id} issueReason={issue.reason} kind={ref.kind}`,
  },
  {
    file: 'web/src/components/issues/IssuesPane.tsx',
    find: `                <IssueDiagnoseButton
                  issueId={issue.id}`,
    replace: `                <IssueDiagnoseButton
                  issueId={issue.id}
                  issueReason={issue.reason}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `export function InvestigationView({`,
    replace: `import { ACK_INVESTIGATION_AGENT, AckInputPanel, ackPageLanguage, type AckInputBatch } from '@gw/AckInvestigationDisclosure';
import { resumeACKRun } from '../../api/diagnose';

export function InvestigationView({`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  const { kind, namespace, name } = run;`,
    replace: `  const { kind, namespace, name } = run;
  const ackInvestigation = run.agent === ACK_INVESTIGATION_AGENT;`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  const [input, setInput] = useState("");`,
    replace: `  const [input, setInput] = useState("");
  const [ackInput, setACKInput] = useState<AckInputBatch | null>(null);
  const [ackArchiveCanContinue, setACKArchiveCanContinue] = useState<boolean | null>(null);
  const [ackStreamRevision, setACKStreamRevision] = useState(0);`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `    setGone(false);
    setBusy(false);`,
    replace: `    setGone(false);
    setACKArchiveCanContinue(null);
    setACKInput(null);
    followupRequestSerial.current++;
    setBusy(false);`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  const canContinue = canContinueInvestigation(run, lastTurn?.status, gone);
  const canStop = canStopInvestigation(run, busy, gone, lastTurn?.status);`,
    replace: `  const waitingForACKInput = ackInput !== null || (run.status === 'awaiting_input' && !streamReady);
  const canContinue = !waitingForACKInput && (ackArchiveCanContinue === null
    ? canContinueInvestigation(run, lastTurn?.status, gone)
    : ackArchiveCanContinue && !gone);
  const canStop = !waitingForACKInput && ackArchiveCanContinue === null && canStopInvestigation(run, busy, gone, lastTurn?.status);`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `          case "thinking":
            if (ev.token) {`,
    replace: `          case "ack_input": {
            if (!ackInvestigation) break;
            flushReveal(live);
            const batch = ev.ackInput ?? null;
            setACKInput(batch);
            streamInFlightRef.current = !batch;
            if (batch) setNarrowPane("activity");
            if (live) {
              setBusy(!batch);
              refreshRuns();
            }
            break;
          }
          case "thinking":
            if (ev.token) {`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `          case "done": {
            flushReveal(live); // the result can't wait on a reveal animation`,
    replace: `          case "done": {
            // ACK 的 thinking 增量是回复预览，不是独立的推理记录。
            const replacesACKPreview = ackInvestigation && !!ev.diagnosis?.report?.trim();
            if (replacesACKPreview) {
              stopReveal();
              revealBufRef.current = "";
            } else {
              flushReveal(live);
            }`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `              ...investigationTurnWithTerminalEvent(t, ev, live),
              resultSequence: sequence,`,
    replace: `              ...investigationTurnWithTerminalEvent(t, ev, live),
              ...(replacesACKPreview && { timeline: t.timeline.filter((item) => item.kind !== "thinking") }),
              resultSequence: sequence,`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  const turnRunning = lastTurn?.status === "running";`,
    replace: `  const turnRunning = !waitingForACKInput && lastTurn?.status === "running";`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `      {canStop ? (
        <button
          type="button"
          onClick={stop}`,
    replace: `      {canAskQuestion && canContinue && ackFollowupTooLong && (
        <p role="alert" className="mb-2 text-xs text-red-400">The message exceeds the 4000-byte limit.</p>
      )}
      {ackInput ? (
        <AckInputPanel key={ackInput.id} batch={ackInput} target={formatInvestigationTarget(run)} disabled={!streamReady || gone}
          onSend={(answers) => resumeACKRun(run.id, { batchId: ackInput.id, answers, ackLanguage: ackPageLanguage() })} />
      ) : canStop ? (
        <button
          type="button"
          onClick={stop}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `      ) : run.status === "stopping" ? (
        <div className="px-3 py-2 text-xs text-theme-text-secondary">`,
    replace: `      ) : waitingForACKInput ? (
        <div className="px-3 py-2 text-xs text-theme-text-secondary">Waiting for a response</div>
      ) : ackArchiveCanContinue === false ? (
        <div className="px-3 py-2 text-xs text-theme-text-secondary">
          Restored ACK Agent history is read-only. Start a new investigation to continue.
        </div>
      ) : run.status === "stopping" ? (
        <div className="px-3 py-2 text-xs text-theme-text-secondary">`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `          case "history_unavailable":
            setHistoryUnavailable({`,
    replace: `          case "history_unavailable":
            if (ackInvestigation && ev.retryable !== true) {
              discardACKHistory();
            }
            setHistoryUnavailable({`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `      onClosed: (reason) => {
        stopReveal();`,
    replace: `      onClosed: (reason) => {
        if (ackInvestigation && reason === "unavailable") discardACKHistory();
        stopReveal();`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  const updateTurns = (fn: (prev: Turn[]) => Turn[]) => {`,
    replace: `  const discardACKHistory = () => {
    stopReveal();
    revealBufRef.current = "";
    turnsRef.current = [];
    replayTurnsRef.current = [];
    streamInFlightRef.current = false;
    setTurns([]);
    setInput("");
    setACKInput(null);
    refreshRuns();
  };
  const updateTurns = (fn: (prev: Turn[]) => Turn[]) => {`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  const submitFollowup = () => {
    const q = input.trim();
    if (!q || interactionsBlocked) return;
    setInput("");`,
    replace: `  const ackFollowupTooLong = ackInvestigation && new TextEncoder().encode(input.trim()).length > 4000;
  const submitFollowup = () => {
    const q = input.trim();
    if (!q || interactionsBlocked || ackFollowupTooLong) return;
    setInput("");`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `    addTurn(run.id, { question: q }).catch((e) => {`,
    replace: `    addTurn(run.id, { question: q, ...(ackInvestigation && { ackLanguage: ackPageLanguage() }) }).then(() => {
      if (ackArchiveCanContinue === true && serial === followupRequestSerial.current) {
        setStreamReady(false);
        setACKStreamRevision((revision) => revision + 1);
      }
    }).catch((e) => {`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  }, [run.id]);`,
    replace: `  }, [run.id, ackStreamRevision]);`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submitFollowup();`,
    replace: `              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submitFollowup();`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `            disabled={!input.trim() || interactionsBlocked}`,
    replace: `            disabled={!input.trim() || interactionsBlocked || ackFollowupTooLong}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                  Agent reasoning and tool calls`,
    replace: `                  {ackInvestigation ? "ACK Agent conversation" : "Agent reasoning and tool calls"}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                            ? "Reasoning and tool activity will appear here."`,
    replace: `                            ? (ackInvestigation ? "ACK Agent responses will appear here." : "Reasoning and tool activity will appear here.")`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `  const currentAssessmentIdx = assessmentIndexes.at(-1) ?? -1;
  const initialAssessmentIdx = assessmentIndexes[0] ?? -1;`,
    replace: `  const latestAssessmentIdx = assessmentIndexes.at(-1) ?? -1;
  // ACK 的纯文本追问也更新「发现」，但不把它算作结构化评估。
  const currentAssessmentIdx = ackInvestigation
    ? turns.reduce((latest, turn, index) => (
        index > latest && turn.status === "done" && turn.question &&
        !turn.apply && !turn.explainAssessment && turn.diagnosis?.report?.trim()
          ? index
          : latest
      ), latestAssessmentIdx)
    : latestAssessmentIdx;
  const earlierAssessmentCount = assessmentIndexes.filter((index) => index < currentAssessmentIdx).length;
  const initialAssessmentIdx = assessmentIndexes[0] ?? -1;`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                          hideConclusion={index === currentAssessmentIdx}`,
    replace: `                          hideConclusion={index === currentAssessmentIdx && assessmentIndexes.includes(index)}
                          ackReplyPreview={ackInvestigation && index === currentAssessmentIdx ? turn.diagnosis?.report?.trim() : undefined}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                        {showSidePanes &&
                        index === currentAssessmentIdx &&
                        turn.timeline.length === 0 ? (`,
    replace: `                        {showSidePanes && !ackInvestigation &&
                        index === currentAssessmentIdx &&
                        turn.timeline.length === 0 ? (`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                    {hasMultipleAssessments ? (
                      <button
                        type="button"
                        data-investigation-earlier-assessments`,
    replace: `                    {earlierAssessmentCount > 0 ? (
                      <button
                        type="button"
                        data-investigation-earlier-assessments`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                        {assessmentIndexes.length - 1 === 1
                          ? "1 earlier assessment"
                          : \`\${assessmentIndexes.length - 1} earlier assessments\`}`,
    replace: `                        {earlierAssessmentCount === 1
                          ? "1 earlier assessment"
                          : \`\${earlierAssessmentCount} earlier assessments\`}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                          section="conclusion"
                          animate={currentAssessment.animateResult !== false}`,
    replace: `                          section="conclusion"
                          followup={ackInvestigation && !storyShape}
                          animate={currentAssessment.animateResult !== false}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                            ? "Earlier assessment"
                            : assessmentNeedsCurrentStateVerification
                            ? "Assessment before apply"`,
    replace: `                            ? "Earlier assessment"
                            : ackInvestigation && !storyShape
                            ? "ACK Agent guidance"
                            : assessmentNeedsCurrentStateVerification
                            ? "Assessment before apply"`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                  <InvestigationEvidencePane
                    projection={projection}`,
    replace: `                  {(!ackInvestigation || storyShape) && <InvestigationEvidencePane
                    projection={projection}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                            evidence: currentAssessment.diagnosis.evidence,
                          }`,
    replace: `                            evidence: currentAssessment.diagnosis.evidence,
                            ackGuidance: ackInvestigation,
                          }`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationEvidencePane.tsx',
    find: `  story?: {
    summary?: string;`,
    replace: `  story?: {
    ackGuidance?: boolean;
    summary?: string;`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationEvidencePane.tsx',
    find: `            totalCount={capturedTotal}
            keepWhenEmpty`,
    replace: `            totalCount={capturedTotal}
            keepWhenEmpty={!story?.ackGuidance}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                    recordNotes={recordNotes}
                  />`,
    replace: `                    recordNotes={recordNotes}
                  />}`,
  },
  {
    file: 'web/src/components/diagnose/InvestigationView.tsx',
    find: `                  Current assessment, evidence, and next steps`,
    replace: `                  {ackInvestigation ? "ACK Agent guidance" : "Current assessment, evidence, and next steps"}`,
  },
  // ── Helm Catalog：管理当前集群的共享仓库 ──
  {
    file: 'web/src/components/helm/ChartBrowser.tsx',
    find: `import { useCanHelmWrite, useIsAuthEnabled } from '../../contexts/CapabilitiesContext'`,
    replace: `import { useCanHelmWrite, useIsAuthEnabled, useCapabilitiesContext } from '../../contexts/CapabilitiesContext'
import { GatewayHelmRepositories } from '@gw/GatewayHelmRepositories'`,
  },
  {
    file: 'web/src/components/helm/ChartBrowser.tsx',
    find: `export function ChartBrowser({ onChartSelect }: ChartBrowserProps) {
  const [chartSource, setChartSource]`,
    replace: `export function ChartBrowser({ onChartSelect }: ChartBrowserProps) {
  const { multiClusterGateway } = useCapabilitiesContext()
  const [chartSource, setChartSource]`,
  },
  {
    file: 'web/src/components/helm/ChartBrowser.tsx',
    find: `        {/* Repository filter dropdown (only for local) */}`,
    replace: `        {chartSource === 'local' && multiClusterGateway && (
          <GatewayHelmRepositories onRemoved={name => setSelectedRepo(current => current === name ? 'all' : current)} />
        )}
        {/* Repository filter dropdown (only for local) */}`,
  },
  {
    file: 'web/src/components/helm/ChartBrowser.tsx',
    find: `                    <p className="mt-1">
                      Add repositories using <code className="inline-code">helm repo add</code>
                    </p>`,
    replace: `                    {multiClusterGateway ? (
                      <p className="mt-1">Ask a gateway super admin to add a repository for this cluster.</p>
                    ) : (
                      <p className="mt-1">
                        Add repositories using <code className="inline-code">helm repo add</code>
                      </p>
                    )}`,
  },
  // ops 能写已授权的 namespace，但没有创建 namespace 的权限。不要默认请求创建。
  {
    file: 'web/src/components/helm/InstallWizard.tsx',
    find: `  const [createNamespace, setCreateNamespace] = useState(true)`,
    replace: `  const [createNamespace, setCreateNamespace] = useState(false)`,
  },
  // ── Rollout 详情：只给原生 ReplicaSet 版本树补充原地接管的旧 Pod ──
  {
    file: 'web/src/components/resources/renderers/RolloutRenderer.tsx',
    find: `import { useCapabilitiesContext } from '../../../contexts/CapabilitiesContext'
`,
    replace: `import { useCapabilitiesContext } from '../../../contexts/CapabilitiesContext'
import { useAdoptedRolloutPods } from '@gw/useAdoptedRolloutPods'
`,
  },
  {
    file: 'web/src/components/resources/renderers/RolloutRenderer.tsx',
    find: `  const { impersonation } = useCapabilitiesContext()
  const action = useRolloutAction()
  const { data: analysisRunsResponse, error: analysisRunsError } = useRolloutAnalysisRuns(namespace, name)
  const { data: revisions } = useWorkloadRevisions('rollouts', namespace, name)
  const { data: podsResponse } = useWorkloadPods('rollouts', namespace, name)
`,
    replace: `  const { impersonation, multiClusterGateway, username } = useCapabilitiesContext()
  const action = useRolloutAction()
  const { data: analysisRunsResponse, error: analysisRunsError } = useRolloutAnalysisRuns(namespace, name)
  const { data: revisions, isSuccess: revisionsReadable } = useWorkloadRevisions('rollouts', namespace, name)
  const { data: podsResponse, isSuccess: podsReadable } = useWorkloadPods('rollouts', namespace, name)
  const pods = useAdoptedRolloutPods(
    { namespace, name, uid: data?.metadata?.uid ?? '' },
    revisions,
    podsResponse?.pods,
    multiClusterGateway === true && revisionsReadable && podsReadable,
    username,
  )
`,
  },
  {
    file: 'web/src/components/resources/renderers/RolloutRenderer.tsx',
    find: `      pods={podsResponse?.pods}`,
    replace: `      pods={pods}`,
  },

  // ── 实时流量：ACK 应用市场安装，不进入 Radar 的命令或 Helm 安装向导 ──
  {
    file: 'web/src/components/traffic/TrafficWizard.tsx',
    find: `<span>CNI: {cluster?.cni || 'unknown'}</span>`,
    replace: `<span>CNI: {cluster?.cni === 'terway' ? 'Terway' : (cluster?.cni || 'unknown')}</span>`,
  },
  {
    file: 'web/src/components/traffic/TrafficWizard.tsx',
    find: `                  {recommendation.helmChart ? (`,
    replace: `                  {recommendation.name === 'ack-terway-hubble' ? (
                    <button
                      type="button"
                      onClick={() => setState('checking')}
                      className="w-full px-4 py-2 text-sm font-medium rounded btn-brand"
                    >
                      I've installed the ACK app
                    </button>
                  ) : recommendation.helmChart ? (`,
  },
  // ── web/src/App.tsx：网关集群切换器与运维授权提示 ──
  {
    file: 'web/src/App.tsx',
    find: `import { ContextSwitcher } from './components/ContextSwitcher'
`,
    replace: `import { ContextSwitcher } from './components/ContextSwitcher'
import { GatewayClusterSwitcher, GatewayOpsPendingBanner } from '@gw/GatewayClusterSwitcher'
`,
  },
  {
    file: 'web/src/App.tsx',
    find: `              <ContextSwitcher ref={contextSwitcherRef} variant="segment" />`,
    replace: `              {/* Behind the multicluster gateway, cluster scope is a navigation
                  between sibling instances — the in-process context switch is
                  operator-locked there, so the gateway's list replaces it. */}
              {capabilities?.multiClusterGateway
                ? <GatewayClusterSwitcher variant="segment" />
                : <ContextSwitcher ref={contextSwitcherRef} variant="segment" />}`,
  },
  {
    file: 'web/src/App.tsx',
    find: `      {contentReady && <ImpersonationNoticeBanner />}`,
    replace: `      {contentReady && <ImpersonationNoticeBanner />}
      {contentReady && capabilities?.multiClusterGateway && authMe?.username && <GatewayOpsPendingBanner username={authMe.username} />}`,
  },

  // ── web/src/components/nav/PrimaryNavRail.tsx：Applications 提升到第二位 ──
  // 网关形态下应用视图是日常主入口，排在 Home 之后、Resources 之前。
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `  { view: "home", icon: Home, label: "Home" },
  { view: "resources", icon: List, label: "Resources" },
  { view: "issues", icon: AlertTriangle, label: "Issues" },
  { view: "topology", icon: Network, label: "Topology" },
  { view: "applications", icon: Boxes, label: "Applications" },`,
    replace: `  { view: "home", icon: Home, label: "Home" },
  { view: "applications", icon: Boxes, label: "Applications" },
  { view: "resources", icon: List, label: "Resources" },
  { view: "issues", icon: AlertTriangle, label: "Issues" },
  { view: "topology", icon: Network, label: "Topology" },`,
  },

  // ── web/src/components/settings/SettingsDialog.tsx：Multi-Cluster 设置页接线 ──
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot,`,
    replace: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server,`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `import { MyPermissionsContent } from './MyPermissionsDialog'
`,
    replace: `import { MyPermissionsContent } from './MyPermissionsDialog'
import { GatewayClustersSettings, useGatewayAdminMe } from '@gw/GatewayClustersSettings'
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  const capabilities = useCapabilitiesContext()
  const { connection } = useConnection()
`,
    replace: `  const capabilities = useCapabilitiesContext()
  // Multi-Cluster is super-admin-only: the gateway's /api/admins/me decides
  // membership (radar_mc_admins), not the child's capabilities.
  const gatewayAdminMe = useGatewayAdminMe(Boolean(capabilities?.multiClusterGateway))
  const { connection } = useConnection()
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `    { id: 'advanced', label: 'Advanced', icon: SlidersHorizontal, ownerOnly: true, dirty: advancedDirty },
`,
    replace: `    { id: 'advanced', label: 'Advanced', icon: SlidersHorizontal, ownerOnly: true, dirty: advancedDirty },
    // Gateway-injected sections sit at the bottom of the nav, separated from
    // the upstream ones by a divider (see the sidebar map patch below).
    { id: 'clusters', label: 'Multi-Cluster', icon: Server, ownerOnly: false, dirty: false },
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled))`,
    replace: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {!configData && !['overview', 'perms', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
    replace: `            {!configData && !['overview', 'perms', 'clusters', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {operatorManaged && section !== 'perms' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
    replace: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {/* Connection — Cluster + Server merged */}`,
    replace: `            {/* Multi-Cluster — gateway-only cluster adoption, applied live (no save footer) */}
            <div className={clsx(section !== 'clusters' && 'hidden')} role="tabpanel" inert={section !== 'clusters' || undefined}>
              <div className="mb-1">
                <h3 className="text-base font-semibold text-theme-text-primary">Multi-Cluster</h3>
                <p className="mt-0.5 text-xs text-theme-text-tertiary">
                  Clusters served by the multi-cluster gateway. Changes apply immediately — no restart.
                </p>
              </div>
              <div className="mt-3">
                <GatewayClustersSettings active={section === 'clusters'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
  },

  // ── web/src/components/settings/settings-state.ts：section id 联合类型 ──
  {
    file: 'web/src/components/settings/settings-state.ts',
    find: `  | 'perms'
`,
    replace: `  | 'perms'
  | 'clusters'
`,
  },

  // ── Settings → Access：user–project–namespace 授权管理页 ──
  // 补丁按序应用，本组锚点使用上方 Multi-Cluster 补丁应用后的文本。
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server,`,
    replace: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server, Users,`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `import { GatewayClustersSettings, useGatewayAdminMe } from '@gw/GatewayClustersSettings'
`,
    replace: `import { GatewayClustersSettings, useGatewayAdminMe } from '@gw/GatewayClustersSettings'
import { GatewayAccessSettings } from '@gw/GatewayAccessSettings'
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `    { id: 'clusters', label: 'Multi-Cluster', icon: Server, ownerOnly: false, dirty: false },
`,
    replace: `    { id: 'clusters', label: 'Multi-Cluster', icon: Server, ownerOnly: false, dirty: false },
    // Gateway-only, super-admin-only: projects and namespace grants.
    { id: 'access', label: 'Access', icon: Users, ownerOnly: false, dirty: false },
`,
  },
  {
    // 侧栏导航：网关注入段（Multi-Cluster / Access）前加一条横线，
    // 与上游设置项区分；非超管时 clusters 被 filter 掉，横线随之不渲染。
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {navItems.map((i) => (
              <NavItem
                key={i.id}
                item={i}
                active={section === i.id}
                disabled={i.ownerOnly && !operatorManaged && !canAtLeast('owner')}
                onSelect={() => setSection(i.id)}
              />
            ))}`,
    replace: `            {navItems.map((i) => (
              <div key={i.id}>
                {i.id === 'clusters' && <div role="separator" className="mx-2.5 my-2 border-t border-theme-border" />}
                <NavItem
                  item={i}
                  active={section === i.id}
                  disabled={i.ownerOnly && !operatorManaged && !canAtLeast('owner')}
                  onSelect={() => setSection(i.id)}
                />
              </div>
            ))}`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
    replace: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)) && (item.id !== 'access' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {!configData && !['overview', 'perms', 'clusters', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
    replace: `            {!configData && !['overview', 'perms', 'clusters', 'access', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
    replace: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'access' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `              <div className="mt-3">
                <GatewayClustersSettings active={section === 'clusters'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
    replace: `              <div className="mt-3">
                <GatewayClustersSettings active={section === 'clusters'} />
              </div>
            </div>

            {/* Access — gateway-only authorization management, applied live (no save footer) */}
            <div className={clsx(section !== 'access' && 'hidden')} role="tabpanel" inert={section !== 'access' || undefined}>
              <div className="mb-1">
                <h3 className="text-base font-semibold text-theme-text-primary">Access</h3>
                <p className="mt-0.5 text-xs text-theme-text-tertiary">
                  Projects, namespace grants and per-user access. Changes reconcile cluster RBAC immediately — no restart.
                </p>
              </div>
              <div className="mt-3">
                <GatewayAccessSettings active={section === 'access'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
  },
  {
    file: 'web/src/components/settings/settings-state.ts',
    find: `  | 'perms'
  | 'clusters'
`,
    replace: `  | 'perms'
  | 'clusters'
  | 'access'
`,
  },

  // ── Settings → Image registry：阿里云 ACR 镜像仓库独立配置页 ──
  // 从 Multi-Cluster 页尾部拆出，仅超管可见；补丁按序应用，
  // 本组锚点使用上方 Access 补丁应用后的文本。
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server, Users,`,
    replace: `  LayoutDashboard, ChevronRight, AlertTriangle, Coins, EyeOff, Bot, Server, Users, Container,`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `import { GatewayAccessSettings } from '@gw/GatewayAccessSettings'
`,
    replace: `import { GatewayAccessSettings } from '@gw/GatewayAccessSettings'
import { GatewayAcrSettings } from '@gw/GatewayAcrSettings'
import { GatewayAckAgentSettings } from '@gw/GatewayAckAgentSettings'
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `    { id: 'access', label: 'Access', icon: Users, ownerOnly: false, dirty: false },
`,
    replace: `    { id: 'access', label: 'Access', icon: Users, ownerOnly: false, dirty: false },
    // Gateway-only, super-admin-only: Aliyun ACR connection for image suggestions.
    { id: 'acr', label: 'Image registry', icon: Container, ownerOnly: false, dirty: false },
    { id: 'ack-agent', label: 'ACK Agent', icon: Bot, ownerOnly: false, dirty: false },
`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)) && (item.id !== 'access' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
    replace: `  ] as NavItemDef[]).filter((item) => (item.id !== 'substrate' || showSubstrate) && (item.id !== 'cost' || !costDisabled) && (item.id !== 'clusters' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)) && (item.id !== 'access' || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)) && ((item.id !== 'acr' && item.id !== 'ack-agent') || (capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true)))`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {!configData && !['overview', 'perms', 'clusters', 'access', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
    replace: `            {!configData && !['overview', 'perms', 'clusters', 'access', 'acr', 'ack-agent', 'ai', 'privacy', 'substrate'].includes(section) ? (`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'access' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
    replace: `            {operatorManaged && section !== 'perms' && section !== 'clusters' && section !== 'access' && section !== 'acr' && section !== 'ack-agent' && section !== 'ai' && section !== 'privacy' && section !== 'substrate' && <div className="mb-4"><OperatorManagedNotice /></div>}`,
  },
  {
    file: 'web/src/components/settings/SettingsDialog.tsx',
    find: `              <div className="mt-3">
                <GatewayAccessSettings active={section === 'access'} />
              </div>
            </div>

            {/* Connection — Cluster + Server merged */}`,
    replace: `              <div className="mt-3">
                <GatewayAccessSettings active={section === 'access'} />
              </div>
            </div>

            {/* Image registry — gateway-only ACR connection, applied live (no save footer) */}
            <div className={clsx(section !== 'acr' && 'hidden')} role="tabpanel" inert={section !== 'acr' || undefined}>
              <div className="mb-1">
                <h3 className="text-base font-semibold text-theme-text-primary">Image registry</h3>
                <p className="mt-0.5 text-xs text-theme-text-tertiary">
                  Aliyun Container Registry (ACR) connection for image suggestions. Changes apply immediately — no restart.
                </p>
              </div>
              <div className="mt-3">
                <GatewayAcrSettings active={section === 'acr'} />
              </div>
            </div>

            {open && section === 'ack-agent' && capabilities?.multiClusterGateway && gatewayAdminMe?.admin === true && (
              <div role="tabpanel"><GatewayAckAgentSettings /></div>
            )}

            {/* Connection — Cluster + Server merged */}`,
  },
  {
    file: 'web/src/components/settings/settings-state.ts',
    find: `  | 'perms'
  | 'clusters'
  | 'access'
`,
    replace: `  | 'perms'
  | 'clusters'
  | 'access'
  | 'acr'
  | 'ack-agent'
`,
  },

  // ── HomeView：生产集群双人审批队列卡片（全体网关用户可见）──
  // 审批直接上首页：组件自带 multiClusterGateway 门控与“无待办不渲染”，
  // 此处无条件插入 HomeTop 之后、Issues 双栏之前，独立 Radar 下零变化。
  {
    file: 'web/src/components/home/HomeView.tsx',
    find: `import { HomeSections } from './HomeSections'
`,
    replace: `import { HomeSections } from './HomeSections'
import { GatewayApplyRequests } from '@gw/GatewayApplyRequests'
`,
  },
  {
    file: 'web/src/components/home/HomeView.tsx',
    find: `        {/* Issues on the left, the cards beside them.`,
    replace: `        <GatewayApplyRequests active />

        {/* Issues on the left, the cards beside them.`,
  },

  // ── HomeTop：已分配节点不依赖全局节点池；只接受 Gateway 标记过范围的容量数据 ──
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `import { mcpEndpointUrl } from '../../api/config'`,
    replace: `import { mcpEndpointUrl } from '../../api/config'
import { useGatewayAdminMe } from '@gw/GatewayClustersSettings'`,
  },
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `  const { data: capacityData, isError: capacityRefreshFailed, isPending: capacityPending } = useCapacityOverview({ enabled: !!capacityEnabled && !(data.resourceCounts?.restricted ?? []).includes('nodes') })`,
    replace: `  const gateway = useCapabilitiesContext().multiClusterGateway === true
  const gatewayMe = useGatewayAdminMe(gateway && !!capacityEnabled)
  const nonAdmin = gateway && gatewayMe?.admin === false && Boolean(gatewayMe.username)
  const { data: capacityData, isError: capacityRefreshFailed, isPending: capacityPending } = useCapacityOverview({ enabled: !!capacityEnabled && (nonAdmin || !(data.resourceCounts?.restricted ?? []).includes('nodes')) })`,
  },
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `  const nodesUnknown = nodesRestricted || nodesFailed || nodesLoading
  const usageUnreported`,
    replace: `  const nodesUnknown = nodesRestricted || nodesFailed || nodesLoading
  const assignedCapacity = gateway && capacity?.coverage.nodes?.reasonCode === 'assigned_nodes_only' ? capacity : undefined
  const assignedHome = !!capacityEnabled && (nonAdmin || !!assignedCapacity)
  const assignedCount = assignedCapacity?.summary.nodeCount
  const assignedCountMismatch = !nodesUnknown && assignedCount != null && assignedCount !== c.nodes.total
  const assignedNotice = capacityRefreshFailed ? 'Could not load assigned node capacity.'
    : capacityPending || assignedCountMismatch ? 'Reading assigned node capacity…'
    : assignedCount === 0 ? 'No assigned nodes.'
    : !assignedCapacity?.summary.clusterScheduling ? 'Could not load assigned node capacity.' : undefined
  const assignedFigure = nodesUnknown ? (assignedNotice ? undefined : assignedCount) : c.nodes.total
  const assignedSub = nodesUnknown ? (assignedFigure != null ? 'Assigned nodes' : undefined)
    : c.nodes.total === 0 ? undefined
    : c.nodes.ready === c.nodes.total ? 'All nodes ready'
    : <><span>{formatCount(c.nodes.ready)}/{formatCount(c.nodes.total)}</span>{' '}<span>Nodes ready</span></>
  const showCapacityPanel = assignedHome || !nodesRestricted
  const usageUnreported`,
  },
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `!nodesRestricted && '@[760px]:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] @[1150px]:grid-cols-[minmax(0,1.9fr)_minmax(0,1fr)]')}>
        {!nodesRestricted && <Panel`,
    replace: `showCapacityPanel && '@[760px]:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] @[1150px]:grid-cols-[minmax(0,1.9fr)_minmax(0,1fr)]')}>
        {showCapacityPanel && <Panel`,
  },
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `          title={capacityEnabled ? 'Capacity' : 'Nodes'}
          figure={nodesUnknown ? undefined : formatCount(c.nodes.total)}
          sub={nodesRestricted ? 'Nodes can’t be listed here'`,
    replace: `          title={assignedHome ? 'Assigned node capacity' : capacityEnabled ? 'Capacity' : 'Nodes'}
          figure={assignedHome ? (assignedFigure == null ? undefined : formatCount(assignedFigure)) : nodesUnknown ? undefined : formatCount(c.nodes.total)}
          sub={assignedHome ? assignedSub : nodesRestricted ? 'Nodes can’t be listed here'`,
  },
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `          <PoolTable
            pools={shownPools}`,
    replace: `          {assignedHome ? <AssignedHomeCapacity
            notice={assignedNotice}
            scheduling={assignedNotice ? undefined : assignedCapacity?.summary.clusterScheduling}
            onNodes={() => onNavigateToKind('nodes')}
            onCapacity={() => onNavigateToView('capacity')}
          /> : <PoolTable
            pools={shownPools}`,
  },
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `          />
        </Panel>}
        <Panel
          title="Workloads"`,
    replace: `          />}
        </Panel>}
        <Panel
          title="Workloads"`,
  },
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `        {nodesRestricted && (data.namespaceRequests`,
    replace: `        {nodesRestricted && !assignedHome && (data.namespaceRequests`,
  },
  {
    file: 'web/src/components/home/HomeTop.tsx',
    find: `// A tile's key hides when a narrow table shows counts instead of those tiles.`,
    replace: `// 精确观测缺少某项请求代表没有请求该项；未观测、部分采集未读到或无供给记录则不能补零。
function assignedHomeAmount(resource: 'cpu' | 'memory', observation: SchedulingFigures['scheduledRequests'], isRequest = false) {
  const certainty = observation?.certainty
  if (!observation || (certainty !== 'exact' && !(isRequest && certainty === 'lower_bound'))) return null
  const raw = observation.resources[resource]
  const value = raw == null && isRequest && certainty === 'exact' ? 0 : parseQuantity(raw)
  if (value == null || value < 0 || !Number.isFinite(value)) return null
  const floor = certainty === 'lower_bound'
  const [scale, unit]: [number, string] = resource === 'cpu'
    ? value > 0 && value < 0.001 ? [1e-9, 'nCPU'] : [1, 'CPU cores']
    : value === 0 || value >= 2 ** 30 ? [2 ** 30, 'GiB'] : value >= 2 ** 20 ? [2 ** 20, 'MiB'] : value >= 2 ** 10 ? [2 ** 10, 'KiB'] : [1, 'B']
  const scaled = value / scale
  const displayed = floor ? Math.floor(scaled * 1000) / 1000 : scaled
  return { text: new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 }).format(displayed), unit, floor }
}

function AssignedHomeCapacity({ notice, scheduling, onNodes, onCapacity }: {
  notice?: string
  scheduling?: SchedulingFigures
  onNodes: () => void
  onCapacity: () => void
}) {
  const amount = (a: ReturnType<typeof assignedHomeAmount>) => a
    ? <>{a.floor && <><span>At least</span>{' '}</>}<span>{a.text}</span>{' '}<span>{a.unit}</span></>
    : <span className="text-theme-text-tertiary">Unknown</span>
  const linkClass = 'rounded text-xs font-medium text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent'
  return (
    <div>
      {notice ? <p className="py-2 text-xs text-theme-text-tertiary">{notice}</p> : (
        <>
          <table className="mt-2 w-full table-fixed text-left text-xs">
            <thead className="border-b border-theme-border/60 text-theme-text-tertiary">
              <tr><th scope="col" className="w-[28%] pb-1 font-normal">Resource</th><th scope="col" className="pb-1 font-normal">Requested</th><th scope="col" className="pb-1 font-normal">Allocatable</th></tr>
            </thead>
            <tbody className="divide-y divide-theme-border/60 text-theme-text-secondary">
              {(['cpu', 'memory'] as const).map(resource => (
                <tr key={resource}>
                  <th scope="row" className="py-1.5 pr-2 font-medium text-theme-text-primary">{resource === 'cpu' ? 'CPU' : 'Memory'}</th>
                  <td className="py-1.5 pr-2 tabular-nums">{amount(assignedHomeAmount(resource, scheduling?.scheduledRequests, true))}</td>
                  <td className="py-1.5 tabular-nums">{amount(assignedHomeAmount(resource, scheduling?.allocatable))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1 text-xs text-theme-text-tertiary">Whole-node totals include system and other namespace workloads, regardless of the namespace filter.</p>
        </>
      )}
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        <button type="button" onClick={onNodes} className={linkClass}>View assigned nodes</button>
        <button type="button" onClick={onCapacity} className={linkClass}>View capacity</button>
      </div>
    </div>
  )
}

// A tile's key hides when a narrow table shows counts instead of those tiles.`,
  },

  // ── packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx：──
  // ── confirm 策略二次确认门：reviewed apply 落地前本人确认目标清单 ──
  // dual 策略由网关服务端拦截（403 approval_required），此处只管 confirm。
  // 策略 hook 自带独立 query key；独立 Radar 下查询不启用，行为零变化。
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `import { formatApplyError } from '../../utils/k8s-errors'
`,
    replace: `import { formatApplyError } from '../../utils/k8s-errors'
import { useProductionPolicy } from '@gw/productionPolicy'
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `  const titleId = useId()
  const [yaml, setYaml] = useState(initialYaml)
`,
    replace: `  const titleId = useId()
  const productionPolicy = useProductionPolicy()
  const [yaml, setYaml] = useState(initialYaml)
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `  const handleApplyReviewed = useCallback(async () => {
    if (!preview) return
    setError(null)
`,
    replace: `  const handleApplyReviewed = useCallback(async () => {
    if (!preview) return
    // Production "confirm" policy: the operator must acknowledge the exact
    // targets before the reviewed write leaves for the cluster.
    if (productionPolicy.policy === 'confirm') {
      const targets = preview.documents.map(d =>
        \`\${d.kind ?? 'Resource'} \${d.namespace ? \`\${d.namespace}/\` : ''}\${d.name ?? '?'}\`)
      if (!(await productionPolicy.ask(targets))) return
    }
    setError(null)
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `  }, [preview, onApply, onPreview, finishApply, recoverPartialCreate])`,
    replace: `  }, [preview, onApply, onPreview, finishApply, recoverPartialCreate, productionPolicy])`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `      <ConfirmDialog
        open={pendingImport !== null}
`,
    replace: `      <ConfirmDialog
        open={productionPolicy.pending !== null}
        onClose={() => productionPolicy.settle(false)}
        onConfirm={() => productionPolicy.settle(true)}
        variant="warning"
        title="Production cluster — confirm this write"
        message={\`Cluster "\${productionPolicy.clusterName}" is marked production. Confirm the resources below before applying.\`}
        details={(productionPolicy.pending ?? []).join('\\n')}
        confirmLabel="Confirm & apply"
      />
      <ConfirmDialog
        open={pendingImport !== null}
`,
  },

  // ── web/src/components/home/MCPSetupDialog.tsx：MCP 弹窗内置令牌管理 ──
  // 令牌管理的唯一入口（不进 Settings）：网关形态下 MCP 客户端需要 PAT，
  // 此弹窗正是配置客户端的入口，在 Endpoint 与接入指南之间插入凭据段
  // （仅 multiClusterGateway 下渲染；超管额外看到全量令牌概览）。
  {
    file: 'web/src/components/home/MCPSetupDialog.tsx',
    find: `import { copyText } from '@skyhook-io/k8s-ui/utils/clipboard'
`,
    replace: `import { copyText } from '@skyhook-io/k8s-ui/utils/clipboard'
import { GatewayMcpTokens } from '@gw/GatewayMcpTokens'
import { useCapabilitiesContext } from '../../contexts/CapabilitiesContext'
`,
  },
  {
    file: 'web/src/components/home/MCPSetupDialog.tsx',
    find: `  const dialogRef = useRef<HTMLDivElement>(null)
`,
    replace: `  const dialogRef = useRef<HTMLDivElement>(null)
  const capabilities = useCapabilitiesContext()
`,
  },
  {
    file: 'web/src/components/home/MCPSetupDialog.tsx',
    find: `          {/* Setup instructions */}
`,
    replace: `          {/* Credentials — gateway-only: MCP clients authenticate with a PAT */}
          {capabilities?.multiClusterGateway && (
            <div className="space-y-2">
              <GatewayMcpTokens open={open} mcpUrl={mcpUrl} />
            </div>
          )}

          {/* Setup instructions */}
`,
  },

  // ── web/src/components/applications/ApplicationsView.tsx：头部新建 Deployment 与凭据管理入口 ──
  {
    file: 'web/src/components/applications/ApplicationsView.tsx',
    find: `import { WorkloadRevisionsButton } from "../workload/WorkloadRevisionsButton";
`,
    replace: `import { WorkloadRevisionsButton } from "../workload/WorkloadRevisionsButton";
import { CreateDeploymentAction } from "@gw/CreateDeploymentAction";
import { CredentialsAction } from "@gw/CredentialsAction";
`,
  },
  {
    file: 'web/src/components/applications/ApplicationsView.tsx',
    find: `          onSelect={selectApp}
          headerActions={freshness}
          loading
`,
    replace: `          onSelect={selectApp}
          headerActions={<><CreateDeploymentAction namespaces={namespaces} onOpenResource={onOpenResource} /><CredentialsAction namespaces={namespaces} />{freshness}</>}
          loading
`,
  },
  {
    file: 'web/src/components/applications/ApplicationsView.tsx',
    find: `        onSelect={selectApp}
        headerActions={freshness}
      />
`,
    replace: `        onSelect={selectApp}
        headerActions={<><CreateDeploymentAction namespaces={namespaces} onOpenResource={onOpenResource} /><CredentialsAction namespaces={namespaces} />{freshness}</>}
      />
`,
  },

  // ── packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx：Set image 左侧的 Service 引导入口插槽 ──
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  // Port forward render prop (injected by platform)
  renderPortForward?: (props: { type: 'pod' | 'service'; namespace: string; name: string; className?: string }) => React.ReactNode
`,
    replace: `  // Guided Deployment editor (gateway host), rendered left of Set Ingress.
  editDeploymentAction?: React.ReactNode
  // Guided canary release (gateway host), rendered left of Set Ingress.
  setCanaryAction?: React.ReactNode
  // Guided hybrid scheduling via ACK ResourcePolicy (gateway host), rendered right of Canary.
  hybridScheduleAction?: React.ReactNode
  // Guided batched rolling update via Argo Rollouts (gateway host), rendered left of Set Ingress.
  rollingUpdateAction?: React.ReactNode
  // Revert an inline Rollout to a Deployment (gateway host), rendered right of Rolling Update.
  convertToDeploymentAction?: React.ReactNode
  // Guided autoscaling (HPA/CronHPA/AHPA, gateway host), rendered right of Convert to Deployment.
  autoscalingAction?: React.ReactNode
  // Guided Ingress editor (gateway host), rendered left of Set Service.
  setIngressAction?: React.ReactNode
  // Guided Service editor (gateway host), rendered left of Set image.
  setServiceAction?: React.ReactNode

  // Port forward render prop (injected by platform)
  renderPortForward?: (props: { type: 'pod' | 'service'; namespace: string; name: string; className?: string }) => React.ReactNode
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `onLoadImages, onSetImages, isSettingImages, imageOwnership,`,
    replace: `onLoadImages, onSetImages, isSettingImages, imageOwnership, setServiceAction, setIngressAction, setCanaryAction, hybridScheduleAction, rollingUpdateAction, convertToDeploymentAction, autoscalingAction, editDeploymentAction,`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `          {onLoadImages && onSetImages && !data?.metadata?.deletionTimestamp && (
            <Tooltip content={setImageBlocked} disabled={!setImageBlocked} delay={150}>
              <button
                onClick={() => setShowSetImage(true)}`,
    replace: `          {editDeploymentAction}
          {setCanaryAction}
          {hybridScheduleAction}
          {rollingUpdateAction}
          {convertToDeploymentAction}
          {autoscalingAction}
          {setIngressAction}
          {setServiceAction}
          {onLoadImages && onSetImages && !data?.metadata?.deletionTimestamp && (
            <Tooltip content={setImageBlocked} disabled={!setImageBlocked} delay={150}>
              <button
                onClick={() => setShowSetImage(true)}`,
  },

  // ── packages/k8s-ui/src/components/shared/SetImageDialog.tsx：ACR 镜像级联选择 ──
  // 网关形态下每容器改两行布局（第一行容器名 + Current image，第二行
  // New image 输入框独占整行），输入框替换为级联 combobox：聚焦展开
  // 命名空间→仓库→tag 三列面板（随选随取），点 tag 写入该容器草稿，
  // 也接受全自定义输入。enabled={!disabled} 保证提交中不取数。
  // 独立 Radar（无 /c/<name> 前缀）或未配置 ACR 时退化为普通输入框。
  {
    file: 'packages/k8s-ui/src/components/shared/SetImageDialog.tsx',
    find: `import { clsx } from 'clsx'
`,
    replace: `import { AcrImagePicker } from '@gw/AcrImagePicker'
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/SetImageDialog.tsx',
    find: `        <div className="hidden grid-cols-[minmax(100px,0.6fr)_minmax(0,1fr)_minmax(0,1.2fr)] gap-3 border-b border-theme-border bg-theme-base px-3 py-2 text-[11px] font-medium text-theme-text-tertiary sm:grid">
          <span>Name</span>
          <span>Current image</span>
          <span>New image</span>
        </div>
`,
    replace: '',
  },
  {
    file: 'packages/k8s-ui/src/components/shared/SetImageDialog.tsx',
    find: `              <div
                key={key}
                className="grid gap-2 px-3 py-3 sm:grid-cols-[minmax(100px,0.6fr)_minmax(0,1fr)_minmax(0,1.2fr)] sm:items-center sm:gap-3"
              >
                <div className="min-w-0 font-mono text-xs font-medium text-theme-text-primary">
                  {container.name}
                </div>
                <div className="min-w-0">
                  <div className="break-all font-mono text-[11px] text-theme-text-tertiary">
                    {container.image}
                  </div>
                  {currentChanged && (
                    <Badge severity="warning" size="sm" className="mt-1">
                      Changed in cluster
                    </Badge>
                  )}
                </div>
                <input
                  type="text"
                  value={drafts[key] ?? container.image}
                  onChange={(event) => onChange(container, event.target.value)}
                  disabled={disabled}
                  aria-label={\`New image for \${container.name}\`}
                  aria-invalid={empty || undefined}
                  spellCheck={false}
                  className={clsx(
                    'min-w-0 rounded-md border bg-theme-field px-2.5 py-2 font-mono text-xs text-theme-text-primary outline-none focus:ring-1 disabled:opacity-50',
                    empty
                      ? 'border-red-500/60 focus:border-red-500 focus:ring-red-500'
                      : 'border-theme-border focus:border-skyhook-500 focus:ring-skyhook-500',
                  )}
                />
              </div>`,
    replace: `              <div key={key} className="grid gap-2 px-3 py-3">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-mono text-xs font-medium text-theme-text-primary">
                    {container.name}
                  </span>
                  <span className="text-[11px] text-theme-text-tertiary">Current image</span>
                  <span className="min-w-0 break-all font-mono text-[11px] text-theme-text-tertiary">
                    {container.image}
                  </span>
                  {currentChanged && (
                    <Badge severity="warning" size="sm">
                      Changed in cluster
                    </Badge>
                  )}
                </div>
                <div className="min-w-0">
                  <span className="text-[11px] font-medium text-theme-text-tertiary">New image</span>
                  <AcrImagePicker
                    className="mt-1"
                    value={drafts[key] ?? container.image}
                    onChange={(image) => onChange(container, image)}
                    enabled={!disabled}
                    disabled={disabled}
                    invalid={empty}
                    ariaLabel={\`New image for \${container.name}\`}
                  />
                </div>
              </div>`,
  },

  // ── web/src/components/workload/WorkloadView.tsx：应用内视图接线 Set Service ──
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `import { supportsWorkloadRevisions, WorkloadRevisionsButton } from './WorkloadRevisionsButton'
`,
    replace: `import { supportsWorkloadRevisions, WorkloadRevisionsButton } from './WorkloadRevisionsButton'
import { SetServiceAction } from '@gw/SetServiceAction'
import { SetIngressAction } from '@gw/SetIngressAction'
import { SetCanaryAction } from '@gw/SetCanaryAction'
import { HybridScheduleAction } from '@gw/HybridScheduleAction'
import { RollingUpdateAction } from '@gw/RollingUpdateAction'
import { ConvertToDeploymentAction } from '@gw/ConvertToDeploymentAction'
import { AutoscalingAction } from '@gw/AutoscalingAction'
import { EditDeploymentAction } from '@gw/EditDeploymentAction'
import { GatewayNodeLabelsAction } from '@gw/GatewayNodeLabelsAction'
import { ProjectNodeMetadataActions } from '@gw/GatewayBulkNodeLabels'
import { isCoreNode as isCoreNodeTarget, useGatewayProjectNodeActions } from '@gw/useNodeLabelAdmin'
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `  const actionsBarProps = useMemo(
    () => ({
      ...baseActionsBarProps,
`,
    replace: `  // Gateway write-action gate: the same namespace workload-write probe upstream
  // uses for Scale/Restart. canPatchWorkload itself is local to useActionsBarProps
  // (out of scope here), so recompute it from this component's own nsCaps.
  const gatewayWorkloadWriteAllowed = !workloadWritesPending && canPatchWorkloadKind({ name: apiKind, group: effectiveGroup }, workloadWrites)
  const actionsBarProps = useMemo(
    () => ({
      ...baseActionsBarProps,
      // Gateway write actions follow the upstream workload-write gate: hidden
      // for readonly (view) users, the same signal that hides upstream
      // Restart/Rollback/Scale/Set image.
      // 归属和系统标签由超管管理，项目变更使用专用动作。
      editDeploymentAction: gatewayWorkloadWriteAllowed ? <EditDeploymentAction data={resource} namespace={namespace} name={name} scalers={relationships?.scalers} /> : undefined,
      setCanaryAction: gatewayWorkloadWriteAllowed ? <SetCanaryAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
      hybridScheduleAction: gatewayWorkloadWriteAllowed ? <HybridScheduleAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
      rollingUpdateAction: gatewayWorkloadWriteAllowed ? <RollingUpdateAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
      convertToDeploymentAction: gatewayWorkloadWriteAllowed ? <ConvertToDeploymentAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
      autoscalingAction: gatewayWorkloadWriteAllowed ? <AutoscalingAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
      setIngressAction: gatewayWorkloadWriteAllowed ? <SetIngressAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
      setServiceAction: gatewayWorkloadWriteAllowed ? <SetServiceAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
      nodeLabelsAction: isCoreNode && resource?.metadata?.uid ? <>
        <GatewayNodeLabelsAction node={name} />
        <ProjectNodeMetadataActions targets={[{ name, uid: resource.metadata.uid }]} />
      </> : undefined,
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `    [
      baseActionsBarProps,
      loadImagesWithTargetOwnership,
      submitAndOpenRun,
      imageOwnership,
      onCompareTo,
      onCompareAcrossClusters,
    ],
  )`,
    replace: `    [
      baseActionsBarProps,
      gatewayWorkloadWriteAllowed,
      isCoreNode,
      resource?.metadata?.uid,
      loadImagesWithTargetOwnership,
      submitAndOpenRun,
      imageOwnership,
      onCompareTo,
      onCompareAcrossClusters,
      resource,
      relationships?.scalers,
      namespace,
      name,
      navigateToResource,
    ],
  )`,
  },

  // 抽屉和 GPU 行动作也使用同一份伸缩器判断，不改上游权限门控。
  {
    file: 'web/src/components/resources/renderers/WorkloadRenderer.tsx',
    find: `import type { ReactNode } from 'react'`,
    replace: `import type { ReactNode } from 'react'
import { CHECKING_REPLICA_SCALERS, useReplicaScaling } from '@gw/workloadTarget'`,
  },
  {
    file: 'web/src/components/resources/renderers/WorkloadRenderer.tsx',
    find: `  const hpaRefs = (scaleBlockedBy ?? []).filter(ref => {`,
    replace: `  const replicaScaling = useReplicaScaling(data, namespace, scaleBlockedBy, canScale && Boolean(SCALE_WRITE_KEYS[kind]))
  const hpaRefs = (replicaScaling.scalers ?? []).filter(ref => {`,
  },
  {
    file: 'web/src/components/resources/renderers/WorkloadRenderer.tsx',
    find: `      scaleBlockedBy={scaleBlockedBy}`,
    replace: `      scaleBlockedBy={replicaScaling.scalers}`,
  },
  {
    file: 'web/src/components/resources/renderers/WorkloadRenderer.tsx',
    find: `      scaleDeniedReason={scaleDeniedReason}`,
    replace: `      scaleDeniedReason={scaleDeniedReason ?? (replicaScaling.checking ? CHECKING_REPLICA_SCALERS : undefined)}`,
  },
  {
    file: 'web/src/components/gpus/GPUWorkloadRowActions.tsx',
    find: `  manualScaleBlockedReason,
  replicaScalers,
`,
    replace: '',
  },
  {
    file: 'web/src/components/gpus/GPUWorkloadRowActions.tsx',
    find: `import type { GPUWorkloadRow } from '../../api/gpus'`,
    replace: `import type { GPUWorkloadRow } from '../../api/gpus'
import { useReplicaScaling } from '@gw/workloadTarget'`,
  },
  {
    file: 'web/src/components/gpus/GPUWorkloadRowActions.tsx',
    find: `  const scalers = replicaScalers(resource.relationships?.scalers)`,
    replace: `  const replicaScaling = useReplicaScaling({ ...resource.data, kind: row.ref.kind, metadata: { name } }, namespace, resource.relationships?.scalers, active && Boolean(uid))`,
  },
  {
    file: 'web/src/components/gpus/GPUWorkloadRowActions.tsx',
    find: `    blockedReason: scalers ? manualScaleBlockedReason(scalers) : undefined,`,
    replace: `    blockedReason: replicaScaling.reason,`,
  },

  // 引导式 Edit 的副本约束同时覆盖 YAML 预览和正式提交，不影响普通 YAML 编辑器。
  {
    file: 'web/src/components/shared/CreateResourceDialog.tsx',
    find: `export function CreateResourceDialog(props: Omit<BaseProps, 'onApply' | 'isApplying' | 'onPreview' | 'isPreviewing' | 'previewError' | 'schemaLoader'>) {`,
    replace: `export function CreateResourceDialog({ validateManifest, validatePreview, ...props }: Omit<BaseProps, 'onApply' | 'isApplying' | 'onPreview' | 'isPreviewing' | 'previewError' | 'schemaLoader'> & {
  validateManifest?: (yaml: string) => void
  validatePreview?: (result: Awaited<ReturnType<NonNullable<BaseProps['onPreview']>>>, yaml: string, preserveReplicas?: boolean) => string | undefined
}) {`,
  },
  {
    file: 'web/src/components/shared/CreateResourceDialog.tsx',
    find: `      onApply={(params) => applyResource.mutateAsync(params)}
      isApplying={applyResource.isPending}
      onPreview={features?.yamlReview ? (params) => previewResources.mutateAsync(params) : undefined}`,
    replace: `      onApply={async (params) => {
        validateManifest?.(params.yaml)
        return applyResource.mutateAsync(params)
      }}
      isApplying={applyResource.isPending}
      onPreview={features?.yamlReview || validatePreview ? async (params) => {
        validateManifest?.(params.yaml)
        const result = await previewResources.mutateAsync(params)
        const reviewedYaml = validatePreview?.(result, params.yaml)
        if (reviewedYaml === undefined) return result
        validateManifest?.(reviewedYaml)
        const refreshed = await previewResources.mutateAsync({ ...params, yaml: reviewedYaml })
        validatePreview?.(refreshed, reviewedYaml, true)
        return { ...refreshed, reviewedYaml }
      } : undefined}`,
  },
  // 多资源创建时，向导从真实回执中定位工作负载；既有调用方仍可只使用首条回执。
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `  onCreated?: (result: ApplyResult, submittedYaml: string) => void`,
    replace: `  onCreated?: (result: ApplyResult, submittedYaml: string, results: ApplyResult[]) => void`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `        onCreated(results[0], submittedYaml)`,
    replace: `        onCreated(results[0], submittedYaml, results)`,
  },
  // 编辑流程可能补回当前副本数；只把二次审查通过的 YAML 用于展示和提交，
  // 写入失败时从原草稿重新预览，避免把补回的副本数当成用户要求修改的值。
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `    documents: YamlPreviewResult[]
    nonAtomic: boolean
    context?: string
  }>`,
    replace: `    documents: YamlPreviewResult[]
    nonAtomic: boolean
    context?: string
    reviewedYaml?: string
  }>`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `  const [preview, setPreview] = useState<{
    yaml: string`,
    replace: `  const [preview, setPreview] = useState<{
    yaml: string
    draftYaml: string`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `        setPreview({
          yaml,
          mode,`,
    replace: `        setPreview({
          yaml: result.reviewedYaml ?? yaml,
          draftYaml: yaml,
          mode,`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `          const refreshed = await onPreview({
            yaml: preview.yaml,`,
    replace: `          const refreshed = await onPreview({
            yaml: preview.draftYaml,`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/CreateResourceDialog.tsx',
    find: `            ...preview,
            documents: refreshed.documents,`,
    replace: `            ...preview,
            yaml: refreshed.reviewedYaml ?? preview.draftYaml,
            documents: refreshed.documents,`,
  },

  // ── packages/k8s-ui/src/components/workload/WorkloadView.tsx：──
  // ── 全屏概览卡片式动作布局 ──
  // 上游全屏 Overview（WorkloadOverviewTab/RuntimeCard）副本数只读，Scale 只做在
  // drawer 的 WorkloadRenderer 里。网关把 Scale + Set image 收进 Runtime 卡片头部，
  // Canary/Ingress/Service 收进 Serving configuration 卡片头部；顶部 tab strip
  // 动作栏仅对 replicated 概览（deployments/statefulsets/daemonsets）让出这些
  // 入口，其余 kind（rollouts/jobs 等）与 drawer 动作栏保持上游原样。
  // 懒加载：k8s-ui 根 barrel 会静态带上 WorkloadView，eager import 会把网关
  // 取数模块拉进所有引用 barrel 的测试的模块图（其 client mock 只有部分导出），
  // 故用 lazy+Suspense。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `import type { ScalerDiagnosis } from '../resources/renderers/WorkloadRenderer'
`,
    replace: `import type { ScalerDiagnosis } from '../resources/renderers/WorkloadRenderer'
import { lazy, Suspense, createContext, useContext } from 'react'
const ScaleWorkloadAction = lazy(() => import('@gw/ScaleWorkloadAction').then((m) => ({ default: m.ScaleWorkloadAction })))
const SetImageAction = lazy(() => import('@gw/SetImageAction').then((m) => ({ default: m.SetImageAction })))
// 全屏概览卡片动作插槽：WorkloadView 层组装，WorkloadOverviewTab 经 context
// 消费，避免穿透 InfoTab 逐层加 props。
const GatewayOverviewCardActionsContext = createContext<{ runtime?: ReactNode; serving?: ReactNode } | null>(null)
`,
  },
  // RuntimeCard 签名：extraAction 插槽（Set image 入口）。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  relationships,
  onNavigate,
  onSwitchToLogs,
}: {
`,
    replace: `  relationships,
  onNavigate,
  onSwitchToLogs,
  extraAction,
}: {
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  relationships?: Relationships
  onNavigate?: NavigateToResource
  onSwitchToLogs?: () => void
}) {
`,
    replace: `  relationships?: Relationships
  onNavigate?: NavigateToResource
  onSwitchToLogs?: () => void
  /** Gateway slot: Set image entry rendered beside Scale (host-built, lazy). */
  extraAction?: ReactNode
}) {
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `    <OverviewCard
      title="Runtime"
      icon={Boxes}
      action={onSwitchToLogs && (
        <button type="button" onClick={onSwitchToLogs} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
          <Terminal className="h-3.5 w-3.5" />
          Logs
        </button>
      )}
    >`,
    replace: `    <OverviewCard
      title="Runtime"
      icon={Boxes}
      action={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {/* Gateway-only: quick Scale + Set image beside Logs, mirroring the drawer's
              WorkloadRenderer / ResourceActionsBar controls (same capability gating). */}
          <Suspense fallback={null}>
            <ScaleWorkloadAction data={resource} apiKind={apiKind} namespace={namespace} relationships={relationships} />
          </Suspense>
          {extraAction}
          {onSwitchToLogs && (
            <button type="button" onClick={onSwitchToLogs} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
              <Terminal className="h-3.5 w-3.5" />
              Logs
            </button>
          )}
        </div>
      }
    >`,
  },
  // WorkloadView 层组装卡片动作 + 顶部动作栏让出入口（仅 replicated 概览）。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  const actionsBarPropsForState = resourceGone ? undefined : effectiveActionsBarProps
`,
    replace: `  const actionsBarPropsForState = resourceGone ? undefined : effectiveActionsBarProps
  // Gateway: the fullscreen replicated overview moves Set image into the Runtime card
  // and Canary/Ingress/Service into the Serving configuration card; the tab strip bar
  // keeps them for every other kind, and the drawer bar is untouched.
  const gatewayOverviewCardsActive = !resourceGone &&
    isRuntimeWorkloadOverviewKind(selectedResource.kind, selectedResource.group) &&
    runtimeOverviewShape(selectedResource.kind) === 'replicated'
  const gatewayBarProps = gatewayOverviewCardsActive && actionsBarPropsForState
    ? { ...actionsBarPropsForState, setCanaryAction: undefined, setIngressAction: undefined, setServiceAction: undefined, onLoadImages: undefined, onSetImages: undefined }
    : actionsBarPropsForState
  const gatewayCardActions = gatewayOverviewCardsActive && actionsBarPropsForState
    ? {
        runtime: actionsBarPropsForState.onLoadImages && actionsBarPropsForState.onSetImages && !resource?.metadata?.deletionTimestamp
          ? (
              <Suspense fallback={null}>
                <SetImageAction
                  resource={selectedResource}
                  data={resource}
                  onLoadImages={actionsBarPropsForState.onLoadImages}
                  onSetImages={actionsBarPropsForState.onSetImages}
                  isSettingImages={actionsBarPropsForState.isSettingImages}
                  imageOwnership={actionsBarPropsForState.imageOwnership}
                  workloadActionAccess={actionsBarPropsForState.workloadActionAccess}
                  capabilityReasons={actionsBarPropsForState.capabilityReasons}
                  capabilityNeeds={actionsBarPropsForState.capabilityNeeds}
                  impersonation={actionsBarPropsForState.impersonation}
                />
              </Suspense>
            )
          : undefined,
        serving: (
          <>
            {actionsBarPropsForState.setCanaryAction}
            {actionsBarPropsForState.setIngressAction}
            {actionsBarPropsForState.setServiceAction}
          </>
        ),
      }
    : null
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `      tabStripEnd={<ResourceActionsBar key={actionsBarKey} resource={selectedResource} data={resource} hideLogs {...actionsBarPropsForState} leadingActions={workspaceHeader ? headerActions : undefined} />}
`,
    replace: `      tabStripEnd={<ResourceActionsBar key={actionsBarKey} resource={selectedResource} data={resource} hideLogs {...gatewayBarProps} leadingActions={workspaceHeader ? headerActions : undefined} />}
`,
  },
  // context 传递卡片动作给 WorkloadOverviewTab（跳过 InfoTab 的 props 层）。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `            <SummaryOwnsDiagnosisContext.Provider value={effectiveTab === 'spec' && Boolean(expandedSummary)}>
            <InfoTab
`,
    replace: `            <SummaryOwnsDiagnosisContext.Provider value={effectiveTab === 'spec' && Boolean(expandedSummary)}>
            <GatewayOverviewCardActionsContext.Provider value={gatewayCardActions}>
            <InfoTab
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `            />
            </SummaryOwnsDiagnosisContext.Provider>
`,
    replace: `            />
            </GatewayOverviewCardActionsContext.Provider>
            </SummaryOwnsDiagnosisContext.Provider>
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  const apiKind = kindToPluralWithGroup(selectedResource.kind, selectedResource.group ?? '')
`,
    replace: `  const apiKind = kindToPluralWithGroup(selectedResource.kind, selectedResource.group ?? '')
  const gatewayCardActions = useContext(GatewayOverviewCardActionsContext)
`,
  },
  // Serving configuration 卡片：replicated 概览常驻（尚无 Service/Ingress 时
  // 创建入口也在这里），action 区承载 Canary/Ingress/Service。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `    const servingCard = showServingPath ? (
      <ServingConfigurationCard
        groups={servingRelationshipGroups}
        details={servingResources}
        renderPortAction={renderServicePortAction}
        renderPortPanel={renderServicePortPanel}
        onNavigate={onNavigate}
        onSwitchToTopology={onSwitchToTopology}
      />
    ) : null
`,
    replace: `    const servingCard = showServingPath || gatewayCardActions?.serving ? (
      <ServingConfigurationCard
        groups={servingRelationshipGroups}
        details={servingResources}
        renderPortAction={renderServicePortAction}
        renderPortPanel={renderServicePortPanel}
        onNavigate={onNavigate}
        onSwitchToTopology={onSwitchToTopology}
        extraAction={gatewayCardActions?.serving}
      />
    ) : null
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `        relationships={relationships}
        onNavigate={onNavigate}
        onSwitchToLogs={onSwitchToLogs}
      />
    )
`,
    replace: `        relationships={relationships}
        onNavigate={onNavigate}
        onSwitchToLogs={onSwitchToLogs}
        extraAction={gatewayCardActions?.runtime}
      />
    )
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `function ServingConfigurationCard({
  groups,
  details = [],
  renderPortAction,
  renderPortPanel,
  onNavigate,
  onSwitchToTopology,
}: {
  groups: RelationshipGroup[]
  details?: ServingResourceDetail[]
  renderPortAction?: (props: ServicePortRenderProps) => ReactNode
  renderPortPanel?: (props: ServicePortRenderProps) => ReactNode
  onNavigate?: NavigateToResource
  onSwitchToTopology?: () => void
}) {
`,
    replace: `function ServingConfigurationCard({
  groups,
  details = [],
  renderPortAction,
  renderPortPanel,
  onNavigate,
  onSwitchToTopology,
  extraAction,
}: {
  groups: RelationshipGroup[]
  details?: ServingResourceDetail[]
  renderPortAction?: (props: ServicePortRenderProps) => ReactNode
  renderPortPanel?: (props: ServicePortRenderProps) => ReactNode
  onNavigate?: NavigateToResource
  onSwitchToTopology?: () => void
  /** Gateway slot: Canary/Ingress/Service entries (host-built). */
  extraAction?: ReactNode
}) {
`,
  },
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `      title="Serving configuration"
      icon={Network}
      action={onSwitchToTopology && (
        <button type="button" onClick={onSwitchToTopology} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
          <GitBranch className="h-3.5 w-3.5" />
          Topology
        </button>
      )}
`,
    replace: `      title="Serving configuration"
      icon={Network}
      action={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {extraAction}
          {onSwitchToTopology && (
            <button type="button" onClick={onSwitchToTopology} className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline">
              <GitBranch className="h-3.5 w-3.5" />
              Topology
            </button>
          )}
        </div>
      }
`,
  },
  // Serving 卡片常驻后的空态文案（上游仅有 serving 关系时才渲染该卡片）。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  const pathDetail =
    entrypointCount > 0 && serviceCount > 0
`,
    replace: `  const pathDetail =
    serviceCount === 0 && entrypointCount === 0
      ? 'No Service or entry point targets this workload yet.'
      : entrypointCount > 0 && serviceCount > 0
`,
  },
  // 空态徽标改 'Not exposed'：词典里 'None' 已译作分组语义的“不分组”，撞义。
  {
    file: 'packages/k8s-ui/src/components/workload/WorkloadView.tsx',
    find: `  return { label: 'No serving path detected', badge: 'None', severity: 'neutral' }
`,
    replace: `  return { label: 'No serving path detected', badge: 'Not exposed', severity: 'neutral' }
`,
  },

  {
    file: 'web/src/components/ui/Omnibar.tsx',
    find: `shownNote ? 'No matches in what Radar searched.'`,
    replace: `(shownNote || (searchData && searchData.total_matched == null)) ? 'No matches in what Radar searched.'`,
  },

  {
    file: 'web/src/components/capacity/shared.tsx',
    find: `  if (response.state === "syncing")
    return (`,
    replace: `  if (response.coverage?.nodePools?.reasonCode === "assigned_subview_unavailable")
    return (
      <ScreenEmptyState
        icon={Gauge}
        title="Capacity unavailable in this view"
        detail="This data cannot be attributed to assigned nodes. Use Capacity overview for assigned node capacity."
      />
    );
  if (response.state === "syncing")
    return (`,
  },

  // ── 已分配节点容量：沿用原生容量卡，不把下界画成整机占比 ──
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `  const response = query.data;
  const hasObservableSurface =`,
    replace: `  const response = query.data;
  const assigned = response?.coverage.nodes?.reasonCode === "assigned_nodes_only";
  const hasObservableSurface =`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `  const stateWithSurface =
    (response?.state === "not_detected" || response?.state === "denied") &&
    hasObservableSurface;`,
    replace: `  const stateWithSurface =
    (assigned || response?.state === "not_detected" || response?.state === "denied") &&
    hasObservableSurface;`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `  const karpenterActive = data.state === "available";`,
    replace: `  const karpenterActive = !assigned && data.state === "available";`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `      <ScreenEmptyState
        icon={Layers3}
        title="NodePool inventory unavailable"
        detail={coverageMessage(data.coverage.nodePools, "NodePool inventory")}
      />`,
    replace: `      <GatewayCapacityGate>
        <ScreenEmptyState
          icon={Layers3}
          title="NodePool inventory unavailable"
          detail={coverageMessage(data.coverage.nodePools, "NodePool inventory")}
        />
      </GatewayCapacityGate>`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `                  Capacity overview
                </h1>
                <span className="text-xs text-theme-text-tertiary">
                  cluster capacity posture · read-only diagnosis`,
    replace: `                  {assigned ? "Assigned node capacity" : "Capacity overview"}
                </h1>
                <span className="text-xs text-theme-text-tertiary">
                  {assigned ? "assigned nodes · read-only diagnosis" : "cluster capacity posture · read-only diagnosis"}`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `      {coverageIsDenied(coverage.nodePools) && (`,
    replace: `      {!assigned && coverageIsDenied(coverage.nodePools) && (`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `        {podsDeniedFlag ? (
          <KpiTile
            label="Pending pods"`,
    replace: `        {assigned ? null : podsDeniedFlag ? (
          <KpiTile
            label="Pending pods"`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `      <PendingDemandChips
        summary={summary}
        podsDenied={podsDeniedFlag}
        podsObserved={coverageHasObservations(coverage.pods)}
        podsPartial={coverageIsLowerBound(coverage.pods)}
      />`,
    replace: `      {!assigned && (
        <PendingDemandChips
          summary={summary}
          podsDenied={podsDeniedFlag}
          podsObserved={coverageHasObservations(coverage.pods)}
          podsPartial={coverageIsLowerBound(coverage.pods)}
        />
      )}`,
  },
  {
    file: 'web/src/components/capacity/format.ts',
    find: `): boolean {
  return Boolean(
    coverageHasObservations(coverage) &&`,
    replace: `): boolean {
  if (coverage?.reasonCode === "assigned_nodes_only") return coverage.status === "partial";
  return Boolean(
    coverageHasObservations(coverage) &&`,
  },
  {
    file: 'web/src/components/capacity/shared.tsx',
    find: `  const pods = coverage[source];
  const scope = pods?.scope;`,
    replace: `  const pods = coverage[source];
  if (coverage.nodes?.reasonCode === "assigned_nodes_only") {
    return (
      <span className="flex items-center gap-2">
        <WithTooltip tip="Capacity and scheduled requests cover assigned nodes only; workload details still require separate access.">
          <Badge tone="structural" size="sm">Assigned nodes</Badge>
        </WithTooltip>
        {coverageIsLowerBound(pods) && (
          <Badge severity="warning" size="sm">≥ Scheduled requests are a lower bound</Badge>
        )}
      </span>
    );
  }
  const scope = pods?.scope;`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `  const schedulingScope = clusterScheduling ? "cluster" : "karpenter";`,
    replace: `  const schedulingScope = assigned ? "assigned" : clusterScheduling ? "cluster" : "karpenter";`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `type SchedulingScope = "cluster" | "karpenter";`,
    replace: `type SchedulingScope = "cluster" | "karpenter" | "assigned";`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `  cluster: {
    title: "Cluster scheduling capacity",`,
    replace: `  assigned: {
    title: "Assigned node capacity",
    subtitle: "scheduled requests vs allocatable on assigned nodes · not usage",
    inFlightLegend: "in flight (Karpenter, beyond the edge)",
    empty: "No scheduling capacity observed on assigned nodes.",
  },
  cluster: {
    title: "Cluster scheduling capacity",`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `  pending: CapacityQuantityObservation | undefined,
): SchedulingBarRow[] {`,
    replace: `  pending: CapacityQuantityObservation | undefined,
  assigned = false,
): SchedulingBarRow[] {`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `    () => deriveSchedulingRows(scheduling, pending),
    [scheduling, pending],`,
    replace: `    () => deriveSchedulingRows(scheduling, pending, scope === "assigned"),
    [scheduling, pending, scope],`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `        observations.pending?.certainty ?? null,
        // Absent in-flight`,
    replace: `        ...(assigned ? [] : [observations.pending?.certainty ?? null]),
        // Absent in-flight`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `      requestedFraction:
        requestedNumber !== null &&`,
    replace: `      requestedFraction:
        (!assigned || (observations.requested?.certainty === "exact" && observations.allocatable?.certainty === "exact")) &&
        requestedNumber !== null &&`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `      {primaryRows.map((row) => (
        <SchedulingBarRowView key={row.resource} row={row} />`,
    replace: `      {primaryRows.map((row) => (
        <SchedulingBarRowView key={row.resource} row={row} assigned={scope === "assigned"} />`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `            {overflowRows.map((row) => (
              <SchedulingBarRowView key={row.resource} row={row} />`,
    replace: `            {overflowRows.map((row) => (
              <SchedulingBarRowView key={row.resource} row={row} assigned={scope === "assigned"} />`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `function SchedulingBarRowView({ row }: { row: SchedulingBarRow }) {`,
    replace: `function SchedulingBarRowView({ row, assigned }: { row: SchedulingBarRow; assigned: boolean }) {`,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `  const ariaLabel = [
    resourceLabel(row.resource),
    row.requested !== null
      ? \`\${formatQuantity(row.resource, row.requested)} requested\``,
    replace: `  const requestedLowerBound = assigned && row.components.some(
    ({ component, certainty }) => component === "requested" && certainty === "lower_bound",
  );
  const requestedText = row.requested === null ? null
    : (requestedLowerBound ? "≥" : "") + formatQuantity(row.resource, row.requested);
  const ariaLabel = [
    resourceLabel(row.resource),
    requestedText !== null
      ? \`\${requestedText} requested\``,
  },
  {
    file: 'web/src/components/capacity/ClusterSchedulingCard.tsx',
    find: `          value={
            row.requested !== null
              ? formatQuantity(row.resource, row.requested)
              : null
          }
          label="requested"`,
    replace: `          value={requestedText}
          label="requested"`,
  },

  // ── web/src/components/capacity/CapacityOverview.tsx：命名空间配额面板 ──
  // 网关限定：用户可见命名空间的 ResourceQuota 用量 + 扩容申请/超管审批。
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `import { ClusterSchedulingCard } from "./ClusterSchedulingCard";
`,
    replace: `import { ClusterSchedulingCard } from "./ClusterSchedulingCard";
import { GatewayCapacityGate, GatewayNamespaceQuotas } from "@gw/GatewayNamespaceQuotas";
`,
  },
  {
    // 命名空间级用户过不了服务端 list-nodes 门禁，overview 主体不渲染；
    // 早退块（loading/403）外套网关 wrapper，让配额面板对这类用户仍可见。
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `    if (blocked) return blocked;`,
    replace: `    if (blocked) return <GatewayCapacityGate>{blocked}</GatewayCapacityGate>;`,
  },
  {
    file: 'web/src/components/capacity/CapacityOverview.tsx',
    find: `      <NodeGroupsSection
        showScaleDown={showScaleDown}`,
    replace: `      {/* Gateway-only: the caller's namespaces, their ResourceQuota usage and
          the expansion ask/review workflow (standalone Radar renders nothing). */}
      <GatewayNamespaceQuotas />

      <NodeGroupsSection
        showScaleDown={showScaleDown}`,
  },

  // GPU 保留原生账本；明确区分节点整机请求、设备发布和遥测覆盖。
  {
    file: 'web/src/components/gpus/GPUOverview.tsx',
    find: `  const podsCoverageText = coverageLabel(data.coverage.pods)`,
    replace: `  const assigned = data.coverage.assignedNodes?.state === 'full'
  const requestsIncomplete = assigned ? data.coverage.wholeNodeRequests?.state !== 'full' : podsIncomplete
  const podsCoverageText = coverageLabel(assigned ? data.coverage.wholeNodeRequests : data.coverage.pods)`,
  },
  {
    file: 'web/src/components/gpus/GPUOverview.tsx',
    find: `{nodesIncomplete || podsIncomplete || slicesIncomplete || data.attentionLowerBound
                ? 'readable cluster scope'
                : 'whole cluster'}`,
    replace: `{assigned ? 'Assigned nodes' : nodesIncomplete || podsIncomplete || slicesIncomplete || data.attentionLowerBound
                ? 'readable cluster scope'
                : 'whole cluster'}`,
  },
  {
    file: 'web/src/components/gpus/GPUOverview.tsx',
    find: `      {!nodesDenied && podsIncomplete && (
        <Notice>
          Pod visibility is limited ({podsCoverageText}), so Requested counts are lower bounds or
          unavailable.
        </Notice>
      )}`,
    replace: `      {assigned && (
        <Notice>
          GPU capacity and scheduled requests cover assigned nodes only; workload details still require separate access.
          {(!advisory || advisory.coverage.judged === 0) && (
            <span className="block">Verified GPU utilization is unavailable for workloads in scope.</span>
          )}
        </Notice>
      )}

      {!nodesDenied && requestsIncomplete && (
        <Notice>
          {assigned ? 'Whole-node GPU requests are a lower bound or unavailable.' : (
            <>Pod visibility is limited ({podsCoverageText}), so Requested counts are lower bounds or unavailable.</>
          )}
        </Notice>
      )}`,
  },
  {
    file: 'web/src/components/gpus/GPUDevices.tsx',
    find: `            Cluster-wide node inventory grouped by accelerator class, {telemetrySort.applied ? 'sorted within each class' : 'ordered problems first'}.`,
    replace: `            {data?.coverage.assignedNodes?.state === 'full'
              ? 'Readable device inventory on assigned nodes. This is not live utilization.'
              : <>Cluster-wide node inventory grouped by accelerator class, {telemetrySort.applied ? 'sorted within each class' : 'ordered problems first'}.</>}`,
  },
  {
    file: 'web/src/components/gpus/GPUDevices.tsx',
    find: `  const inventoryIncomplete =
    nodesIncomplete || slicesIncomplete || (nodesDenied && podsIncomplete)`,
    replace: `  const assignedInventoryUnavailable = data?.coverage.deviceInventory?.state === 'uncached'
  const inventoryIncomplete =
    assignedInventoryUnavailable || nodesIncomplete || slicesIncomplete || (nodesDenied && podsIncomplete)`,
  },
  {
    file: 'web/src/components/gpus/GPUDevices.tsx',
    find: `      {slicesIncomplete && data && (`,
    replace: `      {assignedInventoryUnavailable && (
        <Notice>Scheduling capacity does not identify devices. See Overview for allocatable GPU resources and scheduled requests.</Notice>
      )}

      {slicesIncomplete && data && (`,
  },
  {
    file: 'web/src/components/gpus/GPUWorkloads.tsx',
    find: `            Non-terminal Pods requesting accelerators, grouped by highest readable controller root.`,
    replace: `            {data?.coverage.assignedNodes?.state === 'full'
              ? 'Readable accelerator workloads running on assigned nodes.'
              : 'Non-terminal Pods requesting accelerators, grouped by highest readable controller root.'}`,
  },
  {
    file: 'web/src/components/gpus/GPUNeedsAttentionCard.tsx',
    find: `{data.attentionLowerBound
                ? 'No active GPU Pod or Node issues observed in readable scope.'`,
    replace: `{data.coverage.attention?.state === 'uncached'
                ? 'GPU Pod and Node issues are unavailable in the assigned-node view.'
                : data.attentionLowerBound
                ? 'No active GPU Pod or Node issues observed in readable scope.'`,
  },

  // CronHPA 删除的后续清理失败不覆盖原删除结果，通过通知单独提示。
  {
    file: 'web/src/api/client.ts',
    find: 'interface DeleteResourceResult {',
    replace: 'interface DeleteResourceResult {\n  cleanupWarning?: string;',
  },
  {
    file: 'web/src/api/client.ts',
    find: '  if (result.deletionTimestamp) return { message: "Deleting…", type: "info" };\n  return { message: "Resource deleted", type: "success" };',
    replace: '  if (result.deletionTimestamp) return { message: "Deleting…", type: "info", detail: result.cleanupWarning };\n  if (typeof result.cleanupWarning === "string") return { message: "Deletion accepted; replica cleanup not confirmed", type: "info", detail: result.cleanupWarning };\n  return { message: "Resource deleted", type: "success" };',
  },
  {
    file: 'web/src/api/client.ts',
    find: 'type: "info", detail: result.observationError };\n  }\n  if (result.pendingFinalizers?.length)',
    replace: 'type: "info", detail: result.cleanupWarning || result.observationError };\n  }\n  if (result.pendingFinalizers?.length)',
  },
  {
    file: 'web/src/api/client.ts',
    find: 'result.pendingFinalizers.join(", ")}`, type: "info" };',
    replace: 'result.pendingFinalizers.join(", ")}`, type: "info", detail: result.cleanupWarning };',
  },
  // 已分配节点使用原生列表与详情；可见范围与原生 Node RBAC 无关。
  // 批量 UI 原本展开成独立写请求。按钮对所有人常显（含双人审批集群），
  // 只给批量调用打标，由网关在 apply 时用实时策略拦截（400 bulk_write_unsupported）。
  {
    file: 'web/src/api/client.ts',
    find: `return { kind, namespace, name, result: await readDeleteResult(apiFetch(url.toString(), { method: "DELETE" })) };`,
    replace: `return { kind, namespace, name, result: await readDeleteResult(apiFetch(url.toString(), { method: "DELETE", headers: { "X-Radar-Bulk-Write": "true" } })) };`,
  },
  {
    file: 'web/src/api/client.ts',
    find: `\`\${getApiBase()}/workloads/\${kind}/\${namespace}/\${name}/restart\`,
            {
              method: "POST",`,
    replace: `\`\${getApiBase()}/workloads/\${kind}/\${namespace}/\${name}/restart\`,
            {
              method: "POST",
              headers: { "X-Radar-Bulk-Write": "true" },`,
  },
  {
    file: 'web/src/api/client.ts',
    find: `\`\${getApiBase()}/workloads/\${kind}/\${namespace}/\${name}/scale\`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },`,
    replace: `\`\${getApiBase()}/workloads/\${kind}/\${namespace}/\${name}/scale\`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Radar-Bulk-Write": "true" },`,
  },

  // ── 项目节点操作复用原生动作栏和 mutation，单独传入网关能力和目标 UID ──
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `  const canNodeWrite = useCanNodeWrite()
  const cordonMutation = useCordonNode()
  const uncordonMutation = useUncordonNode()
  const drainMutation = useDrainNode(nodeUID)
  const { activity: drainActivity } = useNodeDrainActivity(name, nodeUID)
  const drainPlanMutation = useDrainPlan()
`,
    replace: `  const canNodeWrite = useCanNodeWrite()
  const gatewayNode = useGatewayProjectNodeActions(isCoreNodeTarget(kind, group) ? name : '', nodeUID)
  const projectUID = gatewayNode.projectRestricted ? nodeUID : ''
  const cordonMutation = useCordonNode(projectUID)
  const uncordonMutation = useUncordonNode(projectUID)
  const drainMutation = useDrainNode(nodeUID, projectUID)
  const { activity: drainActivity } = useNodeDrainActivity(name, nodeUID)
  const drainPlanMutation = useDrainPlan(projectUID)
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `    canOpenNodeTerminal: nodeDebug,`,
    replace: `    canOpenNodeTerminal: !gatewayNode.projectRestricted && nodeDebug,`,
  },

  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `    canNodeWrite,
    onCordonNode:`,
    replace: `    canNodeWrite: canNodeWrite && !gatewayNode.projectRestricted,
    projectNodeActions: gatewayNode.actions ?? undefined,
    projectNodeScope: gatewayNode.projectRestricted ? JSON.stringify([gatewayNode.connection, name, nodeUID]) : undefined,
    onCordonNode:`,
  },
  {
    file: 'web/src/api/client.ts',
    find: 'export function useCordonNode() {',
    replace: 'export function useCordonNode(projectUID = "") {',
  },
  {
    file: 'web/src/api/client.ts',
    find: `const response = await apiFetch(\`\${getApiBase()}/nodes/\${name}/cordon\`, {
        method: "POST",
`,
    replace: `const response = await apiFetch(\`\${getApiBase()}/nodes/\${name}/cordon\`, {
        method: "POST",
        headers: projectUID ? { "X-Radar-Node-UID": projectUID } : undefined,
`,
  },
  {
    file: 'web/src/api/client.ts',
    find: 'export function useUncordonNode() {',
    replace: 'export function useUncordonNode(projectUID = "") {',
  },
  {
    file: 'web/src/api/client.ts',
    find: `\`\${getApiBase()}/nodes/\${name}/uncordon\`,
        {
          method: "POST",
`,
    replace: `\`\${getApiBase()}/nodes/\${name}/uncordon\`,
        {
          method: "POST",
          headers: projectUID ? { "X-Radar-Node-UID": projectUID } : undefined,
`,
  },
  {
    file: 'web/src/api/client.ts',
    find: 'export function useDrainPlan() {',
    replace: 'export function useDrainPlan(projectUID = "") {',
  },
  {
    file: 'web/src/api/client.ts',
    find: `        fetchJSON<DrainPlan>(drainPlanPath(name), {
          method: "POST",
          headers: { "Content-Type": "application/json" },`,
    replace: `        fetchJSON<DrainPlan>(drainPlanPath(name), {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(projectUID ? { "X-Radar-Node-UID": projectUID } : {}) },`,
  },
  {
    file: 'web/src/api/client.ts',
    find: 'export function useDrainNode(nodeUID = "") {',
    replace: 'export function useDrainNode(nodeUID = "", projectUID = "") {',
  },
  {
    file: 'web/src/api/client.ts',
    find: `        headers: options ? { "Content-Type": "application/json" } : {},
        body: options ? JSON.stringify(options) : undefined,`,
    replace: `        headers: { ...(options ? { "Content-Type": "application/json" } : {}), ...(projectUID ? { "X-Radar-Node-UID": projectUID } : {}) },
        body: options ? JSON.stringify(options) : undefined,`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `          {canNodeWrite && (!nodeLifecycle?.removing || nodeLifecycle.pending) && (`,
    replace: `          {!nodeLifecycle?.removing && (`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `                onUncordonNode && (`,
    replace: `                (canNodeWrite || projectNodeActions?.uncordon) && onUncordonNode && (`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `                onCordonNode && (`,
    replace: `                (canNodeWrite || projectNodeActions?.cordon) && onCordonNode && (`,
  },
  // ── packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx：──
  // ── Node 动作条 Cordon 旁的标签管理插槽 ──
  // nodeLabelsAction 由 WorkloadView 传入（GatewayNodeLabelsAction，组件自带
  // 网关+超管门控），仅在核心 Node 的动作区、Cordon/Drain 之间渲染；
  // 独立 Radar 不传该插槽，零变化。
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  // Node operations (cordon/uncordon/drain)
  canNodeWrite?: boolean
`,
    replace: `  // Node operations (cordon/uncordon/drain)
  canNodeWrite?: boolean
  projectNodeActions?: { cordon?: boolean; uncordon?: boolean; drain?: boolean }
  projectNodeScope?: string
  /** 网关编辑按钮，显示在 Cordon 旁。 */
  nodeLabelsAction?: React.ReactNode
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  onCordonNode, isCordoningNode,
  onUncordonNode, isUncordoningNode,
`,
    replace: `  onCordonNode, isCordoningNode,
  onUncordonNode, isUncordoningNode,
  projectNodeActions, projectNodeScope, nodeLabelsAction,
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `              {onDrainNode && (
`,
    replace: `              {nodeLabelsAction}

              {(canNodeWrite || projectNodeActions?.drain) && onDrainNode && (
`,
  },

  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  const [showCordonConfirm, setShowCordonConfirm] = useState(false)
  const [showDrainConfirm, setShowDrainConfirm] = useState(false)
  const [drainOptions, setDrainOptions] = useState<DrainDialogOptions>(DEFAULT_DRAIN_DIALOG_OPTIONS)`,
    replace: `  const [cordonConfirm, setCordonConfirm] = useState<{ scope?: string } | null>(null)
  const [drainConfirm, setDrainConfirm] = useState<{ scope?: string } | null>(null)
  const [drainOptions, setDrainOptions] = useState<DrainDialogOptions>(DEFAULT_DRAIN_DIALOG_OPTIONS)
  const showCordonConfirm = Boolean(cordonConfirm && cordonConfirm.scope === projectNodeScope &&
    (!projectNodeScope || projectNodeActions?.cordon))
  const showDrainConfirm = Boolean(drainConfirm && drainConfirm.scope === projectNodeScope &&
    (!projectNodeScope || projectNodeActions?.drain))
  if (cordonConfirm && !showCordonConfirm) setCordonConfirm(null)
  if (drainConfirm && !showDrainConfirm) {
    setDrainConfirm(null)
    setDrainOptions(DEFAULT_DRAIN_DIALOG_OPTIONS)
  }
  const setShowCordonConfirm = (open: boolean) => setCordonConfirm(open ? { scope: projectNodeScope } : null)
  const setShowDrainConfirm = (open: boolean) => {
    if (open && projectNodeScope) onPlanDrainReset?.()
    setDrainConfirm(open ? { scope: projectNodeScope } : null)
  }`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: '  const planSupported = Boolean(onPlanDrain) && !planUnsupported',
    replace: '  const planSupported = Boolean(projectNodeScope || (onPlanDrain && !planUnsupported))',
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `        onConfirm={() => {
          onCordonNode?.({ name: resource.name })`,
    replace: `        onConfirm={() => {
          if (!showCordonConfirm) return
          onCordonNode?.({ name: resource.name })`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `        onConfirm={(opts) => {
          onDrainNode?.({`,
    replace: `        onConfirm={(opts) => {
          if (!showDrainConfirm) return
          onDrainNode?.({`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/DrainPlanDialog.tsx',
    find: '      message={planSupported\n        ?',
    replace: `      message={plan?.hiddenPods !== undefined
        ? \`Cordon "\${nodeName}" and evict eligible pods on the node. The drain re-lists live state when it runs.\`
        : planSupported
        ?`,
  },

  // ── Drain 的匿名整机汇总不依赖可见 Pod 行数 ──
  {
    file: 'packages/k8s-ui/src/components/shared/DrainPlanDialog.tsx',
    find: `  summary: { evict: number; skip: number; mayBlock: number }
  pods: DrainPlanPod[]`,
    replace: `  summary: { evict: number; skip: number; mayBlock: number }
  hiddenPods?: number
  emptyDirAtRiskCount?: number
  pods: DrainPlanPod[]`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/DrainPlanDialog.tsx',
    find: `  const atRisk = current ? emptyDirPodsAtRisk(current) : []`,
    replace: `  const atRisk = current ? emptyDirPodsAtRisk(current) : []
  const hiddenPods = current?.hiddenPods ?? 0
  const atRiskCount = current?.emptyDirAtRiskCount ?? atRisk.length`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/DrainPlanDialog.tsx',
    find: `      {planSupported && !loading && !error && current && (
        <>
          <div`,
    replace: `      {planSupported && !loading && !error && current && (
        <>
          {current.hiddenPods !== undefined && (
            <AlertBanner variant="warning" title="Drain may evict pods in other namespaces" />
          )}
          <div`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/DrainPlanDialog.tsx',
    find: `                {current.pods.length === 0 && (`,
    replace: `                {hiddenPods > 0 && (
                  <tr>
                    <td className="px-2 py-3 text-theme-text-secondary" colSpan={3}>Some or all pod details are hidden.</td>
                  </tr>
                )}
                {current.pods.length === 0 && hiddenPods === 0 && (`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/DrainPlanDialog.tsx',
    find: '            current && atRisk.length > 0',
    replace: `            current?.emptyDirAtRiskCount !== undefined && atRiskCount > 0
              ? \`Pods at risk of losing emptyDir data: \${atRiskCount}. That data cannot be recovered.\`
              : current && atRisk.length > 0`,
  },
  {
    file: 'web/src/api/client.ts',
    find: `    onSuccess: (
      data: {
        evictedPods?: string[];
        skippedPods?: DrainPlanPod[];
        errors?: string[];
        pendingPods?: string[];
        waitedForDeletion?: boolean;
        outcome?: DrainCompletionOutcome;
        unconfirmedPods?: string[];
        verificationError?: string;
      },`,
    replace: `    onSuccess: (
      data: DrainResultData,`,
  },
  {
    file: 'web/src/api/client.ts',
    find: `interface DrainResultData {
  evictedPods?: string[];`,
    replace: `interface DrainResultData {
  counts?: { accepted: number; skipped: number; failed: number; pending: number; unconfirmed: number };
  evictedPods?: string[];`,
  },
  {
    file: 'web/src/api/client.ts',
    find: '  const evicted = data.evictedPods?.length ?? 0;',
    replace: `  if (data.counts) {
    const { accepted, skipped, failed, pending, unconfirmed } = data.counts;
    const outcome = data.outcome ?? "unconfirmed";
    const parts = [
      \`Accepted evictions: \${accepted}\`,
      \`Skipped pods: \${skipped}\`,
      \`Failed evictions: \${failed}\`,
      \`Pods still on the node: \${pending}\`,
      \`Unconfirmed pod departures: \${unconfirmed}\`,
    ];
    if (data.pendingPods?.length) parts.push(listWithOverflow(data.pendingPods));
    if (data.unconfirmedPods?.length) parts.push(listWithOverflow(data.unconfirmedPods));
    if (outcome === "started" || (accepted > 0 && !data.waitedForDeletion)) {
      parts.push("Eviction requests were accepted; pod deletion has not been confirmed.");
    } else if (data.waitedForDeletion && accepted > 0 && !pending && !unconfirmed && !data.verificationError) {
      parts.push("All evicted pods have left the node.");
    }
    parts.push(recorded ? "The node was left cordoned." : "The node remains cordoned.");
    if (outcome === "incomplete" || outcome === "unconfirmed") {
      parts.push("Do not take the node down until required workloads are removed.");
    }
    const titles: Record<DrainCompletionOutcome, string> = {
      complete: "Drain complete",
      incomplete: "Drain incomplete",
      unconfirmed: "Could not confirm drain completion",
      started: "Evictions started",
    };
    const type = outcome === "complete" ? "success" : outcome === "started" ? "info" : failed > 0 ? "error" : "warning";
    return { title: titles[outcome], detail: parts.join("\\n"), failed: outcome === "incomplete" || outcome === "unconfirmed", type, outcome };
  }
  const evicted = data.evictedPods?.length ?? 0;`,
  },

  // 网关仅给超管保留核心 Node 的通用创建和删除，项目元数据动作仍可使用表格选择。
  {
    file: 'web/src/components/resources/ResourcesView.tsx',
    find: `import { starterFor } from '../../utils/skeleton-yaml'`,
    replace: `import { starterFor } from '../../utils/skeleton-yaml'
import { isCoreNode, useGatewayClusterNodeWritesRestricted } from '@gw/useNodeLabelAdmin'`,
  },
  {
    file: 'web/src/components/resources/ResourcesView.tsx',
    find: `  const [selectedKind, setSelectedKind] = useState<SelectedKindInfo>(null)`,
    replace: `  const [selectedKind, setSelectedKind] = useState<SelectedKindInfo>(null)
  const nodeWritesRestricted = useGatewayClusterNodeWritesRestricted()
  const restrictedNodeKind = nodeWritesRestricted && isCoreNode(selectedKind?.name, selectedKind?.group)`,
  },
  {
    file: 'web/src/components/resources/ResourcesView.tsx',
    find: `      onCreateResource={handleCreateResource}`,
    replace: `      onCreateResource={restrictedNodeKind ? undefined : handleCreateResource}
      enableBulkNodeMetadata={nodeWritesRestricted}`,
  },
  {
    file: 'web/src/components/resources/ResourcesView.tsx',
    find: `onBulkDelete={isVeleroBackupKind(selectedKind?.name, selectedKind?.group) ?`,
    replace: `onBulkDelete={restrictedNodeKind || isVeleroBackupKind(selectedKind?.name, selectedKind?.group) ?`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `  const { data: deleteAccess } = useDeleteAccess(kind, namespace, name, group, !isVeleroBackupKind(kind, group))\n\n`,
    replace: '',
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `  const projectUID = gatewayNode.projectRestricted ? nodeUID : ''`,
    replace: `  const projectUID = gatewayNode.projectRestricted ? nodeUID : ''
  const genericDeleteAllowed = !isVeleroBackupKind(kind, group) && !(isCoreNodeTarget(kind, group) && gatewayNode.projectRestricted)
  const { data: deleteAccess } = useDeleteAccess(kind, namespace, name, group, genericDeleteAllowed)`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `    onDelete: isVeleroBackupKind(kind, group)
      ? undefined`,
    replace: `    onDelete: !genericDeleteAllowed
      ? undefined`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `  onBulkDelete?: (items: BulkResourceItem[]`,
    replace: `  enableBulkNodeMetadata?: boolean
  onBulkDelete?: (items: BulkResourceItem[]`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `  onBulkDelete,
  isBulkDeleting = false,`,
    replace: `  onBulkDelete,
  enableBulkNodeMetadata = false,
  isBulkDeleting = false,`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `  const canBulkSelect = !isPhone && (onBulkDelete != null || canBulkRestartSelectedKind || canBulkScaleSelectedKind)`,
    replace: `  const canBulkSelect = !isPhone && (onBulkDelete != null || canBulkRestartSelectedKind || canBulkScaleSelectedKind ||
    (enableBulkNodeMetadata && selectedKindName === 'nodes' && !selectedKind.group))`,
  },
  // 租户节点整机汇总不附逐资源 Pod 数；部分采集不得作为整机占比或余量。
  {
    file: 'packages/k8s-ui/src/types/core.ts',
    find: `interface NodeAllocatedResourcesBase {
  node: string`,
    replace: `interface NodeAllocatedResourcesBase {
  assignedNode?: boolean
  node: string`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/renderers/NodeRenderer.tsx',
    find: `  const remaining = exactIntMath ? allocNum - reqNum : undefined

  const podCount = allocated?.requestingPods?.[row.key] ?? 0
  const coverageDetail = allocated && allocated.certainty !== 'exact'
    ? describeNodePodCoverage(allocated.certainty, allocated.podCoverage, allocated.certainty === 'lower_bound' ? remaining : undefined)
    : undefined`,
    replace: `  const assignedLowerBound = allocated?.assignedNode === true && allocated.certainty === 'lower_bound'
  const remaining = exactIntMath && !assignedLowerBound ? allocNum - reqNum : undefined

  const podCount = allocated?.requestingPods?.[row.key] ?? 0
  const coverageDetail = assignedLowerBound
    ? 'Scheduled requests are a lower bound, not a whole-node total.'
    : allocated && allocated.certainty !== 'exact'
      ? describeNodePodCoverage(allocated.certainty, allocated.podCoverage, allocated.certainty === 'lower_bound' ? remaining : undefined)
      : undefined`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/renderers/NodeRenderer.tsx',
    find: `  } else if (allocated?.certainty === 'exact') {
    sourceCaption =`,
    replace: `  } else if (allocated?.assignedNode && allocated.certainty !== 'unknown') {
    sourceCaption = 'from scheduled Pod requests'
  } else if (allocated?.certainty === 'exact') {
    sourceCaption =`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/renderers/NodeRenderer.tsx',
    find: `            <CertaintyGlyph certainty="unknown" title={coverageDetail} />
            <span>{allocStr ? \`of \${allocStr}\` : '–'}</span>`,
    replace: `            <CertaintyGlyph certainty="unknown" title={coverageDetail} />
            <span>{allocated.assignedNode ? 'Unavailable' : allocStr ? \`of \${allocStr}\` : '–'}</span>`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/renderers/NodeRenderer.tsx',
    find: `            <CertaintyGlyph certainty="lower_bound" title={coverageDetail} />
            <span>{allocStr ? \`\${rawRequested} of \${allocStr}\` : rawRequested}</span>`,
    replace: `            <CertaintyGlyph certainty="lower_bound" title={coverageDetail} />
            <span>{!assignedLowerBound && allocStr ? \`\${rawRequested} of \${allocStr}\` : rawRequested}</span>`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/renderers/NodeRenderer.tsx',
    find: `      <DeviceMeter
        label={row.key}
        allocatable={allocNum}
        requested={reqNum}
        certainty={allocated?.certainty}
        isShared={Boolean(sharingLabel)}
        unsupported={Boolean(allocatedUnsupported)}
        unavailable={Boolean(allocatedUnavailable)}
      />`,
    replace: `      {!assignedLowerBound && (
        <DeviceMeter
          label={row.key}
          allocatable={allocNum}
          requested={reqNum}
          certainty={allocated?.certainty}
          isShared={Boolean(sharingLabel)}
          unsupported={Boolean(allocatedUnsupported)}
          unavailable={Boolean(allocatedUnavailable)}
        />
      )}`,
  },

  // ── packages/k8s-ui/src/components/resources/ResourcesView.tsx：──
  // ── Nodes 页批量打标 + 默认 namespace 归属列 ──
  // 超管在批量操作条 Delete 旁对选中节点批量设置/移除标签（组件自带
  // capability+超管门控，独立 Radar 渲染为空）；单节点编辑在详情页动作条
  // Cordon 旁（ResourceActionsBar 插槽）。同时把 namespace 归属 label 的值
  // 种子为默认自定义列（列头 namespace 保留英文不译，可排序/筛选，
  // 用户移除后不再种子），复用上游自定义 label 列的渲染/排序/筛选轨道。
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `import { ColumnPickerList } from './ColumnPickerList'
`,
    replace: `import { ColumnPickerList } from './ColumnPickerList'
import { GatewayBulkNodeLabels } from '@gw/GatewayBulkNodeLabels'
import { seedNodeNamespaceColumn } from '@gw/nodeLabelColumn'
`,
  },
  {
    // 种子列的列头直接用键名 namespace（产品约定：此列不翻译）。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `    key: customColumnKey(d),
    label: d.path,
`,
    replace: `    key: customColumnKey(d),
    // Gateway: the seeded node namespace-ownership column reads as namespace.
    label: d.source === 'label' && d.path === 'namespace' ? 'namespace' : d.path,
`,
  },
  {
    // 列设置加载接缝：核心 Node 种子 namespace 归属列；saved.known 里
    // 出现过该 key 说明用户主动移除过，尊重其选择。isStaleDefaults 判定
    // 仍用原始 savedCustom，不受种子影响。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `    const savedCustom = sanitizeCustomColumnDefs(saved?.custom)
    setCustomColumns(savedCustom)
`,
    replace: `    const savedCustom = sanitizeCustomColumnDefs(saved?.custom)
    // Gateway: surface the node namespace-ownership label as a default column.
    const effectiveCustom = seedNodeNamespaceColumn(savedCustom, selectedKind.name, selectedKind.group, saved?.known)
    setCustomColumns(effectiveCustom)
`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `    const effective = [...extras, ...kindColumns, ...savedCustom.map(buildCustomColumn)]
`,
    replace: `    const effective = [...extras, ...kindColumns, ...effectiveCustom.map(buildCustomColumn)]
`,
  },
  {
    // 批量打标落点：批量操作条 Delete 之前，仅核心 Node 渲染；选中项取
    // checkedItems（勾选 ∩ 当前可见，与批量删除同一口径）。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `            {onBulkDelete && (
`,
    replace: `            {/* Gateway-only: bulk node labeling beside Delete (standalone Radar renders nothing). */}
            {selectedKind.name.toLowerCase() === 'nodes' && !selectedKind.group && (
              <GatewayBulkNodeLabels
                nodes={checkedItems.map(r => r.metadata?.name ?? '').filter(Boolean)}
                projectTargets={checkedItems.map(r => ({ name: r.metadata?.name ?? '', uid: r.metadata?.uid ?? '' }))}
              />
            )}
            {onBulkDelete && (
`,
  },
  // 归属列的 'namespace' 保留英文不译（仅此一列）：词典里
  // 'namespace'/'Namespace' 另有全局词条不能动，用 l10n 既有的
  // data-no-translate 跳过契约按列 key 定点包住（含 title 属性通道）。
  // 列头保护放在两个渲染分支（Tooltip/无 Tooltip）的共同祖先 div 上——
  // 自定义列恒带 tooltip，走的是点状下划线那条分支。
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `                        <div className="flex items-center gap-1 overflow-hidden">\n`,
    replace: `                        <div className="flex items-center gap-1 overflow-hidden" data-no-translate={col.key === 'label:namespace' || undefined}>\n`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `<span className="text-xs font-medium text-theme-text-secondary">{col.label}</span>`,
    replace: `<span className="text-xs font-medium text-theme-text-secondary">{col.key === 'label:namespace' ? <span data-no-translate>{col.label}</span> : col.label}</span>`,
  },
  {
    // 列筛选下拉里的候选值同样是标识符（仅归属列定点保护，
    // 其余列的 Running 等状态值仍需翻译）。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `                                      <span className="truncate" title={value}>{value}</span>
                                      <span className="text-theme-text-disabled shrink-0 ml-auto">({count})</span>
`,
    replace: `                                      <span className="truncate" title={value} data-no-translate={col.key === 'label:namespace' || undefined}>{value}</span>
                                      <span className="text-theme-text-disabled shrink-0 ml-auto">({count})</span>
`,
  },
  {
    // 自定义列（label/annotation）单元格值是机器标识符（如 namespace 归属值），
    // 不进翻译通道；contents wrapper 不改变上游截断布局。
    file: 'packages/k8s-ui/src/components/resources/ResourcesView.tsx',
    find: `      return <TruncatedText text={v} className="text-sm text-theme-text-secondary" />\n`,
    replace: `      return <span data-no-translate className="contents"><TruncatedText text={v} className="text-sm text-theme-text-secondary" /></span>\n`,
  },
  {
    // label/selector/tag 芯片的键值都是机器标识符：键名单独成文本节点，
    // 会被词典全局词条误译（'namespace' → '个命名空间'），整 chip 跳过。
    file: 'packages/k8s-ui/src/components/ui/drawer-components.tsx',
    find: `    <span className="badge bg-theme-elevated text-theme-text-secondary">
      {k}={v}
    </span>
`,
    replace: `    <span className="badge bg-theme-elevated text-theme-text-secondary" data-no-translate>
      {k}={v}
    </span>
`,
  },
  {
    file: 'packages/k8s-ui/src/components/resources/ColumnPickerList.tsx',
    find: `                <span className={clsx(
                  'text-sm truncate',
                  col.key === 'name' ? 'text-theme-text-tertiary' : 'text-theme-text-primary'
                )} title={col.tooltip || col.label}>
`,
    replace: `                <span className={clsx(
                  'text-sm truncate',
                  col.key === 'name' ? 'text-theme-text-tertiary' : 'text-theme-text-primary'
                )} title={col.tooltip || col.label} data-no-translate={col.key === 'label:namespace' || undefined}>
`,
  },

  // ── packages/k8s-ui/src/types/core.ts：capability 可选类型字段 ──
  {
    file: 'packages/k8s-ui/src/types/core.ts',
    find: `  configManagement?: 'local' | 'operator' | 'cloud'
`,
    replace: `  configManagement?: 'local' | 'operator' | 'cloud'
  /** Behind a multicluster gateway that owns login and cluster switching. Injected by the gateway proxy, absent from standalone Radar. */
  multiClusterGateway?: boolean
`,
  },

  // ── 拓扑图灰度标识：Ingress canary 注解 join 到节点与边 ──
  // 服务端拓扑节点 Data 不含 annotations，宿主侧在 topologyWithAudit 接缝
  // 读 Ingress 列表注入 canarySummary/canaryDetails 与 routes-to 边标签；
  // K8sResourceNode 渲染 Canary 徽标（悬浮明细）与字幕后缀（灰度方式）。
  // Resources / Network Flow 两种视图共用同一 builder 节点 id，均生效。
  {
    file: 'web/src/App.tsx',
    find: `import { buildAuditSeverityMap } from './utils/auditBadges'
`,
    replace: `import { buildAuditSeverityMap } from './utils/auditBadges'
import { useCanaryIngresses, withCanaryTopology } from '@gw/canaryTopology'
`,
  },
  {
    file: 'web/src/App.tsx',
    find: `  const topologyWithAudit = useMemo((): Topology | null => {
    if (!filteredTopology) return null
    if (auditSeverityMap.size === 0) return filteredTopology
    return {
      ...filteredTopology,
      nodes: filteredTopology.nodes.map(node => {
        const counts = auditSeverityMap.get(node.data.auditKey as string)
        if (!counts) return node
        return { ...node, data: { ...node.data, auditDanger: counts.danger, auditWarning: counts.warning, auditMessages: counts.messages } }
      }),
    }
  }, [filteredTopology, auditSeverityMap])`,
    replace: `  // Ingress canary annotations (ALB / nginx) don't ride the topology payload,
  // so join them client-side from the Ingress list while the Topology screen
  // is open: badge + subtitle on the canary Ingress, policy label on its
  // outgoing routes-to edges (both Resources and Network Flow views).
  const canaryIngresses = useCanaryIngresses(namespaces, mainView === 'topology')
  const topologyWithAudit = useMemo((): Topology | null => {
    if (!filteredTopology) return null
    const withAudit = auditSeverityMap.size === 0 ? filteredTopology : {
      ...filteredTopology,
      nodes: filteredTopology.nodes.map(node => {
        const counts = auditSeverityMap.get(node.data.auditKey as string)
        if (!counts) return node
        return { ...node, data: { ...node.data, auditDanger: counts.danger, auditWarning: counts.warning, auditMessages: counts.messages } }
      }),
    }
    return withCanaryTopology(withAudit, canaryIngresses.data)
  }, [filteredTopology, auditSeverityMap, canaryIngresses.data])`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/K8sResourceNode.tsx',
    find: `  const trafficRole = nodeData.trafficRole as 'canary' | 'stable' | 'active' | 'preview' | undefined
`,
    replace: `  const trafficRole = nodeData.trafficRole as 'canary' | 'stable' | 'active' | 'preview' | undefined
  // Ingress canary release (ALB / nginx canary annotations), joined onto the
  // node client-side by the gateway host: the summary rides the subtitle, the
  // policy details the badge hover.
  const canarySummary = kind === 'Ingress' ? (nodeData.canarySummary as string | undefined) : undefined
  const canaryDetails = Array.isArray(nodeData.canaryDetails) ? (nodeData.canaryDetails as string[]) : []
`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/K8sResourceNode.tsx',
    find: `              {trafficRole && (
`,
    replace: `              {canarySummary && (
                <Tooltip
                  content={
                    canaryDetails.length > 0 ? (
                      <div className="space-y-0.5">
                        {canaryDetails.map((line) => <div key={line}>{line}</div>)}
                      </div>
                    ) : 'Canary release'
                  }
                  position="right"
                >
                  <Badge tone="accent1" size="sm" className="!text-[9px] !px-1 !py-0.5 normal-case tracking-normal cursor-help">
                    Canary
                  </Badge>
                </Tooltip>
              )}
              {trafficRole && (
`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/K8sResourceNode.tsx',
    find: `    case "Ingress":
      return (nodeData.hostname as string) || "No host";`,
    replace: `    case "Ingress": {
      const host = (nodeData.hostname as string) || "No host";
      const canary = nodeData.canarySummary as string | undefined;
      return canary ? \`\${host} • \${canary}\` : host;
    }`,
  },
  {
    // 拓扑边标签去白底的作用域类名：qadar-theme.css 据此隐藏 React Flow
    // 默认白色标签底矩形（--xy-edge-label-background-color-default: #ffffff），
    // 改主题文字色 + 页底光晕。Live Traffic 图自带 inline 深色标签不受影响。
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `      <ReactFlow
        nodes={nodes}
        edges={edges}`,
    replace: `      <ReactFlow
        className="topology-react-flow"
        nodes={nodes}
        edges={edges}`,
  },

  // ── 拓扑「按域名」分组：同域名 Ingress 组合显示 ──
  // 固定形态：紧凑竖排的真实节点卡片（逐卡独立点击），不可折叠/切换级别
  // （组头三按钮与左下角全局级别按钮在 host 模式隐藏，布局谓词豁免 host）。
  // 纯函数在 ui/hostGrouping.ts；仅 Ingress 参与分组。
  {
    file: 'packages/k8s-ui/src/types/core.ts',
    find: `export type GroupingMode = 'none' | 'namespace' | 'app' | 'label'`,
    replace: `export type GroupingMode = 'none' | 'namespace' | 'app' | 'label' | 'host'`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `import { nodeActivity, nodeChanging } from '../../utils/node-activity'
`,
    replace: `import { nodeActivity, nodeChanging } from '../../utils/node-activity'
import { hostGroupKey } from '@gw/hostGrouping'
`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `  if (groupingMode === 'app') {
    return getAppLabel(node)
  }

  return null
}`,
    replace: `  if (groupingMode === 'app') {
    return getAppLabel(node)
  }

  // By Domain: only Ingress groups by its first rule host; other kinds stay loose.
  if (groupingMode === 'host') {
    return hostGroupKey(node)
  }

  return null
}`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `    } else if (groupingMode === 'app') {
      // Use propagated label if available, otherwise direct label
      groupKey = propagatedAppLabels?.get(node.id) || getAppLabel(node)
    }`,
    replace: `    } else if (groupingMode === 'app') {
      // Use propagated label if available, otherwise direct label
      groupKey = propagatedAppLabels?.get(node.id) || getAppLabel(node)
    } else if (groupingMode === 'host') {
      groupKey = hostGroupKey(node)
    }`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `    } else if (primary.kind === 'KnativeService') {
      subtitle = d.ready ? 'Ready' : 'Not Ready'
    }`,
    replace: `    } else if (primary.kind === 'KnativeService') {
      subtitle = d.ready ? 'Ready' : 'Not Ready'
    } else if (primary.kind === 'Ingress') {
      // By Domain card grid: the canary policy (host-joined) reads better than
      // repeating the domain, which is already the group's title.
      subtitle = (d.canarySummary as string) || (d.hostname as string) || ''
    }`,
  },
  {
    // host 组紧凑容器内边距：头部预留 78 = 头部世界高 70（70*scale 与子节点
    // -70*(1-scale) 偏移之和恒为 70，见 TopologyGraph updateZoomOffset）+ 8 缝隙；
    // 左右/底部贴边包裹 300px 宽的 Ingress 卡片。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `// Reduced padding when header is hidden (single namespace view)
const GROUP_PADDING_NO_HEADER = {
  top: 30,
  left: 30,
  bottom: 30,
  right: 30,
}`,
    replace: `// Reduced padding when header is hidden (single namespace view)
const GROUP_PADDING_NO_HEADER = {
  top: 30,
  left: 30,
  bottom: 30,
  right: 30,
}

// By Domain compact container: cards hug the sides and stack tightly; the top
// reservation keeps the counter-scaled header clear of the first card.
const HOST_GROUP_PADDING = {
  top: 78,
  left: 12,
  bottom: 12,
  right: 12,
}`,
  },
  {
    // host 组宽度贴卡片（300 + 左右 12），不再撑到 500 留大片右侧空白。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `        const minWidth = Math.max(500, groupKey.length * 16 + 200)`,
    replace: `        const minWidth = groupingMode === 'host'
          ? Math.max(240, ...groupChildren.map(c => c.width ?? 0)) + HOST_GROUP_PADDING.left + HOST_GROUP_PADDING.right
          : Math.max(500, groupKey.length * 16 + 200)`,
  },
  {
    // host 组内竖排间距 10（上游 40）：同层 Ingress 卡片紧凑堆叠。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `          layoutOptions: {
            'elk.padding': \`[left=\${GROUP_PADDING.left}, top=\${GROUP_PADDING.top}, right=\${GROUP_PADDING.right}, bottom=\${GROUP_PADDING.bottom}]\`,
            'elk.algorithm': 'layered',
            'elk.direction': 'RIGHT',
            'elk.spacing.nodeNode': '40',
            'elk.layered.spacing.nodeNodeBetweenLayers': '85',
            'elk.layered.spacing.edgeNodeBetweenLayers': '25',
            'elk.nodeSize.minimum': \`(\${minWidth}, 100)\`,
          },`,
    replace: `          layoutOptions: {
            'elk.padding': groupingMode === 'host'
              ? \`[left=\${HOST_GROUP_PADDING.left}, top=\${HOST_GROUP_PADDING.top}, right=\${HOST_GROUP_PADDING.right}, bottom=\${HOST_GROUP_PADDING.bottom}]\`
              : \`[left=\${GROUP_PADDING.left}, top=\${GROUP_PADDING.top}, right=\${GROUP_PADDING.right}, bottom=\${GROUP_PADDING.bottom}]\`,
            'elk.algorithm': 'layered',
            'elk.direction': 'RIGHT',
            'elk.spacing.nodeNode': groupingMode === 'host' ? '10' : '40',
            'elk.layered.spacing.nodeNodeBetweenLayers': '85',
            'elk.layered.spacing.edgeNodeBetweenLayers': '25',
            'elk.nodeSize.minimum': \`(\${minWidth}, 100)\`,
          },`,
  },
  {
    // host 组永不折叠：ELK 节点放置与 buildEdges 边重定向共用此谓词，
    // 豁免后无论 level state / smart-default 怎么说都保持展开竖排。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `): boolean {
  if (collapsedGroups.has(groupId)) return true`,
    replace: `): boolean {
  // By Domain groups are a fixed compact card stack — never collapse.
  if (groupId.startsWith('group-host-')) return false
  if (collapsedGroups.has(groupId)) return true`,
  },
  {
    // GroupNode 拿到的 displayLevel 也恒为 topology（state 里即使被写入
    // chip/cardGrid 也不生效），保证渲染分支与放置谓词一致。
    file: 'packages/k8s-ui/src/components/topology/layout.ts',
    find: `      const displayLevel: GroupDisplayLevel = groupLevels?.get(group.groupId) || (group.isCollapsed ? 'chip' : 'topology')`,
    replace: `      const displayLevel: GroupDisplayLevel = group.groupId.startsWith('group-host-')
        ? 'topology'
        : groupLevels?.get(group.groupId) || (group.isCollapsed ? 'chip' : 'topology')`,
  },
  {
    // host 组头不渲染 Collapse / Workload cards / Full topology 三按钮。
    file: 'packages/k8s-ui/src/components/topology/GroupNode.tsx',
    find: `            <div className="shrink-0 ml-2">{levelControls}</div>
          </div>
        )}
      </div>
    </>
  )
})`,
    replace: `            {type !== 'host' && <div className="shrink-0 ml-2">{levelControls}</div>}
          </div>
        )}
      </div>
    </>
  )
})`,
  },
  {
    // host 模式左下角全局级别按钮组（Collapse all / All cards / Expand all）
    // 整体隐藏：域名组固定形态，无可切换对象。
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `          {groupingMode !== 'none' && (`,
    replace: `          {groupingMode !== 'none' && groupingMode !== 'host' && (`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `import { GroupNode } from './GroupNode'
`,
    replace: `import { GroupNode } from './GroupNode'
import { hostDefaultLevels } from '@gw/hostGrouping'
`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `  const hasAppliedSmartDefaultRef = useRef(false)`,
    replace: `  const hasAppliedSmartDefaultRef = useRef(false)
  // By Domain: whether the combined-card default levels were seeded this host-mode session
  const hasAppliedHostDefaultRef = useRef(false)`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `      savedPositionsRef.current.clear() // Clear on context switch / topology reset
      hasAppliedSmartDefaultRef.current = false
      return`,
    replace: `      savedPositionsRef.current.clear() // Clear on context switch / topology reset
      hasAppliedSmartDefaultRef.current = false
      hasAppliedHostDefaultRef.current = false
      return`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `      setGroupLevels(new Map())
      hasAppliedSmartDefaultRef.current = false`,
    replace: `      setGroupLevels(new Map())
      hasAppliedSmartDefaultRef.current = false
      hasAppliedHostDefaultRef.current = false`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `    prevStructureRef.current = structureKey

    // Smart default: start all namespace groups as chips for large clusters.`,
    replace: `    prevStructureRef.current = structureKey

    // By Domain: same-host Ingresses open as one compact vertical card stack
    // per domain (expanded topology level — each card keeps its own click).
    // Seeds once per host-mode session; the layout predicate additionally
    // exempts host groups so no path can collapse them.
    // Leaving the mode re-arms so re-entering starts combined again.
    if (groupingMode !== 'host') {
      hasAppliedHostDefaultRef.current = false
    } else if (!hasAppliedHostDefaultRef.current) {
      const levels = hostDefaultLevels(workingNodes)
      if (levels.size > 0) {
        hasAppliedHostDefaultRef.current = true
        savedPositionsRef.current.clear()
        setGroupLevels(levels)
        return
      }
    }

    // Smart default: start all namespace groups as chips for large clusters.`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyGraph.tsx',
    find: `      if (!hasAnyExpandedGroup && groupingMode !== 'none') {`,
    replace: `      // By Domain only collapses the Ingress groups; the rest of the graph is
      // ungrouped and live, so its edges (incl. the single Internet arrow) stay.
      if (!hasAnyExpandedGroup && groupingMode !== 'none' && groupingMode !== 'host') {`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/TopologyControls.tsx',
    find: `    { value: 'app', label: 'By App Label' },
  ]`,
    replace: `    { value: 'app', label: 'By App Label' },
    { value: 'host', label: 'By Domain' },
  ]`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/GroupNode.tsx',
    find: `  type: 'namespace' | 'app' | 'label'`,
    replace: `  type: 'namespace' | 'app' | 'label' | 'host'`,
  },
  {
    file: 'packages/k8s-ui/src/components/topology/GroupNode.tsx',
    find: `import { Box, Hand, LayoutGrid, Loader2, Maximize2, Minus, Tag, Workflow, XCircle } from 'lucide-react'`,
    replace: `import { Box, Globe, Hand, LayoutGrid, Loader2, Maximize2, Minus, Tag, Workflow, XCircle } from 'lucide-react'`,
  },
  {
    // host 组外观：Globe 图标 + 复用 app 组配色（域名分组与按应用同属逻辑聚合）。
    file: 'packages/k8s-ui/src/components/topology/GroupNode.tsx',
    find: `  const getIcon = () => {
    switch (type) {
      case 'namespace':
        return Box
      case 'app':
      case 'label':
        return Tag
      default:
        return Box
    }
  }

  const getBorderStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { border: '2px solid var(--group-border-namespace)' }
      case 'app':
        return { border: '2px solid var(--group-border-app)' }
      case 'label':
        return { border: '2px solid var(--group-border-label)' }
      default:
        return { border: '2px solid var(--border-default)' }
    }
  }

  const getHeaderBgStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { backgroundColor: 'var(--group-header-namespace)' }
      case 'app':
        return { backgroundColor: 'var(--group-header-app)' }
      case 'label':
        return { backgroundColor: 'var(--group-header-label)' }
      default:
        return { backgroundColor: 'var(--bg-hover)' }
    }
  }

  const getLabelStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { color: 'var(--group-label-namespace)' }
      case 'app':
        return { color: 'var(--group-label-app)' }
      case 'label':
        return { color: 'var(--group-label-label)' }
      default:
        return { color: 'var(--text-secondary)' }
    }
  }

  const getIconStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { color: 'var(--group-icon-namespace)' }
      case 'app':
        return { color: 'var(--group-icon-app)' }
      case 'label':
        return { color: 'var(--group-icon-label)' }
      default:
        return { color: 'var(--text-secondary)' }
    }
  }`,
    replace: `  const getIcon = () => {
    switch (type) {
      case 'namespace':
        return Box
      case 'host':
        return Globe
      case 'app':
      case 'label':
        return Tag
      default:
        return Box
    }
  }

  const getBorderStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { border: '2px solid var(--group-border-namespace)' }
      case 'app':
      case 'host':
        return { border: '2px solid var(--group-border-app)' }
      case 'label':
        return { border: '2px solid var(--group-border-label)' }
      default:
        return { border: '2px solid var(--border-default)' }
    }
  }

  const getHeaderBgStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { backgroundColor: 'var(--group-header-namespace)' }
      case 'app':
      case 'host':
        return { backgroundColor: 'var(--group-header-app)' }
      case 'label':
        return { backgroundColor: 'var(--group-header-label)' }
      default:
        return { backgroundColor: 'var(--bg-hover)' }
    }
  }

  const getLabelStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { color: 'var(--group-label-namespace)' }
      case 'app':
      case 'host':
        return { color: 'var(--group-label-app)' }
      case 'label':
        return { color: 'var(--group-label-label)' }
      default:
        return { color: 'var(--text-secondary)' }
    }
  }

  const getIconStyle = (): React.CSSProperties => {
    switch (type) {
      case 'namespace':
        return { color: 'var(--group-icon-namespace)' }
      case 'app':
      case 'host':
        return { color: 'var(--group-icon-app)' }
      case 'label':
        return { color: 'var(--group-icon-label)' }
      default:
        return { color: 'var(--text-secondary)' }
    }
  }`,
  },

  // ── 引导式网络策略（ACK NetworkPolicy / GlobalNetworkPolicy）──────────────
  // 工作负载动作栏 "Set Network Policy"（Set Service 左侧）+ 拓扑工具栏
  // "Network Policy" 全局向导。审查走 CreateResourceDialog apply/create。
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `  // Guided Service editor (gateway host), rendered left of Set image.
  setServiceAction?: React.ReactNode
`,
    replace: `  // Guided Service editor (gateway host), rendered left of Set image.
  setServiceAction?: React.ReactNode
  // Guided network policy editor (gateway host), rendered left of Set image.
  setNetworkPolicyAction?: React.ReactNode
`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `autoscalingAction, editDeploymentAction,`,
    replace: `autoscalingAction, editDeploymentAction, setNetworkPolicyAction,`,
  },
  {
    file: 'packages/k8s-ui/src/components/shared/ResourceActionsBar.tsx',
    find: `          {setServiceAction}
`,
    replace: `          {setServiceAction}
          {setNetworkPolicyAction}
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `import { SetServiceAction } from '@gw/SetServiceAction'
`,
    replace: `import { SetServiceAction } from '@gw/SetServiceAction'
import { SetNetworkPolicyAction } from '@gw/CreateNetworkPolicyAction'
`,
  },
  {
    file: 'web/src/components/workload/WorkloadView.tsx',
    find: `setServiceAction: gatewayWorkloadWriteAllowed ? <SetServiceAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
`,
    replace: `setServiceAction: gatewayWorkloadWriteAllowed ? <SetServiceAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
      setNetworkPolicyAction: gatewayWorkloadWriteAllowed ? <SetNetworkPolicyAction data={resource} namespace={namespace} name={name} onOpenResource={navigateToResource} /> : undefined,
`,
  },
  // 拓扑工具栏：TopologyCanvas 新增 networkPolicyAction 插槽，App 传入全局向导。
  {
    file: 'web/src/components/topology/TopologyCanvas.tsx',
    find: `type Dispatch, type SetStateAction } from 'react'`,
    replace: `type Dispatch, type SetStateAction, type ReactNode } from 'react'`,
  },
  {
    file: 'web/src/components/topology/TopologyCanvas.tsx',
    find: `  connectionState?: FreshnessConnection
  clusterKey?: string`,
    replace: `  connectionState?: FreshnessConnection
  /** Guided network policy creation (gateway host), rendered beside the topology controls. */
  networkPolicyAction?: ReactNode
  clusterKey?: string`,
  },
  {
    file: 'web/src/components/topology/TopologyCanvas.tsx',
    find: `  connectionState,
  clusterKey,`,
    replace: `  connectionState,
  networkPolicyAction,
  clusterKey,`,
  },
  {
    file: 'web/src/components/topology/TopologyCanvas.tsx',
    find: `              onNavigateToTraffic={onNavigateToTraffic}
              leadingSlot={
                <FreshnessControl
                  mode="auto"
                  paused={topologyPaused}
                  connectionState={connectionState}
                />
              }`,
    replace: `              onNavigateToTraffic={onNavigateToTraffic}
              leadingSlot={
                <div className="flex items-center gap-2">
                  {networkPolicyAction}
                  <FreshnessControl
                    mode="auto"
                    paused={topologyPaused}
                    connectionState={connectionState}
                  />
                </div>
              }`,
  },
  {
    file: 'web/src/App.tsx',
    find: `import { useCanaryIngresses, withCanaryTopology } from '@gw/canaryTopology'
`,
    replace: `import { useCanaryIngresses, withCanaryTopology } from '@gw/canaryTopology'
import { CreateNetworkPolicyAction } from '@gw/CreateNetworkPolicyAction'
`,
  },
  {
    file: 'web/src/App.tsx',
    find: `                connectionState={connection.state}
                clusterKey={activeClusterKey}`,
    replace: `                connectionState={connection.state}
                networkPolicyAction={<CreateNetworkPolicyAction namespaces={namespaces} onOpenResource={navigateToResource} />}
                clusterKey={activeClusterKey}`,
  },

  // ── ACK 成本源标签：网关注入的 Cost V2 数据带 source:"ack" ──
  // 上游 costSourceLabel 把非 kubecost 一律标为 "OpenCost metrics"，会误标
  // ACK 数据； freshness/窗口标签同理把非 kubecost 硬编为 1h，ACK 的 1d
  // fallback 窗口需要如实呈现。CostDataSource 类型不含 'ack'，用 as string
  // 比较避开 TS 字面量无重叠报错（tsc 跑在补丁前纯净源码上，双保险）。
  {
    file: 'web/src/components/cost/source.ts',
    find: `export function costSourceLabel(source?: CostDataSource): string {
  return costSourcePreferenceLabel(source === 'kubecost' ? 'kubecost' : 'prometheus')
}`,
    replace: `export function costSourceLabel(source?: CostDataSource): string {
  if ((source as string) === 'ack') return 'ACK cost suite'
  return costSourcePreferenceLabel(source === 'kubecost' ? 'kubecost' : 'prometheus')
}`,
  },
  {
    file: 'web/src/components/cost/WorkloadCostTab.tsx',
    find: `window={source === 'kubecost' ? currentWindow : undefined}`,
    replace: `window={source === 'kubecost' || (source as string) === 'ack' ? currentWindow : undefined}`,
  },
  {
    file: 'web/src/components/cost/WorkloadCostTab.tsx',
    find: `{costSourceLabel(source)} &middot; {costFreshnessLabel(source, source === 'kubecost' ? currentWindow : '1h', currentQuery.data?.dataThrough)}.{' '}`,
    replace: `{costSourceLabel(source)} &middot; {costFreshnessLabel(source, source === 'kubecost' || (source as string) === 'ack' ? currentWindow : '1h', currentQuery.data?.dataThrough)}.{' '}`,
  },

  {
    file: 'web/src/components/cost/CostView.tsx',
    find: `<CostTrendChart namespaceScoped={namespaceScopeCount > 0} />`,
    replace: `<CostTrendChart namespaceScoped={namespaceScopeCount > 0} ackOverview={(data.source as string) === 'ack'} />`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `export function CostTrendChart({ namespaceScoped = false }: { namespaceScoped?: boolean }) {
  const [timeRange, setTimeRange] = useState<CostTimeRange>('24h')
  const { data, isLoading } = useOpenCostTrend(timeRange)

  if (isLoading) {`,
    replace: `export function CostTrendChart({ namespaceScoped = false, ackOverview = false }: { namespaceScoped?: boolean; ackOverview?: boolean }) {
  const [selectedRange, setTimeRange] = useState<CostTimeRange>()
  const timeRange = selectedRange ?? (ackOverview ? '6h' : '24h')
  const { data: trend, isLoading, isFetching, isPlaceholderData, isError, refetch } = useOpenCostTrend(timeRange)
  const showACK = ackOverview || (trend?.source as string) === 'ack'
  const data = showACK && isPlaceholderData ? undefined : trend
  const ackLoading = showACK && (isLoading || isPlaceholderData || (isFetching && !data?.available))

  if (isLoading && !showACK) {`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `  if (!data || ((!data.available || !data.series?.length) && !showKubecostUnavailable && !withheld)) {
    return null
  }

  const currency = data.currency ?? DEFAULT_COST_CURRENCY
  const retentionNote = data.available ? kubecostRetentionNote(data.series ?? [], data.windowStart, data.windowEnd) : null
  const dataThrough = data.source === 'kubecost' ? costDataThroughLabel(data.dataThrough) : ''
  const stale = data.source === 'kubecost' && kubecostTrendIsStale(data.dataThrough, timeRange)
  const lag = stale ? formatCompactAge(data.dataThrough) : ''`,
    replace: `  const hasSeries = data?.available && !!data.series?.length
  if (!showACK && !hasSeries && !showKubecostUnavailable && !withheld) {
    return null
  }

  const currency = data?.currency ?? DEFAULT_COST_CURRENCY
  const isACK = (data?.source as string) === 'ack'
  const step = isACK && data && 'step' in data && typeof data.step === 'string' ? data.step : undefined
  const bucketStarts = isACK && data && 'bucketStarts' in data ? data.bucketStarts as Record<number, number> : undefined
  const retentionNote = data?.available && !isACK ? kubecostRetentionNote(data.series ?? [], data.windowStart, data.windowEnd) : null
  const dataThrough = data?.source === 'kubecost' ? costDataThroughLabel(data.dataThrough) : ''
  const stale = data?.source === 'kubecost' && kubecostTrendIsStale(data.dataThrough, timeRange)
  const lag = stale ? formatCompactAge(data?.dataThrough) : ''`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `              {data.source === 'kubecost'
                ? \`Retained Kubecost namespace cost (\${currency}/hr)\${dataThrough ? \` · data through \${dataThrough}\` : ''}\${lag ? \` · \${lag} behind\` : ''}\`
                : \`Historical OpenCost CPU and memory allocation (\${currency}/hr)\`}`,
    replace: `              {data?.source === 'kubecost'
                ? \`Retained Kubecost namespace cost (\${currency}/hr)\${dataThrough ? \` · data through \${dataThrough}\` : ''}\${lag ? \` · \${lag} behind\` : ''}\`
                : isACK || (showACK && !hasSeries)
                  ? step ? \`ACK namespace cost (\${currency}/hr) · \${step} buckets\` : 'ACK cost suite'
                  : \`Historical OpenCost CPU and memory allocation (\${currency}/hr)\`}`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `            {kubecostTrendUnavailableMessage(data.reason, namespaceScoped)}`,
    replace: `            {kubecostTrendUnavailableMessage(data?.reason, namespaceScoped)}`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `            <CostTrendWithheldNote withholding={withheld} />
          </div>
        ) : (
          <>
            <StackedAreaChart
              series={data.series ?? []}
              currency={currency}
              windowStart={data.windowStart}
              windowEnd={data.windowEnd}
            />
            <div className="h-4 mt-1 text-[10px] text-theme-text-tertiary">{retentionNote}</div>
            <ChartLegend series={data.series ?? []} />`,
    replace: `            <CostTrendWithheldNote withholding={withheld} />
          </div>
        ) : showACK && (ackLoading || !hasSeries) ? (
          <div className="min-h-[268px] flex flex-col items-center justify-center gap-2 px-6 text-center text-xs text-theme-text-tertiary">
            <div role="status" className="flex items-center gap-2">
              {ackLoading ? <><Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />Loading cost trend…</>
                : isError || !data || data.reason === 'query_error' || data.reason === 'access_denied'
                  ? 'Could not load the cost trend for this range. The cost overview is unaffected.'
                  : 'No cost trend data for this range.'}
            </div>
            {!ackLoading && <button type="button" className="text-accent-text hover:underline" onClick={() => void refetch()}>Try again</button>}
          </div>
        ) : (
          <>
            <StackedAreaChart
              key={showACK ? timeRange : undefined}
              series={data?.series ?? []}
              currency={currency}
              windowStart={data?.windowStart}
              windowEnd={data?.windowEnd}
              bucketStarts={bucketStarts}
            />
            <div className="h-4 mt-1 text-[10px] text-theme-text-tertiary">{retentionNote}</div>
            <ChartLegend series={data?.series ?? []} />`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `  windowEnd,
}: {
  series: OpenCostTrendSeries[]
  currency: string
  windowStart?: number
  windowEnd?: number
}) {`,
    replace: `  windowEnd,
  bucketStarts,
}: {
  series: OpenCostTrendSeries[]
  currency: string
  windowStart?: number
  windowEnd?: number
  bucketStarts?: Record<number, number>
}) {`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `    if (timestamps.length < 2) return null

    const dataMinTs = timestamps[0]`,
    replace: `    if (timestamps.length < (bucketStarts ? 1 : 2)) return null

    const dataMinTs = bucketStarts?.[timestamps[0]] ?? timestamps[0]`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `    const maxTs = windowEnd && windowEnd > dataMaxTs ? windowEnd : dataMaxTs

    const seriesLookups`,
    replace: `    const maxTs = windowEnd && windowEnd > dataMaxTs ? windowEnd : dataMaxTs
    if (maxTs <= minTs) return null
    const buckets = bucketStarts && timestamps.map((end, i) => ({
      start: Math.max(bucketStarts[end], windowStart ?? minTs, timestamps[i - 1] ?? minTs), end,
    }))

    const seriesLookups`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `    const paths = series.map((_, si) => {
      const topPoints`,
    replace: `    const paths = series.map((_, si) => {
      if (buckets) {
        let areaPath = '', linePath = ''
        // ACK 的数值是区间均值，不在桶之间插值，也不填补缺失的整桶。
        buckets.forEach(({ start, end }, ti) => {
          if (!(start < end) || !seriesLookups[si].has(end)) return
          const x = toX(start), right = toX(end)
          const top = toY(stacked[si][ti]), bottom = toY(si > 0 ? stacked[si - 1][ti] : 0)
          const edge = \`M\${x},\${top} L\${right},\${top}\`
          areaPath += \`\${edge} L\${right},\${bottom} L\${x},\${bottom} Z \`
          linePath += edge + ' '
        })
        return { areaPath, linePath, color: SERIES_COLORS[si % SERIES_COLORS.length] }
      }
      const topPoints`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `    return {
      timestamps,
      stacked,`,
    replace: `    return {
      timestamps,
      buckets,
      stacked,`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `  }, [series, currency, plotHeight, plotWidth, windowStart, windowEnd])`,
    replace: `  }, [series, currency, plotHeight, plotWidth, windowStart, windowEnd, bucketStarts])`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `    const { timestamps, minTs, maxTs, seriesLookups, toX } = chartData`,
    replace: `    const { timestamps, minTs, maxTs, seriesLookups, toX, buckets } = chartData`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `    let closestTi = 0
    let closestDist = Infinity
    for (let ti = 0; ti < timestamps.length; ti++) {`,
    replace: `    let closestTi = buckets ? buckets.findIndex(({ start, end }, i) => start < end && ts >= start && (ts < end || (i === buckets.length - 1 && ts === end))) : 0
    if (closestTi < 0) return null
    let closestDist = Infinity
    for (let ti = 0; !buckets && ti < timestamps.length; ti++) {`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `    return { ts: closestTs, x: toX(closestTs), total, points }`,
    replace: `    const bucketStart = buckets?.[closestTi].start
    return { ts: closestTs, bucketStart, x: bucketStart === undefined ? toX(closestTs) : clampedX, total, points }`,
  },
  {
    file: 'web/src/components/cost/CostTrendChart.tsx',
    find: `              {new Date(hoverData.ts * 1000).toLocaleString([], {`,
    replace: `              {hoverData.bucketStart !== undefined && \`\${new Date(hoverData.bucketStart * 1000).toLocaleString([], {
                month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
              })} – \`}
              {new Date(hoverData.ts * 1000).toLocaleString([], {`,
  },

  // ── ACK 连接检查只挂在成本概览确认找不到数据源的空态 ──
  {
    file: 'web/src/components/cost/CostView.tsx',
    find: `import { CostConnectionAction } from './CostConnectionAction'
`,
    replace: `import { CostConnectionAction } from './CostConnectionAction'
import { GatewayCostPrometheusAction } from '@gw/GatewayCostWeightsAction'
`,
  },
  {
    file: 'web/src/components/cost/CostView.tsx',
    find: `            </CostConnectionAction>
            <button
              onClick={onBack}`,
    replace: `            </CostConnectionAction>
            {!withheld && (reason === 'no_cost_source' || reason === 'no_prometheus') && (
              <GatewayCostPrometheusAction onSynced={() => { void refetch() }} />
            )}
            <button
              onClick={onBack}`,
  },

  // ── ACK 成本权重快速调整：成本视图标签行右端（仅网关超管 + adapter 已安装）──
  // CostViewTabs 为 available/unavailable 两分支共用，注入这里一次覆盖两处；
  // ml-auto 把入口推到标签行右端。组件自带门控，不满足条件渲染为空。
  {
    file: 'web/src/components/cost/CostViewTabs.tsx',
    find: `import { NavTab, NavTabs } from '../ui/NavTabs'
`,
    replace: `import { NavTab, NavTabs } from '../ui/NavTabs'
import { GatewayCostWeightsAction } from '@gw/GatewayCostWeightsAction'
`,
  },
  {
    file: 'web/src/components/cost/CostViewTabs.tsx',
    find: `      <NavTab link={RightsizingScanLink} active={rightsizing}>
        Rightsizing
      </NavTab>
    </NavTabs>`,
    replace: `      <NavTab link={RightsizingScanLink} active={rightsizing}>
        Rightsizing
      </NavTab>
      <div className="ml-auto pr-1">
        <GatewayCostWeightsAction />
      </div>
    </NavTabs>`,
  },
]

// ── 可选补丁组：隐藏上游社区/推广入口 ─────────────────────────────
// 侧边栏「更新动态 / 社区」、顶栏 GitHub star 按钮、Diagnostics 报告页的
// Ask in Slack / Report Bug，以及 omnibar 与 About 里的同义入口。
// 由构建期环境变量 RADAR_HIDE_COMMUNITY 控制（build.sh 默认开启，
// RADAR_HIDE_COMMUNITY=0 ./build.sh 可还原上游行为）。
// 只移除渲染入口，不动函数/导入定义：tsc 跑在补丁前的纯净源码上，
// 补丁后残留的未引用代码由 esbuild 树摇清理。
export const hideCommunityPatches: SourcePatch[] = [
  // 侧边栏：更新动态 / 社区（两个 prop 本身可选，不传即不渲染）
  {
    file: 'web/src/App.tsx',
    find: `          whatsNew={whatsNewStatus.available ? { unread: whatsNewStatus.unread, onOpen: openWhatsNew } : undefined}`,
    replace: `          whatsNew={undefined}`,
  },
  {
    file: 'web/src/App.tsx',
    find: `          communityUrl={COMMUNITY_SLACK_URL}`,
    replace: `          communityUrl={undefined}`,
  },
  // 顶栏：GitHub star 按钮（连同对 api.github.com 的 star 数请求一起移除）
  {
    file: 'web/src/App.tsx',
    find: `          <div className="hidden @min-[1100px]:block">
            <GitHubStarButton />
          </div>
`,
    replace: '',
  },
  // omnibar 命令面板：What's new / Community 两条命令
  {
    file: 'web/src/App.tsx',
    find: `            onShowDiagnostics={() => setShowDiagnostics(true)}
            onShowWhatsNew={whatsNewStatus.available ? openWhatsNew : undefined}
            showGPUs={showGPUsInNav}
            onOpenCommunity={() => openExternal(COMMUNITY_SLACK_URL)}`,
    replace: `            onShowDiagnostics={() => setShowDiagnostics(true)}
            onShowWhatsNew={undefined}
            showGPUs={showGPUsInNav}
            onOpenCommunity={undefined}`,
  },
  // Diagnostics 报告页：Ask in Slack（communityUrl 置空即不渲染）
  {
    file: 'web/src/App.tsx',
    find: `communityUrl={embedded ? undefined : COMMUNITY_SLACK_URL}`,
    replace: `communityUrl={undefined}`,
  },
  // About 弹窗：What's new 入口
  {
    file: 'web/src/App.tsx',
    find: `            onShowWhatsNew={whatsNewStatus.available ? openWhatsNew : undefined}
            onReportIssue={() => { setDiagnosticsFocus(undefined); setShowDiagnostics(true) }}`,
    replace: `            onShowWhatsNew={undefined}
            onReportIssue={() => { setDiagnosticsFocus(undefined); setShowDiagnostics(true) }}`,
  },
  // Diagnostics 报告页：Report Bug 按钮
  {
    file: 'web/src/components/ui/DiagnosticsOverlay.tsx',
    find: `          <button
            onClick={openBugReport}
            disabled={!data}
            className={clsx(
              'flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
              reportOpened
                ? 'bg-green-500/20 text-green-400'
                : 'bg-theme-elevated text-theme-text-secondary hover:text-theme-text-primary hover:bg-theme-elevated/80'
            )}
          >
            {reportOpened ? <Check className="w-3.5 h-3.5" /> : <ExternalLink className="w-3.5 h-3.5" />}
            {reportOpened ? 'Opened!' : 'Report Bug'}
          </button>
`,
    replace: '',
  },
  // 权限弹窗：仅隐藏指向上游 RBAC 文档的外链
  {
    file: 'web/src/components/settings/MyPermissionsDialog.tsx',
    find: `      <a
        href="https://radarhq.io/docs/cloud/rbac"
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 text-xs text-accent-text hover:underline mt-2"
      >
        How to get access
        <ExternalLink className="w-3 h-3" />
      </a>
`,
    replace: '',
  },
]

// ── 品牌补丁组：Qadar（网关构建恒应用）──────────────────────────
// 左上角品牌区：logo 换为 ui/qadar-logo.svg（阿里云式橙色括号 + 雷达扫描弧），
// 名称 Radar → Qadar，副标 by Skyhook → Based on Radar（CSS uppercase 呈现；
// 声明基于上游 Radar 二次开发，Skyhook 归因短语因副标宽度放不下而去掉）。
// 只改侧栏 BrandRow；About/Settings/浏览器标题等其余上游品牌面不动。
export const brandPatches: SourcePatch[] = [
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `import { assetUrl } from "@skyhook-io/k8s-ui";
`,
    replace: `import { assetUrl } from "@skyhook-io/k8s-ui";
import qadarLogo from "@gw/qadar-logo.svg";
`,
  },
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `const radarLogoUrl = assetUrl("/images/radar/radar-icon.svg");`,
    replace: `const radarLogoUrl = qadarLogo;`,
  },
  // logo 容器底色随新标识改橙色系（原为上游雷达的青绿系）
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `          <span className="relative w-7 h-7 rounded-lg overflow-hidden bg-emerald-500/10 border border-emerald-500/20">`,
    replace: `          <span className="relative w-7 h-7 rounded-lg overflow-hidden bg-orange-500/10 border border-orange-500/20">`,
  },
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `        aria-label="Radar — go to home"`,
    replace: `        aria-label="Qadar — go to home"`,
  },
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `          <span className="font-semibold text-[15px] tracking-tight text-theme-text-primary">
            Radar
          </span>`,
    replace: `          <span className="font-semibold text-[15px] tracking-tight text-theme-text-primary">
            Qadar
          </span>`,
  },
  {
    file: 'web/src/components/nav/PrimaryNavRail.tsx',
    find: `          <span className="text-[9px] mt-0.5 tracking-wide uppercase text-theme-text-tertiary">
            by Skyhook
          </span>`,
    replace: `          <span className="text-[9px] mt-0.5 tracking-wide uppercase text-theme-text-tertiary">
            Based on Radar
          </span>`,
  },
  // 浅色视图环境色：ui/qadar-theme.css 经 main.tsx 在 index.css 之后引入，
  // cascade 覆盖背景 token 并启用 .app-canvas 渐变装饰层（上游 variables.css
  // 明约的 consumer override 接缝）。不能直接补 CSS 源码：rolldown-vite 的
  // transform 钩子收到的是 lightningcss 编译后的 CSS（import 已内联、空白
  // 已归一），源码锚点不可靠；TS 模块锚点则稳定。
  {
    file: 'web/src/main.tsx',
    find: `import './index.css'
`,
    replace: `import './index.css'
import '@gw/qadar-theme.css'
`,
  },
]