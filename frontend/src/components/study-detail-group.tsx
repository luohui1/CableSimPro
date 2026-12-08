import { useState, type ReactNode } from 'react';
import { Badge } from './ui/badge';
import { Disclosure } from './ui/disclosure';

/** L3: group visibility is a viewing preference, never part of calculation input. */
export function StudyDetailGroup({ id, title, count, children }: { id: string; title: string; count?: number; children: ReactNode }) {
  const key = 'study-detail:' + id;
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(key) === 'open'; } catch { return false; } });
  return (
    <Disclosure
      className="study-detail-group"
      open={open}
      onOpenChange={next => {
        setOpen(next);
        try { localStorage.setItem(key, next ? 'open' : 'closed'); } catch { /* Storage disabled: keep this session's choice. */ }
      }}
      title={
        <span className="inline-flex w-full items-center justify-between gap-2">
          <span>{title}</span>
          {count !== undefined && <Badge variant="secondary">{count} 项</Badge>}
        </span>
      }
    >
      <div className="study-detail-content">{children}</div>
    </Disclosure>
  );
}
