import { useState, type ReactNode } from 'react';
import { MotionGlyph, MotionReveal } from './motion';
import { Icon } from './icon';
import { Button } from './ui/button';
import { Badge } from './ui/badge';
import { STATUS_WORDS } from '@/lib/status-vocabulary';

export const statusLabels = { current: STATUS_WORDS.current, saved: '已保存', historical: STATUS_WORDS.historical, draft: STATUS_WORDS.draft, queued: STATUS_WORDS.queued, running: STATUS_WORDS.running, success: STATUS_WORDS.succeeded, partial: STATUS_WORDS.partial, error: STATUS_WORDS.failed, stopped: STATUS_WORDS.cancelled, proposal: '待审核', locked: '已锁定', conflict: '版本冲突', invalid: '完整性失败', satisfied: '满足', unsatisfied: '不满足', inapplicable: '不适用', unknown: '无法判断' } as const;
export type StatusKind = keyof typeof statusLabels;

const statusVariants = {
  current: 'current', saved: 'current', historical: 'stale', draft: 'trial',
  queued: 'warning', running: 'current', success: 'success', partial: 'warning',
  error: 'failure', stopped: 'stale', proposal: 'warning', locked: 'stale',
  conflict: 'failure', invalid: 'failure', satisfied: 'success', unsatisfied: 'failure',
  inapplicable: 'stale', unknown: 'warning',
} as const satisfies Record<StatusKind, string>;

export function StatusMark({ kind, label, detail }: { kind: StatusKind; label?: string; detail?: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const content = <Badge variant={statusVariants[kind]}><span className="status-badge-dot" aria-hidden="true" />{kind === 'running' && <MotionGlyph kind="running" />}<span>{label || statusLabels[kind]}</span>{detail && <Icon name="action/chevron-down" className={expanded ? 'rotated' : undefined} />}</Badge>;
  return <span className={`status-wrap status-${kind}`} onKeyDown={event => { if (event.key === 'Escape' && expanded) { event.preventDefault(); event.stopPropagation(); setExpanded(false); } }}>
    {detail ? <Button type="button" variant="ghost" size="compact" className="status-mark status-mark-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{content}</Button> : <span className="status-mark">{content}</span>}
    {detail && <MotionReveal open={expanded} className="status-detail" kind="drawer">{detail}</MotionReveal>}
  </span>;
}
