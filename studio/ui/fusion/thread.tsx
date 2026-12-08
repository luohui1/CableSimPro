// The conversation, put together from assistant-ui's primitives, which hold the behaviour (scrolling, the composer, suggestions, copy and
// retry), and the kit's parts, which hold the look. Nothing here is styled: what the agent did arrives as steps and cards (steps.tsx), what
// it wrote as Markdown (the Cable Studio page's own renderer). Attachments are staged by the platform when the user sends the message.
import {
  ActionBarPrimitive, AttachmentPrimitive, AuiIf, ComposerPrimitive, MessagePrimitive, SuggestionPrimitive, ThreadPrimitive,
  groupPartByType, useAui, useAuiState, type MessageStatus,
} from '@assistant-ui/react';
import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { STRUCTURE_ATTACHMENT_BYTES, STRUCTURE_ATTACHMENT_COUNT } from '@shared/fusion-types';
import type { ChatStep } from '@shared/types';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError } from '@/components/ui/field';
import { InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group';
import { AgentEmpty, ChatNotice, TaskStarter } from '@/kit/chat/empty';
import { ComposerAttach, ComposerFrame, ComposerSend, ComposerStop, FileChip } from '@/kit/chat/composer';
import { AssistantMessage, StatusLine, ThreadColumn, Typing, UserMessage, threadViewportClass } from '@/kit/chat/messages';
import { Icon } from '@/kit/icon';
import { useChat } from '@/state/queries';
import { MarkdownText } from '../agent/markdown';
import { ALL_STARTERS, STARTERS } from './starters';
import { StepGroup } from './steps';
import { hostContextStore } from './open';
import { readFailureText, sizeText, stopRequest } from './runtime';
import { attachmentLimitProblem, canResendTurn, resolveTurnStatus, turnStatusLabel, type TurnStatus } from './turn-state';

/** How each state is drawn: work in progress, a person's turn, or a turn that ended without finishing. */
const TONE: Record<TurnStatus, 'plain' | 'working' | 'waiting' | 'attention' | 'error'> = {
  running: 'working', waiting_review: 'waiting', stopping: 'working', stopped: 'attention', interrupted: 'attention', error: 'error', done: 'plain',
};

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

export function Thread({ notice, compact = false }: { notice?: ReactNode; compact?: boolean }) {
  const sessionId = useAuiState(state => state.threads.mainThreadId);
  const view = useChat(sessionId);
  const context = useSyncExternalStore(hostContextStore.subscribe, hostContextStore.getState, hostContextStore.getState);
  const count = view.data?.items.length ?? 0;
  // A read that failed is its own view, never a conversation with nothing in it; a new conversation and an empty history share the welcome.
  const failed = view.isError;
  const loading = !failed && Boolean(sessionId) && view.isPending && count === 0;
  const empty = !failed && !loading && count === 0;
  return <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col">
    {empty
      ? <div className="flex min-h-0 flex-1 flex-col overflow-y-auto py-6">
        <AgentEmpty compact={compact} context={context ?? {}}
          notice={<p className="m-0 text-xs text-ink-2">点一个示例只会填入输入框；核对上下文和说法之后再发送。</p>}
          groups={STARTERS.map(group => ({ label: group.label, icon: group.icon,
            tasks: <Starters first={ALL_STARTERS.indexOf(group.tasks[0])} count={group.tasks.length} /> }))} />
      </div>
      : failed
        ? <div className="flex min-h-0 flex-1 flex-col overflow-y-auto py-6">
          <ThreadColumn className={compact ? 'px-3' : undefined}><HistoryFailure error={view.error} onRetry={() => void view.refetch()} /></ThreadColumn>
        </div>
        : <ThreadPrimitive.Viewport turnAnchor="top" scrollToBottomOnInitialize={false} scrollToBottomOnThreadSwitch={false} className={threadViewportClass}>
          {/* A new turn starts at the top of the page, and a conversation that is opened shows its latest turn from the person's words on,
              nothing cut off above. */}
          <OpenAtLatestTurn />
          <ThreadColumn className={compact ? 'px-3 pb-6' : 'pb-6'}>
            {loading && <p role="status" className="m-0 py-10 text-center text-sm text-ink-2">正在打开对话…</p>}
            <ThreadPrimitive.Messages>{() => <ThreadMessage />}</ThreadPrimitive.Messages>
          </ThreadColumn>
        </ThreadPrimitive.Viewport>}
    <div className="shrink-0 border-t border-line bg-surface pt-3 pb-4">
      <ThreadColumn className={compact ? 'relative gap-3 px-3' : 'relative gap-3'}>
        {notice}
        {/* Its own tool row above the composer, and in the free space beside the column when the page is wide. */}
        {!empty && !failed && <div className="flex justify-end xl:absolute xl:bottom-1 xl:left-full xl:ml-3">
          <ThreadPrimitive.ScrollToBottom render={<Button variant="outline" size="sm" className="disabled:invisible" />}>
            <Icon name="action/arrow-down" data-icon="inline-start" />回到最新
          </ThreadPrimitive.ScrollToBottom>
        </div>}
        <Composer placeholder={empty ? '问研究结论，或描述要完成的任务' : '接着问，或交办下一步'} />
      </ThreadColumn>
    </div>
  </ThreadPrimitive.Root>;
}

/** A history that did not load: the failure itself, and the one action that reads it again — never an empty conversation. */
function HistoryFailure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return <Alert variant="destructive">
    <Icon name="status/error" />
    <AlertTitle>读取会话失败</AlertTitle>
    <AlertDescription>{readFailureText(error)}</AlertDescription>
    <Button variant="outline" size="xs" className="col-start-2 mt-2 justify-self-start" onClick={onRetry}>重新读取会话</Button>
  </Alert>;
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

/** The starting tasks of one group: each fills the composer with its prompt, for the person to check before it goes. */
function Starters({ first, count }: { first: number; count: number }) {
  return <>{Array.from({ length: count }, (_, offset) => <ThreadPrimitive.SuggestionByIndex key={first + offset} index={first + offset} components={{ Suggestion: Starter }} />)}</>;
}

function Starter() {
  const title = useAuiState(state => state.suggestion.title);
  const task = ALL_STARTERS.find(item => item.title === title);
  if (!task) return null;
  // No `send` here: the prompt lands in the input as a draft (填入输入框), and the person sends it once the object and wording are right.
  return <SuggestionPrimitive.Trigger render={<TaskStarter icon={task.icon} title={task.title} result={task.result} aria-label={`填入输入框：${task.title}`} />} />;
}

/** The input: the shared composer field, the attached tables above the text, attach and the rule on the left, stop or send on the right. */
function Composer({ placeholder = '问研究结论，或描述要完成的任务' }: { placeholder?: string }) {
  return <ComposerPrimitive.Root>
    <Field>
      <ComposerPrimitive.AttachmentDropzone render={<ComposerFrame />}>
        <InputGroupAddon align="block-start" className="flex-wrap gap-2 px-1 pt-1 empty:hidden">
          <ComposerPrimitive.Attachments>{() => <ComposerChip />}</ComposerPrimitive.Attachments>
        </InputGroupAddon>
        <ComposerPrimitive.Input render={<InputGroupTextarea variant="composer" className="px-2 text-prose" />}
          placeholder={placeholder} rows={1} autoFocus enterKeyHint="send" aria-label="给 Agent 的消息" />
        <InputGroupAddon align="block-end" className="justify-between gap-2 px-1 pt-1">
          <ComposerPrimitive.AddAttachment render={<ComposerAttach />} />
          <span className="flex items-center gap-2">
            <AuiIf condition={state => state.thread.isRunning && state.thread.capabilities.cancel}><ComposerPrimitive.Cancel render={<ComposerStop />} /></AuiIf>
            <ComposerPrimitive.Send render={<ComposerSend />} />
          </span>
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
  return <AttachmentPrimitive.Root render={<span className="inline-flex" />}>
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
  return <AttachmentPrimitive.Root render={<span className="inline-flex" />}><FileChip name={name} detail="本对话附件" /></AttachmentPrimitive.Root>;
}

function AgentMessage() {
  const status = useAuiState(state => sidecarStatus(state.message.status));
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
      {/* Adjacent tool calls are one stretch of work: one line for them, then their cards. */}
      <MessagePrimitive.GroupedParts groupBy={groupPartByType({ 'tool-call': ['group-steps'] })}>
        {({ part }) => {
          switch (part.type) {
            case 'group-steps': return <StepGroup indices={part.indices} />;
            case 'text': return <MarkdownText />;
            case 'tool-call': return <></>;
            case 'indicator': return <Typing />;
            default: return null;
          }
        }}
      </MessagePrimitive.GroupedParts>
      <MessagePrimitive.Error><ChatNotice tone="error"><AgentError /></ChatNotice></MessagePrimitive.Error>
      {/* One fixed place says where this turn stands: 正在生成回答, 等待你审阅, 正在停止, 已停止, 已中断 or 出错. A finished turn says nothing. */}
      {turn !== 'done' && <StatusLine tone={TONE[turn]}>{turnStatusLabel(turn)}</StatusLine>}
      <ActionBarPrimitive.Root hideWhenRunning autohide="not-last" className="-ml-2 flex gap-1">
        <ActionBarPrimitive.Copy render={<Button variant="ghost" size="sm" aria-label="复制" title="复制这一条回答" />}>
          <AuiIf condition={state => state.message.isCopied}><Icon name="action/check" data-icon="inline-start" /></AuiIf>
          <AuiIf condition={state => !state.message.isCopied}><Icon name="action/copy" data-icon="inline-start" /></AuiIf>
        </ActionBarPrimitive.Copy>
        {/* Only the conversation's last broken-off turn offers this; the runtime refuses a resend anywhere else. */}
        {canResendTurn({ status, isLast }) && <ActionBarPrimitive.Reload render={<Button variant="ghost" size="sm" title="重新发送此问题：把本对话最后一条提问再发一遍，答案会落在下面" />}>
          <Icon name="agent/retry" data-icon="inline-start" />重新发送此问题
        </ActionBarPrimitive.Reload>}
      </ActionBarPrimitive.Root>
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
  return <><span>{failure.text}</span>{failure.code && <span className="mt-1 block text-xs text-ink-3">{failure.code}</span>}</>;
}
