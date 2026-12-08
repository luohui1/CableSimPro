// The Agent page as the platform shows it: the conversations on the left, the conversation in the middle, the inspector on the
// right — over one white ground, with the platform's own sidebar and top bar around this frame and nothing here repeating them.
// The frame is only as wide as the platform leaves it, so the layout is decided from this element's own measured width, never
// from the window. Width, drawers and theme change wrapper classes only: the runtime and the thread stay the same instances.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AssistantRuntimeProvider } from '@assistant-ui/react';
import type { ChatMessage } from '@shared/types';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { ContextChipBar } from '@/kit/chat/context-chip-bar';
import { ChatNotice } from '@/kit/chat/empty';
import { Icon } from '@/kit/icon';
import { SidebarContent } from '@/components/ui/sidebar';
import { Card, CardContent } from '@/components/ui/card';
import { Panel } from '@/kit/workbench/page';
import { cn } from '@/lib/utils';
import { useChat, useStatus } from '@/state/queries';
import { ConversationList } from './conversations';
import { Inspector, proposalRows, scrollToProposal } from './inspector';
import { agentPaneIsDrawer, resolveAgentLayout, type AgentTier } from './layout';
import { hostContextStore, useOpen } from './open';
import { useAgentRuntime } from './runtime';
import { Thread } from './thread';

/**
 * The fixed column widths each layout tier decides, named by the theme's 4 px scale and written out because Tailwind reads
 * literals: 208 px = w-52, 240 px = w-60, 320 px = w-80, 384 px = w-96 (layout.ts). A single-column tier has no such column.
 */
const COLUMNS: Record<AgentTier, { sidebar: string; inspector: string }> = {
  compact: { sidebar: '', inspector: '' },
  // 800–1239 px: the list is a column, the inspector a drawer.
  sheet: { sidebar: 'w-52', inspector: 'w-80' },
  // 1240–1479 px: three columns, 208 + 320.
  three: { sidebar: 'w-52', inspector: 'w-80' },
  // 1480 px and up: the wider pair, 240 + 384.
  wide: { sidebar: 'w-60', inspector: 'w-96' },
};

/** A frame with no room for a half-width drawer: the sheet takes it, at the side width the shared sheet would otherwise fix. */
const SHEET_FILLS = 'data-[side=left]:w-full data-[side=right]:w-full data-[side=left]:sm:max-w-none data-[side=right]:sm:max-w-none';

const EMPTY_MESSAGES: ChatMessage[] = [];

/** The workbench's narrow panel opens this address with `compact=1`; a frame is not re-addressed in place, so it is read once. */
const COMPACT = typeof window === 'undefined' ? false : new URLSearchParams(window.location.search).get('compact') === '1';

