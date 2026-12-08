import { useEffect, useState } from 'react';
import type { ChatSummary, ChatView, StudioEvent } from '@shared/types';
import { ConnectionState, type ConnectionPhase } from '@/components/ui/assistant-ui/elements/connection-state';
import { queryClient } from '@/state/queries';

export function HostConnection() {
  const [phase, setPhase] = useState<ConnectionPhase>('online');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const source = new EventSource((import.meta.env.VITE_API_BASE ?? '') + '/api/events');
    let missed = attempt > 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    source.onerror = () => {
      missed = true;
      clearTimeout(timer);
      setPhase('dropped');
      timer = setTimeout(() => setPhase('reconnecting'), 1000);
    };
    source.onopen = () => {
      clearTimeout(timer);
      if (!missed) return;
      missed = false;
      early.clear();
      setPhase('resumed');
      void queryClient.invalidateQueries({ queryKey: ['chat'] });
      void queryClient.invalidateQueries({ queryKey: ['chats'] });
      timer = setTimeout(() => setPhase('online'), 3000);
    };
    type ChatEvent = Extract<StudioEvent, { type: 'chat' }>;
    const early = new Map<string, ChatEvent>();
    const merge = (data: ChatEvent) => {
      const key = ['chat', data.summary.id];
      const previous = queryClient.getQueryData<ChatView>(key);
      const start = data.count - data.tail.length;
      if (!previous) { early.set(data.summary.id, data); return; }
      if (previous?.epoch === data.summary.epoch && previous.revision >= data.summary.revision) return;
      if (previous && previous.epoch === data.summary.epoch && start >= 0 && start <= previous.items.length) {
        queryClient.setQueryData(key, { ...previous, ...data.summary, items: [...previous.items.slice(0, start), ...data.tail], waiting: data.waiting });
      } else {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    };
    const unsubscribe = queryClient.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.query.queryKey[0] !== 'chat') return;
      const id = String(event.query.queryKey[1]);
      const pending = early.get(id);
      if (pending) { early.delete(id); merge(pending); }
    });
    source.onmessage = event => {
      const data: StudioEvent = JSON.parse(event.data);
      if (data.type !== 'chat') return;
      merge(data);
      queryClient.setQueryData<ChatSummary[]>(['chats'], rows => rows && [data.summary, ...rows.filter(row => row.id !== data.summary.id)]);
    };
    return () => { unsubscribe(); clearTimeout(timer); source.close(); };
  }, [attempt]);
  return <ConnectionState role="status" phase={phase} onRetry={() => { setPhase('reconnecting'); setAttempt(value => value + 1); }} />;
}
