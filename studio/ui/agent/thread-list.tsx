// The conversations, listed by when they were last used. assistant-ui's thread list holds the behaviour (a new conversation, switching,
// the mark on a running one); the kit's sidebar parts hold the look. The host has no rename, archive or delete, so none is offered.
import { ThreadListPrimitive, useAui, useAuiState } from '@assistant-ui/react';
import { useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ChatGroup, ChatItem, ChatListEmpty, ChatSearch, ChatSidebar, NewChatButton } from '@/kit/chat/sidebar';
import { Icon } from '@/kit/icon';
import { useChats } from '@/state/queries';

const GROUPS = ['今天', '昨天', '近 7 天', '更早'] as const;
type Group = (typeof GROUPS)[number];

/** Which group a conversation belongs to, by the calendar day it was last used. */
function groupOf(updated: string, now: Date): Group {
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(new Date(updated))) / 86_400_000);
  return days <= 0 ? '今天' : days === 1 ? '昨天' : days < 7 ? '近 7 天' : '更早';
}

function updatedLabel(updated: string, now: Date): string {
  const date = new Date(updated);
  if (!Number.isFinite(date.getTime())) return '';
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
  if (minutes < 1) return '刚刚';
  const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
  if (minutes < 60) return relative.format(-minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relative.format(-hours, 'hour');
  const days = Math.floor(hours / 24);
  if (days < 7) return relative.format(-days, 'day');
  return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
}

/** What the host said when the list could not be read; its own words are kept. */
function readFailure(chats: { error: unknown }): string {
  const error = chats.error;
  return error instanceof Error && error.message ? error.message : '读取会话列表失败，请重新读取。';
}

export function ConversationList() {
  const chats = useChats();
  const [search, setSearch] = useState('');
  const ids = useAuiState(state => state.threads.threadIds);
  const loading = chats.isPending;
  const needle = search.trim().toLowerCase();
  const now = new Date();
  const rows = (chats.data ?? []).filter(item => ids.includes(item.id) && (!needle || item.title.toLowerCase().includes(needle)));
  return <ThreadListPrimitive.Root className="flex h-full min-h-0 flex-col">
    <ChatSidebar header={<>
      <ThreadListPrimitive.New render={<NewChatButton />} />
      <ChatSearch value={search} onChange={event => setSearch(event.target.value)} />
    </>}>
      {loading
        ? <div role="status" aria-label="正在载入对话" className="flex flex-col gap-1">{Array.from({ length: 5 }, (_, index) => <Skeleton key={index} className="h-9 w-full rounded-nav" />)}</div>
        : chats.isError
          // A list that could not be read is neither an empty history nor an empty search: say what failed and read it again.
          ? <Alert variant="destructive">
            <Icon name="status/error" />
            <AlertTitle>读取会话列表失败</AlertTitle>
            <AlertDescription>{readFailure(chats)}</AlertDescription>
            <Button variant="outline" size="xs" className="col-start-2 mt-2 justify-self-start" onClick={() => void chats.refetch()}>重新读取会话</Button>
          </Alert>
          : rows.length === 0
            ? needle
              ? <div className="flex flex-col items-start gap-2 px-3 py-2">
                <p className="m-0 text-sm text-ink-2">没有找到与“{search.trim()}”匹配的会话。</p>
                <Button variant="outline" size="xs" onClick={() => setSearch('')}>清除搜索</Button>
              </div>
              : <ChatListEmpty />
            : GROUPS.map(label => {
              const inGroup = rows.filter(item => groupOf(item.updated, now) === label);
              return inGroup.length === 0 ? null : <ChatGroup key={label} label={label}>
                {inGroup.map(item => <ThreadListPrimitive.ItemByIndex key={item.id} index={ids.indexOf(item.id)} components={{ ThreadListItem: Conversation }} />)}
              </ChatGroup>;
            })}
    </ChatSidebar>
  </ThreadListPrimitive.Root>;
}

function Conversation() {
  const aui = useAui();
  const chats = useChats();
  const id = useAuiState(state => state.threadListItem.id);
  const title = useAuiState(state => state.threadListItem.title) || '新对话';
  const running = useAuiState(state => state.threadListItem.isRunning);
  const active = useAuiState(state => state.threadListItem.id === state.threads.mainThreadId);
  const updated = chats.data?.find(item => item.id === id)?.updated;
  // The kit's item draws its own content, which a primitive's render would replace with nothing; the switch is the thread list's own.
  return <ChatItem title={title} updatedLabel={updated ? updatedLabel(updated, new Date()) : ''} active={active} running={running} onClick={() => aui.threadListItem.switchTo()} />;
}
