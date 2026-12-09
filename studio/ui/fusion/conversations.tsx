import { ThreadListPrimitive, useAui } from '@assistant-ui/react';
import { useState } from 'react';
import { Folder, Cable, FlaskConical, MessageSquare } from 'lucide-react';
import { ThreadList } from '@/components/ui/assistant-ui/elements/thread-list';
import { ErrorState } from '@/components/ui/assistant-ui/elements/error-state';
import { Empty, EmptyTitle } from '@/components/ui/empty';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SidebarContent, SidebarHeader } from '@/components/ui/sidebar';
import { ChatSearch, NewChatButton } from '@/kit/chat/sidebar';
import { useChats } from '@/state/queries';

export function ConversationList({ sessionId, onSwitch }: { sessionId?: string; onSwitch?: () => void }) {
  const chats = useChats();
  const aui = useAui();
  const [search, setSearch] = useState('');
  const rows = (chats.data ?? []).filter(row => row.title.toLowerCase().includes(search.toLowerCase()));
  return <ThreadListPrimitive.Root className="flex min-h-0 flex-1 flex-col">
    <SidebarHeader><ThreadListPrimitive.New onClick={onSwitch} render={<NewChatButton />} /><ChatSearch value={search} onChange={e => setSearch(e.target.value)} /></SidebarHeader>
    <SidebarContent><ScrollArea>
      {chats.isError ? <ErrorState title="读取会话列表失败" detail={chats.error.message} retrying={chats.isFetching} onRetry={() => void chats.refetch()} />
        : rows.length ? <ThreadList activeIndex={rows.findIndex(row => row.id === sessionId)}
          onActiveIndexChange={i => { onSwitch?.(); void aui.threads().switchToThread(rows[i].id); }}
          threads={rows.map(row => {
            const meta = row as typeof row & { objectKind?: string; failed?: boolean };
            const Icon = meta.objectKind === 'study' ? FlaskConical : meta.objectKind === 'type' ? Cable : meta.objectKind === 'project' ? Folder : MessageSquare;
            return { id: row.id, title: row.title, icon: <Icon size={16} />, time: row.running ? '运行中' : meta.failed ? '失败' : new Date(row.updated).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) };
          })} /> : <Empty><EmptyTitle>{chats.isPending ? '正在读取会话' : search ? '没有匹配的会话' : '尚无会话'}</EmptyTitle></Empty>}
    </ScrollArea></SidebarContent>
  </ThreadListPrimitive.Root>;
}