/** The frame's own usable width, measured on this element: the platform's navigation is outside it and does not count. */
function useFrameWidth() {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    // Measured before the first paint, so the page does not start as a single column and jump.
    setWidth(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(entries => {
      const box = entries[0]?.contentRect;
      if (box) setWidth(box.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [frame, width] as const;
}

export function AgentPage({ sessionId }: { sessionId?: string }) {
  const runtime = useAgentRuntime(sessionId);
  const status = useStatus();
  const open = useOpen();
  const chat = useChat(sessionId);
  const context = useSyncExternalStore(hostContextStore.subscribe, hostContextStore.getState, hostContextStore.getState);
  const [frame, width] = useFrameWidth();
  const [collapsed, setCollapsed] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const layout = resolveAgentLayout({ width, compact: COMPACT });
  const columns = COLUMNS[layout.tier];
  const messages = chat.data?.items ?? EMPTY_MESSAGES;
  const pending = useMemo(() => proposalRows(messages).filter(row => row.status === 'pending'), [messages]);
  const listIsDrawer = agentPaneIsDrawer(layout, 'sidebar');
  const inspectorIsDrawer = agentPaneIsDrawer(layout, 'inspector');
  // A pane that became a column again must not come back as an open drawer; the drawer state belongs to the panel it had.
  useEffect(() => { if (!listIsDrawer) setListOpen(false); }, [listIsDrawer]);
  useEffect(() => { if (!inspectorIsDrawer) setInspectorOpen(false); }, [inspectorIsDrawer]);
  const agent = status.data?.agent;
  // What stops the Agent from working: the sidecar cannot be reached (with a way to ask again), or no model is configured.
  // Both sit next to the composer, where the work stops; the destructive one takes the alert's own action slot.
  const notice = status.isError
    ? <Alert variant="destructive">
      <Icon name="status/error" />
      <AlertTitle>Agent 对话服务未连接</AlertTitle>
      <AlertDescription>{status.error.message}</AlertDescription>
      <AlertAction>
        <Button variant="outline" size="sm" onClick={() => void status.refetch()}><Icon name="agent/retry" data-icon="inline-start" />重新连接</Button>
      </AlertAction>
    </Alert>
    : agent && !agent.configured
      ? <ChatNotice>Agent 暂时不能用：{agent.hint} <Button variant="outline" size="sm" onClick={() => open('cablesim:settings/model')}>打开模型设置</Button></ChatNotice>
      : undefined;
  const firstPending = pending[0];
  // The header line: the object summary, the entry to what waits for a decision, and each pane's drawer entry.
  const headerActions = <>
    {listIsDrawer && <Sheet open={listOpen} onOpenChange={setListOpen}>
      <SheetTrigger render={<Button type="button" variant="ghost" size="xs" />}>
        <Icon name="nav/sidebar" data-icon="inline-start" />会话
      </SheetTrigger>
      <SheetContent side="left" closeLabel="关闭会话列表" className={cn('gap-0', layout.sheetFillsWidth && SHEET_FILLS)}>
        <SheetHeader className="pr-12">
          <SheetTitle>会话</SheetTitle>
          <SheetDescription>选择一场对话，或新建一场。</SheetDescription>
        </SheetHeader>
        <SidebarContent><ConversationList sessionId={sessionId} /></SidebarContent>
      </SheetContent>
    </Sheet>}
    {firstPending && <Button type="button" variant="ghost" size="xs" onClick={() => scrollToProposal(firstPending.id)}>
      <Icon name="agent/proposal" data-icon="inline-start" />查看待审{pending.length > 1 ? `（${pending.length}）` : ''}
    </Button>}
    {!inspectorIsDrawer && <Button size="xs" variant="ghost" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{collapsed ? "展开检查器" : "收起检查器"}</Button>}
    {inspectorIsDrawer && <Sheet open={inspectorOpen} onOpenChange={setInspectorOpen}>
      <SheetTrigger render={<Button type="button" variant="ghost" size="xs" />}>
        <Icon name="object/overview" data-icon="inline-start" />检查器
      </SheetTrigger>
      <SheetContent side="right" closeLabel="关闭检查器" aria-label="检查器" className={cn('gap-0', layout.sheetFillsWidth && SHEET_FILLS)}>
        <Inspector context={context} messages={messages} className="min-h-0 flex-1" />
      </SheetContent>
    </Sheet>}
  </>;
  return <AssistantRuntimeProvider runtime={runtime}>
    <Card ref={frame} data-slot="agent-workspace" className="h-dvh min-h-0 flex-row gap-0 rounded-none bg-surface py-0 text-ink ring-0">
      {!listIsDrawer && <Panel title="会话" className={cn('flex-none border-r border-line', columns.sidebar)}
        bodyClassName="flex min-h-0 flex-col overflow-hidden">
        <ConversationList sessionId={sessionId} />
      </Panel>}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ContextChipBar context={context} action={headerActions} />
        {/* The conversation and its composer share one centred column, capped at the layout's threadMax (840 px = max-w-210).
            The gutter inside it comes from the conversation column itself — 24 px, or 12 px in a single-column frame, which is
            the layout's own gutter — so the page does not add a second one. One column scrolls; the root never scrolls sideways. */}
        <CardContent className="mx-auto flex min-h-0 w-full max-w-210 flex-1 flex-col">
          <Thread sessionId={sessionId} notice={notice} compact={layout.tier === 'compact'} />
        </CardContent>
      </main>
      {!inspectorIsDrawer && !collapsed && <Inspector context={context} messages={messages}
        className={cn('flex-none border-l border-line', columns.inspector)} />}
    </Card>
  </AssistantRuntimeProvider>;
}
