import { useState, useSyncExternalStore } from 'react';
import { AssistantRuntimeProvider } from '@assistant-ui/react';
import { Settings2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { ItemDescription } from '@/components/ui/item';
import { useChats, useStatus } from '@/state/queries';
import { ConversationList } from './conversations';
import { CurrentObject } from './current-object';
import { FilePreview } from './cards';
import { ComparedRuns } from './run-comparison';
import { hostContextStore, useOpen } from './open';
import { Sidebar, SidebarInset, SidebarProvider, SidebarTrigger } from './session-sidebar';
import { ShowInStage, type StageSelection } from './stage-selection';
import { useAgentRuntime } from './runtime';
import { Thread } from './thread';
import { ObjectGlyph } from './object-glyph';

const compact = new URLSearchParams(window.location.search).get('compact') === '1';

export function AgentPage({ sessionId }: { sessionId?: string }) {
  const runtime = useAgentRuntime(sessionId);
  return <AssistantRuntimeProvider runtime={runtime}><Session key={sessionId || 'new'} sessionId={sessionId} /></AssistantRuntimeProvider>;
}

function Session({ sessionId }: { sessionId?: string }) {
  const chats = useChats(), status = useStatus(), open = useOpen();
  const context = useSyncExternalStore(hostContextStore.subscribe, hostContextStore.getState, hostContextStore.getState);
  const title = chats.data?.find(chat => chat.id === sessionId)?.title || (sessionId ? '会话' : '新对话');
  const [artifact, showArtifact] = useState<StageSelection>();
  const object = context.objectTitle || context.studyTitle || context.label;
  const model = status.data?.agent;
  const modelLabel = model?.model === 'faux-1' ? '本地验收模型' : model?.model;
  const notice = status.isError && <ItemDescription role="alert">{status.error.message}
    <Button variant="link" size="xs" onClick={() => void status.refetch()}>重新连接</Button></ItemDescription>;
  return <ShowInStage.Provider value={showArtifact}>
    <SidebarProvider defaultOpen={!compact} data-slot="agent-workspace" className="h-dvh min-h-0 overflow-hidden bg-sidebar">
      <Sidebar variant="inset" collapsible="offcanvas"><ConversationList sessionId={sessionId} /></Sidebar>
      <SidebarInset className="min-h-0 min-w-0 overflow-hidden">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3 sm:px-4">
          <SidebarTrigger /><Separator orientation="vertical" className="mr-1 h-4 self-center" />
          <Breadcrumb className="min-w-0"><BreadcrumbList><BreadcrumbItem className="min-w-0"><BreadcrumbPage className="truncate font-medium" title={title}>{title}</BreadcrumbPage></BreadcrumbItem></BreadcrumbList></Breadcrumb>
          {object && <Badge variant="current" title={object} className="h-auto min-w-0 max-w-64 whitespace-normal"><ObjectGlyph kind={context.objectKind} className="size-5" />{object}</Badge>}
          {!compact && <Button size="sm" variant="ghost" className="ml-auto shrink-0" onClick={() => open('cablesim:settings/model')}>
            <Settings2 />{model?.configured && modelLabel ? <Badge variant="current">{modelLabel}</Badge> : model ? '模型未配置' : '模型设置'}
          </Button>}
        </header>
        <Thread sessionId={sessionId} notice={notice} compact={compact} />
      </SidebarInset>
    </SidebarProvider>
    <Sheet open={Boolean(artifact)} onOpenChange={value => { if (!value) showArtifact(undefined); }}>
      <SheetContent side="right" closeLabel="关闭产物" className="min-w-0 gap-2 overflow-auto data-[side=right]:w-full data-[side=right]:sm:max-w-3xl data-[side=right]:2xl:max-w-[960px]">
        <SheetHeader className="pr-12"><SheetTitle className="flex items-center gap-2"><ObjectGlyph kind={artifact?.kind === 'file' ? 'delivery' : 'run'} />{artifact?.kind === 'file' ? artifact.card.title : artifact?.kind === 'run' ? artifact.context.objectTitle : artifact?.kind === 'table' ? artifact.title : '保存运行对比'}</SheetTitle></SheetHeader>
        {artifact?.kind === 'run' && <CurrentObject context={artifact.context} expanded />}
        {artifact?.kind === 'file' && <FilePreview card={artifact.card} />}
        {artifact?.kind === 'comparison' && <ComparedRuns activity={artifact.activity} />}
        {artifact?.kind === 'table' && artifact.content}
      </SheetContent>
    </Sheet>
  </ShowInStage.Provider>;
}
