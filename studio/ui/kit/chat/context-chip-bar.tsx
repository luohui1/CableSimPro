// The one line above a conversation that says which object it works on. It names the object kind the host stated and never
// infers one: a frame the host did not label stays 对象类型待核对 until the host says what it is.
import { useState, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import type { ActiveObjectKind } from '../../fusion/open';
import { Icon } from '../icon';
import type { AgentEmptyContext } from './empty';

// The run's name belongs with the context fields it reads (open.ts), so the one definition lives there and is re-exported here
// for the parts that import the chip bar.
import { formatContextRunLabel } from '../../fusion/open';
export { formatContextRunLabel };

/** The context the host stated for this frame: the shared empty-state fields, plus the object the host opened the page on. */
export type ContextChipContext = AgentEmptyContext & {
  objectKind?: ActiveObjectKind;
  objectTitle?: string;
};

const OBJECT_KIND: Record<ActiveObjectKind, string> = { project: '工程', type: '型号设计', study: '研究' };

/** 工程 / 型号设计 / 研究, or the honest stand-in when the host did not say. */
export function formatObjectKind(kind?: ActiveObjectKind): string {
  return kind ? OBJECT_KIND[kind] : '对象类型待核对';
}

export function ContextChipBar({
  context,
  action, leading, picker,
  className,
}: {
  context?: ContextChipContext | null;
  leading?: ReactNode;
  picker?: (close: () => void) => ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const [opened,setOpened] = useState(false);
  const bound = Boolean(context?.workspaceId || context?.studyId);
  const kindLabel = formatObjectKind(context?.objectKind);
  // The object's own name as the host named it; each fallback is a fact the host stated for this same object, never a guess.
  const title = context?.objectTitle || context?.studyTitle || context?.modelLabel || context?.label;
  const summary = bound ? [kindLabel, title].filter(Boolean).join(' · ') : '@ 绑定工作对象';
  const hasRun = Boolean(context?.runId || context?.sequence);
  const runLabel = formatContextRunLabel(context ?? undefined);
  const description = bound
    ? context?.objectKind
      ? `对话关联当前${kindLabel}${hasRun ? '与选中运行' : ''}。`
      : '对话关联当前工作台对象；对象类型待核对。'
    : '当前没有工作对象绑定，对话不关联具体工程、型号或研究。';

  return (
    <header
      data-slot="context-chip-bar"
      aria-label="当前上下文摘要"
      className={cn(
        'flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3 py-1',
        className,
      )}
    >
      {leading}
      <Popover open={opened} onOpenChange={setOpened}>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="min-w-0 max-w-full justify-start gap-2 rounded-field px-2 text-ink"
              aria-label={picker ? "选择工作对象" : "查看当前上下文与权限详情"}
            />
          }
        >
          <span
            aria-hidden="true"
            className={cn(
              'size-2 shrink-0 rounded-full',
              context?.isHistorical
                ? 'bg-attention'
                : hasRun
                  ? 'bg-success'
                  : 'bg-ink-3',
            )}
          />
          {/* The button keeps its own children on one line; this one is allowed to run to two, and no further. */}
          <span className="min-w-0 truncate font-medium text-ink" title={summary}>
            {summary}
          </span>
          {hasRun && (
            <Badge variant={context?.isHistorical ? 'attention' : 'secondary'}>
              {runLabel}
            </Badge>
          )}
          <Icon name="action/chevron-down" className="text-ink-3" />
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80">
          {picker ? picker(() => setOpened(false)) : <><PopoverHeader>
            <PopoverTitle>当前上下文</PopoverTitle>
            <PopoverDescription>{description}</PopoverDescription>
          </PopoverHeader>
          <dl className="m-0 grid grid-cols-label gap-x-3 gap-y-2 text-xs">
            <dt className="text-ink-2">对象类型</dt>
            <dd className="m-0 min-w-0 break-words text-ink wrap-anywhere">{kindLabel}</dd>
            <dt className="text-ink-2">名称</dt>
            <dd className="m-0 min-w-0 break-words text-ink wrap-anywhere">{context?.objectTitle || '—'}</dd>
            <dt className="text-ink-2">研究</dt>
            <dd className="m-0 min-w-0 break-words text-ink wrap-anywhere">{context?.studyTitle || '—'}</dd>
            <dt className="text-ink-2">型号</dt>
            <dd className="m-0 min-w-0 break-words text-ink wrap-anywhere">{context?.modelLabel || '—'}</dd>
            <dt className="text-ink-2">运行</dt>
            <dd className="m-0 min-w-0 text-ink">{runLabel}</dd>
            <dt className="text-ink-2">工况</dt>
            <dd className="m-0 min-w-0 break-words text-ink wrap-anywhere">{context?.caseLabel || '—'}</dd>
          </dl>
          <div className="flex flex-wrap gap-1 border-t border-line pt-2" aria-label="Agent 权限">
            <Badge variant="outline">只读查询：自动执行</Badge>
            <Badge variant="secondary">写入 / 重算 / 批准：需你确认</Badge>
          </div></>}
        </PopoverContent>
      </Popover>
      {action && <div className="ml-auto flex shrink-0 items-center gap-1">{action}</div>}
    </header>
  );
}
