import { useQuery } from '@tanstack/react-query';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Button } from '@/components/ui/button';
import { useSyncExternalStore } from 'react';
import { AtSign } from 'lucide-react';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { formatObjectKind } from '@/kit/chat/context-chip-bar';
import { ObjectGlyph } from './object-glyph';
import { hostContextStore, MESSAGE_SOURCE, type ActiveObjectKind, type HostActiveContext } from './open';

interface ObjectRef { kind: string; id: string; name: string }
interface ObjectCard extends ObjectRef { parent?: ObjectRef; updated?: string; status: {label: string} }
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
          }}><ObjectGlyph kind={kind} /><span className="min-w-0 break-words">{item.name}</span></CommandItem>)}
      </CommandGroup>)}
    </CommandList></Command>;
}

export function ContextPicker({locked,open,setOpen}: {locked: boolean; open: boolean; setOpen: (open:boolean)=>void}) {
  const context = useSyncExternalStore(hostContextStore.subscribe, hostContextStore.getState, hostContextStore.getState);
  const title = context.objectTitle || context.studyTitle || context.label;
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger disabled={locked} render={<Button aria-label="选择工作对象" variant="ghost" size="sm" className="min-w-0 max-w-64 text-ink-2" />}>
      {title && context.objectKind ? <ObjectGlyph kind={context.objectKind} /> : <AtSign />}<span className="min-w-0 truncate" title={title}>{title || '上下文'}</span>
    </PopoverTrigger>
    <PopoverContent align="start" className="w-80 max-w-full p-0">{open && <ObjectCommand onSelect={() => setOpen(false)} />}</PopoverContent>
  </Popover>;
}
