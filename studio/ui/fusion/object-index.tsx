import { useQuery } from '@tanstack/react-query';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Button } from '@/components/ui/button';
import { ItemDescription, ItemTitle } from '@/components/ui/item';
import { TaskStarter } from '@/kit/chat/empty';
import { formatObjectKind } from '@/kit/chat/context-chip-bar';
import { hostContextStore, MESSAGE_SOURCE, type ActiveObjectKind, type HostActiveContext } from './open';

interface ObjectRef { kind: string; id: string; name: string }
interface ObjectCard extends ObjectRef { parent?: ObjectRef; updated?: string; status: {label: string} }
interface Inbox { items: {object:ObjectCard; title:string; reason:string}[] }
const kinds: ActiveObjectKind[] = ['project','study','type'];

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path,{signal});
  if (!response.ok) throw new Error('对象索引读取失败（' + response.status + '）');
  return response.json();
}
export function useObjects(enabled = true) {
  return useQuery({queryKey:['agent-object-index'], enabled, staleTime:60000, queryFn: async ({signal}) => {
    const pages = await Promise.all(kinds.map(async kind => {
      const rows: ObjectCard[] = [];
      for (;;) {
        const page = await read<{items:ObjectCard[];total:number}>('/api/index/objects?kind=' + kind + '&limit=100&offset=' + rows.length,signal);
        rows.push(...page.items);
        if (!page.items.length || rows.length >= page.total) return rows;
      }
    }));
    return pages.flat().sort((a,b) => (b.updated || '').localeCompare(a.updated || ''));
  }});
}
function binding(row: ObjectCard, objects: ObjectCard[]): HostActiveContext | undefined {
  const object = kinds.includes(row.kind as ActiveObjectKind) ? row : objects.find(item => item.kind === row.parent?.kind && item.id === row.parent.id);
  if (!object) return;
  const workspaceId = object.kind === 'study' ? object.parent?.id : object.id;
  if (!workspaceId) return;
  return { workspaceId, studyId: object.kind === 'study' ? object.id : undefined, objectKind: object.kind as ActiveObjectKind,
    objectTitle: object.name, label: object.name };
}
function bind(context: HostActiveContext) {
  if (window.parent !== window && window.parent.location.pathname === '/agent') {
    const params = new URLSearchParams({kind:context.objectKind!,context:context.objectTitle!});
    if (context.studyId) params.set('study',context.studyId);
    window.parent.postMessage({source:MESSAGE_SOURCE,type:'open',href:'cablesim:agent/' + encodeURIComponent(context.workspaceId!) + '?' + params},window.location.origin);
  } else hostContextStore.setState(context);
}

export function ObjectCommand({onSelect}: {onSelect:()=>void}) {
  const query = useObjects();
  const objects = query.data || [];
  return <Command label="选择工作对象"><CommandInput placeholder="搜索工程、研究或型号" />
    <CommandList><CommandEmpty>{query.error?.message || (query.isPending ? '正在读取对象…' : '没有匹配的对象')}</CommandEmpty>
      {kinds.map(kind => <CommandGroup key={kind} heading={formatObjectKind(kind)}>
        {objects.filter(item => item.kind === kind).map(item => <CommandItem key={item.id} value={item.id}
          keywords={[item.name,item.parent?.name || '',formatObjectKind(kind)]} onSelect={() => {
            const context = binding(item,objects); if (context) { onSelect(); bind(context); }
          }}><span className="min-w-0 truncate">{item.name}</span></CommandItem>)}
      </CommandGroup>)}
    </CommandList></Command>;
}

export function RecentObjects() {
  const query = useObjects();
  const inbox = useQuery({queryKey:['agent-index-inbox'], staleTime:30000, queryFn:({signal}) => read<Inbox>('/api/index/inbox',signal)});
  const objects = query.data || [];
  const tasks = (inbox.data?.items || []).flatMap(task => {
    const context = binding(task.object,objects);
    return context ? [{...task,context}] : [];
  });
  return <div className="grid gap-4 sm:grid-cols-3">
    {(['project','type'] as const).map(kind => {
      const rows = objects.filter(row => row.kind === kind);
      return <div key={kind} className="min-w-0"><ItemTitle>最近{formatObjectKind(kind)} · {rows.length}</ItemTitle>
        {rows.slice(0,2).map(row => <TaskStarter key={row.id} icon={kind === 'type' ? 'resource/cable-type' : 'object/study'}
          title={row.name} result={row.status.label} onClick={() => bind(binding(row,objects)!)} />)}
        {!rows.length && <ItemDescription>{query.error?.message || (query.isPending ? '正在读取…' : '暂无记录')}</ItemDescription>}
      </div>;
    })}
    <div className="min-w-0"><ItemTitle>待办 · {inbox.data?.items.length ?? '…'}</ItemTitle>
      {tasks.slice(0,2).map((task,i) => <TaskStarter key={i} icon="agent/proposal" title={task.title}
        result={task.object.parent?.name || task.reason} onClick={() => bind(task.context)} />)}
      {!tasks.length && <ItemDescription>{inbox.error?.message || (inbox.isPending ? '正在读取…' : '暂无关联工程的待办')}</ItemDescription>}
      {!!inbox.data?.items.length && !tasks.length && <Button size="xs" variant="link" onClick={() =>
        window.parent.postMessage({source:MESSAGE_SOURCE,type:'open',href:'cablesim:inbox/all'},window.location.origin)}>打开待办</Button>}
    </div>
  </div>;
}
