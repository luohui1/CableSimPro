// The conversation page's runtime: assistant-ui drives the thread, the sidecar owns the conversation. The page sends messages, stops
// runs and switches conversations through the sidecar's API (reached through the platform), and reads the messages it rebuilds from its
// session files. A stop is held here until the sidecar reports the turn ended, so the page can say 正在停止 while it waits.
import { useNavigate } from '@tanstack/react-router';
import { useExternalStoreRuntime, type AppendMessage, type ThreadMessageLike } from '@assistant-ui/react';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ChatMessage, ChatStep } from '@shared/types';
import { STRUCTURE_ATTACHMENT_BYTES, STRUCTURE_ATTACHMENT_COUNT, type StructureAttachmentInput } from '@shared/fusion-types';
import { reportFailure } from '@/components/notice';
import { api } from '@/state/api';
import { chatQuery, queryClient, useChat, useChats, useStatus } from '@/state/queries';
import { ALL_STARTERS } from './starters';
import { hostContextStore, MESSAGE_SOURCE, notifyPlatformChanged, toFusionChatContext, type FusionChatContext } from './open';
import { structureAttachments, type SelectedAttachments } from './attachments';
import { attachmentLimitProblem, canResendTurn } from './turn-state';

const stepFailed = (step: ChatStep) => step.status === 'failed' || step.status === 'rejected';

const textOf = (message: AppendMessage) => message.content.map(part => (part.type === 'text' ? part.text : '')).join('').trim();
interface MessageInput { text: string; files: StructureAttachmentInput[]; selected: string[]; context?: FusionChatContext }

/** The bytes behind a base64 payload: an attachment travels to the host encoded, so its size is counted from the text. */
const base64Bytes = (encoded: string) => Math.floor(encoded.length / 4) * 3 - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);

