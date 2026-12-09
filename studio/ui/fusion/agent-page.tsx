import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AssistantRuntimeProvider, ThreadListPrimitive } from '@assistant-ui/react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ItemDescription } from '@/components/ui/item';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { ContextChipBar } from '@/kit/chat/context-chip-bar';
import { Split } from '@/kit/workbench/page';
import { Icon } from '@/kit/icon';
import { useChat, useChats, useStatus } from '@/state/queries';
import { CurrentObject, useCurrentRun } from './current-object';
import { FilePreview } from './cards';
import { ComparedRuns } from './run-comparison';
import { ShowInStage, type StageSelection } from './stage-selection';
import { ConversationList } from './conversations';
import { EvidenceSources, proposalRows, scrollToProposal } from './inspector';
import { resolveAgentLayout } from './layout';
import { hostContextStore } from './open';
import { ObjectCommand, RecentObjects } from './object-index';
import { useAgentRuntime } from './runtime';
import { Thread } from './thread';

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

export function AgentPage({sessionId}: {sessionId?:string}) {
  const runtime = useAgentRuntime(sessionId);
  const chat = useChat(sessionId), chats = useChats(), status = useStatus();
  const context = useSyncExternalStore(hostContextStore.subscribe,hostContextStore.getState,hostContextStore.getState);
  const [frame,width] = useFrameWidth();
  const {stageDrawer,narrow} = resolveAgentLayout({width,compact:COMPACT});
  const [listOpen,setListOpen] = useState(false), [stageOpen,setStageOpen] = useState(false);
  const [collapsed,setCollapsed] = useState(false);
  const [selection,setSelection] = useState<{target:StageSelection; session?:string; workspace?:string}>();
  const active = selection?.session === sessionId && selection?.workspace === context.workspaceId ? selection?.target : undefined;
  const stageContext = active?.kind === 'run' ? active.context : context;
  const saved = useCurrentRun(stageContext);
  const messages = chat.data?.items ?? [];
  const pending = proposalRows(messages).filter(row => row.status === 'pending');
  const hasStage = Boolean(stageContext.workspaceId || active || messages.length);
  const show = useCallback((target: StageSelection) => {
    setSelection({target,session:sessionId,workspace:context.workspaceId});
    setCollapsed(false);
    if (stageDrawer) setStageOpen(true);
  },[stageDrawer,sessionId,context.workspaceId]);
  const stage = <>
    {active && <Button variant="ghost" size="xs" className="self-start" onClick={() => setSelection(undefined)}>返回当前对象</Button>}
    {active?.kind === 'file' ? <FilePreview key={active.card.href + active.card.title} card={active.card} />
      : active?.kind === 'comparison' ? <div className="min-h-0 overflow-auto p-4"><ComparedRuns activity={active.activity} /></div>
      : stageContext.workspaceId ? <CurrentObject key={[stageContext.workspaceId,stageContext.studyId,stageContext.runId,stageContext.caseId].join('/')} context={stageContext} />
      : <div className="p-4"><RecentObjects /></div>}
  </>;
  const notice = status.isError ? <ItemDescription role="alert">{status.error.message}
    <Button size="xs" variant="link" onClick={() => void status.refetch()}>重新连接</Button></ItemDescription> : undefined;
  const thread = <Thread key={sessionId || 'new'} sessionId={sessionId} notice={notice} compact={narrow} />;
  const leading = <div className="flex shrink-0 items-center gap-1">
    <Sheet open={listOpen} onOpenChange={setListOpen}><SheetTrigger render={<Button variant="ghost" size="xs" />}>
      <Icon name="nav/sidebar" />会话{chats.data?.length ? ' (' + chats.data.length + ')' : ''}</SheetTrigger>
      <SheetContent side="left" closeLabel="关闭会话列表" className="gap-0">
        <SheetHeader><SheetTitle>会话</SheetTitle></SheetHeader><ConversationList sessionId={sessionId} onSwitch={() => setListOpen(false)} />
      </SheetContent></Sheet>
    <ThreadListPrimitive.New render={<Button size="icon-xs" variant="ghost" aria-label="新对话" title="新对话" />}><Icon name="action/add" /></ThreadListPrimitive.New>
  </div>;
  const actions = <>
    <EvidenceSources messages={messages} saved={saved.data} />
    {pending.length > 0 && <Button size="xs" variant="outline" onClick={() => scrollToProposal(pending[0].id)}>待审 ({pending.length})</Button>}
    {hasStage && (stageDrawer ? <Sheet open={stageOpen} onOpenChange={setStageOpen}>
      <SheetTrigger render={<Button size="xs" variant="ghost" />}>工程舞台</SheetTrigger>
      <SheetContent side="right" closeLabel="关闭工程舞台" className="w-full gap-0 sm:max-w-2xl"><SheetTitle className="sr-only">工程舞台</SheetTitle>{stage}</SheetContent>
    </Sheet> : <Button size="xs" variant="ghost" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{collapsed ? '展开工程舞台' : '收起工程舞台'}</Button>)}
  </>;
  return <AssistantRuntimeProvider runtime={runtime}><ShowInStage.Provider value={show}>
    <Card ref={frame} data-slot="agent-workspace" className="h-dvh min-h-0 min-w-0 gap-0 overflow-hidden rounded-none bg-surface py-0 text-ink ring-0">
      <ContextChipBar context={context} leading={leading} action={actions} picker={COMPACT ? undefined : close => <ObjectCommand onSelect={close} />} />
      {hasStage && !stageDrawer && !collapsed ? <Split panes={[
        {id:'conversation',size:40,min:28,children:thread}, {id:'engineering',size:60,min:42,children:stage},
      ]} /> : thread}
    </Card>
  </ShowInStage.Provider></AssistantRuntimeProvider>;
}
