import { ThreadListPrimitive, useAui } from '@assistant-ui/react';
import { useSidebar } from './session-sidebar';
import { MessageSquare } from 'lucide-react';
import { ThreadList } from '@/components/ui/assistant-ui/elements/thread-list';
import { ErrorState } from '@/components/ui/assistant-ui/elements/error-state';
import { ItemDescription } from '@/components/ui/item';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SidebarContent, SidebarHeader } from '@/components/ui/sidebar';
import { NewChatButton } from '@/kit/chat/sidebar';
import { useChats } from '@/state/queries';
import { ObjectGlyph } from './object-glyph';
import { Skeleton } from '@/components/ui/skeleton';

function updatedAt(value: string) {
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return '今天';
  today.setDate(today.getDate()-1);
  if (date.toDateString() === today.toDateString()) return '昨天';
  return new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric'}).format(date);
}

export function ConversationList({ sessionId, onSwitch }: { sessionId?: string; onSwitch?: () => void }) {
  const chats = useChats();
  const aui = useAui();
  const { setOpenMobile } = useSidebar();
  const close = () => { setOpenMobile(false); onSwitch?.(); };
  const rows = chats.data ?? [];
  return <ThreadListPrimitive.Root className="flex min-h-0 flex-1 flex-col">
    <SidebarHeader><ThreadListPrimitive.New onClick={close} render={<NewChatButton />} /></SidebarHeader>
    <SidebarContent className="px-2"><ScrollArea className="min-h-0">
      {chats.isError ? <ErrorState title="读取会话列表失败" detail={chats.error.message} retrying={chats.isFetching} onRetry={() => void chats.refetch()} />
        : rows.length ? <ThreadList activeIndex={rows.findIndex(row => row.id === sessionId)}
          onActiveIndexChange={i => { close(); void aui.threads().switchToThread(rows[i].id); }}
          threads={rows.map(row => {
            const meta = row as typeof row & { objectKind?: string; failed?: boolean };
            return { id: row.id, title: row.title, icon: meta.objectKind ? <ObjectGlyph kind={meta.objectKind} /> : <MessageSquare className="size-4 shrink-0 text-muted-foreground" />,
              time: row.running ? '运行中' : meta.failed ? '失败' : updatedAt(row.updated) };
          })} /> : chats.isPending ? <Skeleton aria-label="正在读取会话" className="m-2 h-9 rounded-lg" /> : <ItemDescription className="px-3 py-3 text-xs">尚无会话</ItemDescription>}
    </ScrollArea></SidebarContent>
  </ThreadListPrimitive.Root>;
}
