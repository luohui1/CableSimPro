// The conversation, put together from assistant-ui's primitives, which hold the behaviour (scrolling, the composer, suggestions, copy and
// retry), and the kit's parts, which hold the look. Nothing here is styled: what the agent did arrives as steps and cards (steps.tsx), what
// it wrote as Markdown (the Cable Studio page's own renderer). Attachments are staged by the platform when the user sends the message.
import {
  AttachmentPrimitive, AuiIf, ComposerPrimitive, MessagePrimitive,
  groupPartByType, useAui, useAuiState, type MessageStatus,
} from '@assistant-ui/react';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { STRUCTURE_ATTACHMENT_BYTES, STRUCTURE_ATTACHMENT_COUNT } from '@shared/fusion-types';
import type { ChatStep } from '@shared/types';
import { AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Field, FieldDescription, FieldError } from '@/components/ui/field';
import { InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group';
import { ChatNotice } from '@/kit/chat/empty';
import { EmptyState } from '@/components/ui/assistant-ui/elements/empty-state';
import { Suggestions } from '@/components/ui/assistant-ui/elements/suggestions';
import { ErrorState } from '@/components/ui/assistant-ui/elements/error-state';
import { StoppedRun } from '@/components/ui/assistant-ui/elements/stopped-run';
import { AgentStatus } from '@/components/ui/assistant-ui/elements/agent-status';
import { DraftRestore } from '@/components/ui/assistant-ui/elements/draft-restore';
import { Thread as ConversationThread } from '@/components/ui/assistant-ui/elements/thread.aui';
import { MessageActions } from '@/components/ui/assistant-ui/elements/message-actions';
import { ScrollAnchor } from '@/components/ui/assistant-ui/elements/scroll-anchor';
import { ItemActions } from '@/components/ui/item';
import { ContextPicker } from './object-index';
import { ReasoningPanel } from '@/components/ui/assistant-ui/elements/reasoning-panel';
import { ThinkingIndicator } from '@/components/ui/assistant-ui/elements/thinking-indicator';
import { TodoList } from '@/components/ui/assistant-ui/elements/todo-list';
import type { Activity } from '../../fusion/activity';
import { ComposerAttach, ComposerFrame, ComposerSend, ComposerStop, FileChip } from '@/kit/chat/composer';
import { AssistantMessage, ThreadColumn, UserMessage } from '@/kit/chat/messages';
import { useChat } from '@/state/queries';
import { MarkdownText } from '@/components/ui/assistant-ui/elements/markdown-text';
import { STARTERS } from './starters';
import { ToolCalls, ToolRegistry } from './steps';
import { hostContextStore } from './open';
import { readFailureText, sizeText, stopRequest } from './runtime';
import { attachmentLimitProblem, canResendTurn, resolveTurnStatus, turnStatusLabel } from './turn-state';


/** The state the sidecar gave an assistant turn, as the converted message carries it back. */
function sidecarStatus(status: MessageStatus | undefined): string {
  if (!status) return 'done';
  if (status.type === 'running') return 'streaming';
  if (status.type === 'incomplete') return status.reason === 'cancelled' ? 'stopped' : 'error';
  return 'done';
}

/** How many steps of this turn the sidecar reported as waiting for a person's decision. */
function waitingForReview(parts: readonly { type: string; result?: unknown }[]): number {
  return parts.filter(part => part.type === 'tool-call' && (part.result as ChatStep | undefined)?.type === 'step'
    && (part.result as ChatStep).proposal?.status === 'pending').length;
}

type PlanStep = ChatStep & { activity?: Activity; input?: Record<string, unknown> };
interface Requirement {tool: string; arguments: Record<string, unknown>}

function containsInput(actual: unknown, required: unknown): boolean {
  if (Array.isArray(required)) return Array.isArray(actual) && required.every(r => actual.some(a => containsInput(a,r)));
  if (required && typeof required === 'object') return Boolean(actual && typeof actual === 'object'
    && Object.entries(required).every(([key,v]) => containsInput((actual as Record<string,unknown>)[key],v)));
  return actual === required;
}

function planForTurn(parts: readonly {type: string; result?: unknown}[]) {
  const steps = parts.flatMap(part => {
    const step = part.type === 'tool-call' ? part.result as PlanStep | undefined : undefined;
    return step?.type === 'step' ? [step] : [];
  });
  const declarations = steps.filter((step): step is PlanStep & {activity: Extract<Activity,{kind:'plan'}>} => step.activity?.kind === 'plan');
  if (!declarations.length) return;
  const completed = steps.filter(p => p.status === 'done' && (!p.proposal || p.proposal.status === 'accepted'));
  const goals = new Map<string, { id: string; label: string; satisfied: boolean }>();
  for (const declaration of declarations) {
    const requirements = declaration.input?.goals as {id:string; requires:Requirement[]}[] | undefined;
    const matching = completed.filter(step => step.input?.workspace_id === declaration.input?.workspace_id
      && step.input?.type_id === declaration.input?.type_id);
    for (const goal of declaration.activity.goals) {
      const required = requirements?.find(row => row.id === goal.id)?.requires;
      const satisfied = goal.satisfied || Boolean(required?.length && required.every(r =>
        matching.some(s => s.tool === r.tool && containsInput(s.input,r.arguments))));
      const key = goal.label.trim();
      const previous = goals.get(key);
      goals.set(key, {...goal,satisfied:satisfied || Boolean(previous?.satisfied)});
    }
  }
  return [...goals.values()];
}

function ExecutionPlan({parts}: {parts: readonly {type: string; result?: unknown}[]}) {
  const goals = planForTurn(parts);
  if (!goals?.length) return null;
  return <TodoList title="执行计划" maxVisible={4}
    className="max-w-none rounded-lg border border-state-current-line bg-primary-soft/50 px-4 py-3"
    items={goals.map(goal => ({id:goal.id, text:goal.label, status:goal.satisfied ? 'done' : 'pending'}))} />;
}

function TurnReasoning({text, streaming}: {text: string; streaming: boolean}) {
  const [open, setOpen] = useState(false);
  return <ReasoningPanel className="max-w-none rounded-lg border border-line bg-surface px-3 py-1"
    steps={[{title:'推理摘要',body:text}]} visibleSteps={1} restingLabel="查看推理摘要"
    streaming={streaming} open={open} onOpenChange={setOpen} />;
}

export function Thread({ notice, compact = false, sessionId }: { notice?: ReactNode; compact?: boolean; sessionId?: string }) {
  const view = useChat(sessionId);
  const context = useSyncExternalStore(hostContextStore.subscribe, hostContextStore.getState, hostContextStore.getState);
  const aui = useAui();
  const draftId = [sessionId || 'new', context.objectKind, context.workspaceId, context.studyId, context.runId, context.caseId].join('/');
  const count = view.data?.items.length ?? 0;
  // A read that failed is its own view, never a conversation with nothing in it; a new conversation and an empty history share the welcome.
  const failed = view.isError;
  const loading = !failed && Boolean(sessionId) && view.isPending && count === 0;
  const empty = !failed && !loading && count === 0;
  const bound = Boolean(context.workspaceId);
  const group = STARTERS[context.objectKind === 'type' ? 1 : 0];
  const tasks = context.objectKind === 'type' ? group.tasks.slice(0,3) : [group.tasks[0],group.tasks[5],group.tasks[6]];
  const draft = <><ComposerDraft key={draftId} identity={draftId} />
    <Composer compact={compact} placeholder={bound ? '询问当前工况，或描述下一步任务…' : '描述工程任务，或用 @ 选择工作对象…'} /></>;
  const names = [...new Set(view.data?.items.flatMap(item => item.parts.flatMap(part => part.type === 'step' ? [part.tool] : [])))];
  return <><ToolRegistry names={names} /><ConversationThread compact={compact} message={ThreadMessage}
    welcome={empty && <EmptyState className="mx-auto w-full max-w-3xl items-stretch gap-3 px-5 py-4">
      {notice}{draft}
      <Suggestions className="mx-auto max-w-full gap-1 [&_button]:rounded-md [&_button]:bg-transparent [&_button]:px-2 [&_button]:py-1 [&_button]:text-xs [&_button]:text-ink-2 [&_button]:shadow-none [&_button]:ring-0"
        suggestions={tasks.map(task => task.title)} cycle={0} selectedSuggestion={null}
        onSuggestion={title => { const task = tasks.find(t => t.title === title); if (task) aui.composer().setText(task.prompt); }} />
    </EmptyState>}
    failure={failed && <ThreadColumn className={compact ? 'px-3 py-6' : 'py-6'}><ErrorState title="读取会话失败"
      detail={readFailureText(view.error)} retrying={view.isFetching} onRetry={() => void view.refetch()} /></ThreadColumn>}
    beforeMessages={<><OpenAtLatestTurn />{loading && <AgentStatus state="working" label="正在打开对话…" />}</>}
    footer={empty ? undefined : <>{notice}{!empty && !failed && <ScrollAnchor />}{draft}</>} /></>;
}

/** A conversation that is opened shows its latest turn from the person's words on. The history arrives after the page is mounted, so
 *  this waits for it. */
function OpenAtLatestTurn() {
  const loaded = useAuiState(state => state.thread.messages.length > 0 && !state.thread.isLoading);
  useEffect(() => {
    if (!loaded) return;
    const turns = document.querySelectorAll('[data-turn-start]');
    turns[turns.length - 1]?.scrollIntoView({ block: 'start' });
  }, [loaded]);
  return null;
}

/** The input: the shared composer field, the attached tables above the text, attach and the rule on the left, stop or send on the right. */
function ComposerDraft({ identity }: { identity: string }) {
  const key = 'fusion-draft/' + identity;
  const aui = useAui();
  const text = useAuiState(state => state.composer.text);
  const [restorable, setRestorable] = useState(() => sessionStorage.getItem(key));
  useEffect(() => {
    if (text) { sessionStorage.setItem(key, text); setRestorable(null); }
    else if (!restorable) sessionStorage.removeItem(key);
  }, [text, key, restorable]);
  return restorable ? <DraftRestore draft={restorable} savedAt="本次浏览" onRestore={() => { aui.composer().setText(restorable); setRestorable(null); }}
    onDiscard={() => { sessionStorage.removeItem(key); setRestorable(null); }} /> : null;
}

function Composer({ placeholder, compact }: { placeholder: string; compact: boolean }) {
  const [picking,setPicking] = useState(false);
  return <ComposerPrimitive.Root>
    <Field>
      <ComposerPrimitive.AttachmentDropzone render={<ComposerFrame />}>
        <InputGroupAddon align="block-start" className="flex-wrap gap-2 px-1 pt-1 empty:hidden">
          <ComposerPrimitive.Attachments>{() => <ComposerChip />}</ComposerPrimitive.Attachments>
        </InputGroupAddon>
        <ComposerPrimitive.Input render={<InputGroupTextarea variant="composer" className="px-2 text-prose" />}
          onKeyDown={event => {
            if (!compact && event.key === '@' && !event.nativeEvent.isComposing && (event.currentTarget.selectionStart === 0 || /\s/.test(event.currentTarget.value[event.currentTarget.selectionStart-1]))) {
              event.preventDefault(); setPicking(true);
            }
          }} placeholder={placeholder} rows={1} autoFocus enterKeyHint="send" aria-label="给 Agent 的消息" />
        <InputGroupAddon align="block-end" className="justify-between gap-2 px-1 pt-1">
          <ItemActions className="min-w-0"><ContextPicker locked={compact} open={picking} setOpen={setPicking} /><ComposerPrimitive.AddAttachment render={<ComposerAttach />} /></ItemActions>
          <ItemActions>
            <AuiIf condition={state => state.thread.isRunning && state.thread.capabilities.cancel}><ComposerPrimitive.Cancel render={<ComposerStop />} /></AuiIf>
            <ComposerPrimitive.Send render={<ComposerSend />} />
          </ItemActions>
        </InputGroupAddon>
      </ComposerPrimitive.AttachmentDropzone>
      <ComposerLimit />
    </Field>
  </ComposerPrimitive.Root>;
}

/** The attachment rule as a field hint: what is attached now, and what still fits. With nothing attached it stays out of the way. */
function ComposerLimit() {
  const attachments = useAuiState(state => state.composer.attachments);
  const bytes = attachments.reduce((total, item) => total + (item.file?.size ?? 0), 0);
  const problem = attachmentLimitProblem(attachments.length, bytes, { count: STRUCTURE_ATTACHMENT_COUNT, bytes: STRUCTURE_ATTACHMENT_BYTES });
  if (problem) return <FieldError>{problem}</FieldError>;
  if (!attachments.length) return null;
  return <FieldDescription>已附 {attachments.length} 份，合计 {sizeText(bytes)}；上限 {STRUCTURE_ATTACHMENT_COUNT} 份、{sizeText(STRUCTURE_ATTACHMENT_BYTES)}。</FieldDescription>;
}

function ComposerChip() {
  const aui = useAui();
  const name = useAuiState(state => state.attachment.name);
  const status = useAuiState(state => state.attachment.status.type);
  return <AttachmentPrimitive.Root>
    <FileChip name={name} detail={status === 'running' ? '读取文件中' : status === 'incomplete' ? '请重新选择文件' : '随消息发送，写入另行接受'}
      state={status === 'running' ? 'uploading' : status === 'incomplete' ? 'error' : 'done'} onRemove={() => aui.attachment().remove()} />
  </AttachmentPrimitive.Root>;
}

function ThreadMessage() {
  const role = useAuiState(state => state.message.role);
  return role === 'user' ? <PersonMessage /> : <AgentMessage />;
}

function PersonMessage() {
  // A message sent while the agent was busy waits for the current step; say so, so it is not mistaken for ignored.
  const queued = useAuiState(state => Boolean(state.message.metadata.custom?.queued));
  const hasFiles = useAuiState(state => (state.message.attachments?.length ?? 0) > 0);
  return <MessagePrimitive.Root data-turn-start className="pt-8">
    <UserMessage attachments={hasFiles ? <MessagePrimitive.Attachments>{() => <SentChip />}</MessagePrimitive.Attachments> : undefined}>
      <MessagePrimitive.Parts />
      {queued && <Badge variant="attention">排队中：当前一步做完后处理</Badge>}
    </UserMessage>
  </MessagePrimitive.Root>;
}

function SentChip() {
  const name = useAuiState(state => state.attachment.name);
  return <AttachmentPrimitive.Root><FileChip name={name} detail="本对话附件" /></AttachmentPrimitive.Root>;
}

function AgentMessage() {
  const status = useAuiState(state => sidecarStatus(state.message.status));
  const parts = useAuiState(state => state.message.parts);
  // A turn the sidecar recorded as interrupted is not a finished one: only the step records carry that state.
  const interrupted = useAuiState(state => state.message.parts.some(part => part.type === 'tool-call'
    && (part.result as ChatStep | undefined)?.type === 'step' && (part.result as ChatStep).status === 'interrupted'));
  const waiting = useAuiState(state => waitingForReview(state.message.parts));
  const running = useAuiState(state => state.thread.isRunning);
  const isLast = useAuiState(state => state.message.isLast);
  const stopping = useSyncExternalStore(stopRequest.subscribe, stopRequest.getState, stopRequest.getState);
  // The sidecar's own state of this turn decides the words; only the turn it is still working on carries the run's own flags.
  const current = status === 'streaming';
  const turn = resolveTurnStatus({ running: running && current, stopping: stopping && current, pendingProposals: waiting,
    lastAssistantStatus: status === 'done' && interrupted ? 'interrupted' : status });
  return <MessagePrimitive.Root className="pt-8">
    <AssistantMessage>
      <ExecutionPlan parts={parts} />
      {/* Adjacent tool calls are one stretch of work: one line for them, then their cards. */}
      <MessagePrimitive.GroupedParts groupBy={groupPartByType({ 'tool-call': ['group-steps'] })}>
        {({ part }) => {
          switch (part.type) {
            case 'group-steps': return <ToolCalls indices={part.indices} />;
            case 'reasoning': return <TurnReasoning text={part.text} streaming={current && part.status.type === 'running'} />;
            case 'text': return <MarkdownText defer />;
            case 'tool-call': return <></>;
            case 'indicator': return <ThinkingIndicator label="正在生成回答" />;
            default: return null;
          }
        }}
      </MessagePrimitive.GroupedParts>
      <MessagePrimitive.Error><ChatNotice tone="error"><AgentError /></ChatNotice></MessagePrimitive.Error>
      {/* One fixed place says where this turn stands: 正在生成回答, 等待你审阅, 正在停止, 已停止, 已中断 or 出错. A finished turn says nothing. */}
      {turn === 'stopped' ? <StoppedRun words={[]} reason="已停止" /> : turn !== 'done' && <AgentStatus state={turn === 'waiting_review' ? 'waiting' : turn === 'error' || turn === 'interrupted' ? 'failed' : 'working'} label={turnStatusLabel(turn)} />}
      <MessageActions canResend={canResendTurn({ status, isLast })} />
    </AssistantMessage>
  </MessagePrimitive.Root>;
}

/** A reply that broke off, said in the page's words, with the host's own code kept when the text carried one. */
function turnFailure(error: unknown): { text: string; code?: string } {
  const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : error == null ? '' : String(error);
  const code = raw.match(/UPSTREAM_[A-Z0-9_]+|[A-Z][A-Z0-9_]{3,}/)?.[0];
  const text = code === 'UPSTREAM_INVALID_JSON'
    ? '云端模型暂时不可用：上游返回格式无效。请稍后重试；本机计算不受影响。'
    : raw.includes('Failed to fetch')
      ? '连接本机服务失败，请确认 CableSimPro 正在运行后重试。'
      : 'Agent 暂时无法完成请求，请稍后重试。';
  return code ? { text, code } : { text };
}

function AgentError() {
  const error = useAuiState(state => 'error' in state.message ? state.message.error : undefined);
  const failure = turnFailure(error);
  return <><AlertDescription>{failure.text}</AlertDescription>{failure.code && <Badge variant="outline">{failure.code}</Badge>}</>;
}