/** A size in the unit it reads best in (1 MiB, 218 KiB). */
export function sizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KiB';
  return bytes >= 1024 * 1024 ? `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB` : `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}

/** What a failed read says. The sidecar's own message is kept; a conversation that is gone is named as such. */
export function readFailureText(error: unknown): string {
  const issue = (error as { issue?: { code?: unknown; message?: unknown } } | null | undefined)?.issue;
  if (issue?.code === 'CHAT_UNKNOWN') return '没有这个对话，可能已被删除；请从左侧选择其他对话，或新建会话。';
  if (typeof issue?.message === 'string' && issue.message) return issue.message;
  if (error instanceof Error && error.message) return error.message;
  return '读取会话失败，请重新读取。';
}

/** A stop the person asked for, before the sidecar has reported the turn ended. Read by the page to say 正在停止. */
let stopAsked = false;
const stopListeners = new Set<() => void>();
export const stopRequest = {
  getState: (): boolean => stopAsked,
  setState: (value: boolean): void => {
    if (stopAsked === value) return;
    stopAsked = value;
    for (const listener of stopListeners) listener();
  },
  subscribe: (listener: () => void): (() => void) => {
    stopListeners.add(listener);
    return () => { stopListeners.delete(listener); };
  },
};

function convert(message: ChatMessage): ThreadMessageLike {
  const content = message.parts.map(part => (part.type === 'text'
    ? { type: 'text' as const, text: part.text }
    // The step travels as the tool call's result; the page's own tool renderer draws it, so nothing of it is the model's to say twice.
    : { type: 'tool-call' as const, toolCallId: part.id, toolName: part.tool, args: {}, argsText: '', result: part, isError: stepFailed(part) }));
  if (message.role === 'user') {
    return { role: 'user', id: message.id, createdAt: new Date(message.created), content: content.length ? content : [{ type: 'text', text: '' }],
      attachments: message.attachments?.map(item => ({ id: item.upload, type: 'document', name: item.file, status: { type: 'complete' }, content: [] })),
      metadata: { custom: { queued: Boolean(message.queued) } } };
  }
  const status = message.status === 'streaming' ? { type: 'running' as const }
    : message.status === 'error' ? { type: 'incomplete' as const, reason: 'error' as const, error: message.error }
    : message.status === 'stopped' ? { type: 'incomplete' as const, reason: 'cancelled' as const }
    : { type: 'complete' as const, reason: 'stop' as const };
  const reasoning = (message as ChatMessage & { reasoning?: string }).reasoning;
  return { role: 'assistant', id: message.id, createdAt: new Date(message.created), status,
    content: reasoning ? [{ type: 'reasoning', text: reasoning }, ...content] : content };
}

export function useAgentRuntime(sessionId: string | undefined) {
  const navigate = useNavigate();
  const chats = useChats();
  const view = useChat(sessionId);
  const status = useStatus();
  const notified = useRef(new Set<string>());
  const selected = useRef<SelectedAttachments>(new Map());
  const attachments = useMemo(() => structureAttachments(selected.current), []);
  useSyncExternalStore(hostContextStore.subscribe, hostContextStore.getState, hostContextStore.getState);
  const items = view.data?.items ?? [];
  const running = Boolean(view.data?.running);
  useEffect(() => {
    window.parent.postMessage({ source: MESSAGE_SOURCE, type: 'session', session: sessionId || null }, window.location.origin);
  }, [sessionId]);
  useEffect(() => {
    // A stop belongs to the conversation it was asked on: another conversation does not inherit it.
    stopRequest.setState(false);
  }, [sessionId]);
  useEffect(() => {
    // A stop is what the person is waiting on until the sidecar reports the conversation ended; the turn then keeps its own 已停止.
    if (!running) stopRequest.setState(false);
  }, [running]);
  useEffect(() => {
    // Recovered conversations can contain an accepted write whose original HTTP callback was lost.
    // These are platform step states, never conclusions parsed out of model text.
    const workspaces = new Set<string | undefined>();
    for (const item of view.data?.items || []) for (const part of item.parts) {
      if (part.type !== 'step' || part.proposal?.status !== 'accepted' || !['done', 'failed', 'interrupted'].includes(part.status)) continue;
      const key = `${sessionId}/${part.id}/${part.status}`;
      if (notified.current.has(key)) continue;
      notified.current.add(key);
      workspaces.add(part.proposal.project_id);
    }
    for (const workspace of workspaces) notifyPlatformChanged(workspace);
  }, [sessionId, view.data?.items]);

  const send = useMutation({
    mutationFn: async (input: MessageInput) => api.send(input.text, sessionId, input.files, input.context),
    onSuccess: async (reply, input) => {
      for (const id of input.selected) selected.current.delete(id);
      if (reply.session === sessionId) return;
      // A new conversation: load it once so its first message is on the page when the address changes.
      await queryClient.fetchQuery({ ...chatQuery(reply.session), staleTime: 0 });
      // Awaited: the send stays pending until the address has changed, so a second message cannot slip in between and start another conversation.
      await navigate({ to: '/chat/$sessionId', params: { sessionId: reply.session } });
    },
    onError: reportFailure,
  });

  const toSend = (message: AppendMessage): MessageInput => {
    const ids = (message.attachments ?? []).map(item => item.id);
    const files = ids.map(id => {
      const file = selected.current.get(id);
      if (!file) throw new Error('附件尚未读取或已失效，请重新选择文件。');
      return file;
    });
    // The sidecar's own rule for one message: at most four structure tables, together no more than 1 MiB.
    const problem = attachmentLimitProblem(files.length, files.reduce((total, file) => total + base64Bytes(file.content_base64), 0),
      { count: STRUCTURE_ATTACHMENT_COUNT, bytes: STRUCTURE_ATTACHMENT_BYTES });
    if (problem) throw new Error(problem);
    return { text: textOf(message), files, selected: ids, context: toFusionChatContext(hostContextStore.getState()) };
  };
  const enqueue = (message: AppendMessage) => {
    try { const input = toSend(message); if (input.text || input.files.length) send.mutate(input); }
    catch (error) { reportFailure(error); }
  };

  return useExternalStoreRuntime<ChatMessage>({
    messages: items,
    convertMessage: convert,
    isRunning: running || send.isPending,
    isLoading: Boolean(sessionId) && view.isPending,
    // The first message of a new conversation is on its way; a second one sent now would start another conversation.
    isSendDisabled: status.data?.agent.configured !== true || (!sessionId && send.isPending),
    suggestions: ALL_STARTERS.map(task => ({ title: task.title, label: task.result, prompt: task.prompt })),
    onNew: async message => {
      try {
        const input = toSend(message);
        if (input.text || input.files.length) await send.mutateAsync(input).catch(() => undefined);
      } catch (error) { reportFailure(error); }
    },
    onCancel: async () => {
      if (!sessionId) return;
      stopRequest.setState(true);
      try { await api.stop(sessionId); } catch (error) { stopRequest.setState(false); reportFailure(error); }
    },
    // The sidecar's conversation only grows: a retry is the last request asked again, below the answer that went wrong. Only the
    // last turn that broke off may be asked again; a later message is what the conversation's last request now is.
    onReload: async () => {
      const last = items[items.length - 1];
      if (!last || !canResendTurn({ status: last.status, isLast: true })) return;
      const ask = [...items].reverse().find(item => item.role === 'user');
      const text = ask?.parts.map(part => (part.type === 'text' ? part.text : '')).join('').trim();
      const original = (ask as (ChatMessage & { context?: FusionChatContext | null }) | undefined)?.context;
      if (original === undefined) { reportFailure(new Error('此历史回合缺少对象记录，请新建会话后重发。')); return; }
      if (original === null && items.some(item => Boolean((item as ChatMessage & { context?: FusionChatContext }).context))) {
        reportFailure(new Error('原回合未绑定对象，请在未绑定的新会话重发。')); return;
      }
      if (ask && (text || ask.attachments?.length)) await send.mutateAsync({ text: text || '', selected: [],
        context: original ?? undefined,
        files: (ask.attachments ?? []).map(item => ({ id: item.upload })) }).catch(() => undefined);
    },
    // With a queue adapter every send goes through it, idle or not. The sidecar does the queueing: a message sent while the agent works
    // is held until the current step is done and shown on the page as waiting, so this adapter only passes the message on.
    queue: {
      items: [], steerItems: [],
      enqueue,
      steer: enqueue,
      move: () => undefined, edit: () => undefined, remove: () => undefined,
    },
    adapters: {
      attachments,
      threadList: {
        threadId: sessionId,
        isLoading: chats.isPending,
        threads: (chats.data ?? []).map(item => ({ status: 'regular' as const, id: item.id, title: item.title })),
        archivedThreads: [],
        onSwitchToNewThread: () => void navigate({ to: '/' }),
        onSwitchToThread: id => void navigate({ to: '/chat/$sessionId', params: { sessionId: id } }),
      },
    },
  });
}
