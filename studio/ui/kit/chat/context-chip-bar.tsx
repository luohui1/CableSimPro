import type { ReactNode } from 'react';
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
import { Icon } from '../icon';
import type { AgentEmptyContext } from './empty';

export function formatContextRunLabel(context?: AgentEmptyContext): string {
  if (context?.sequence && context.sequence > 0) {
    return `第 ${context.sequence} 次运行${context.isHistorical ? '（历史）' : ''}`;
  }
  if (context?.runId) return '运行序号未提供';
  return '尚无保存运行';
}

export function ContextChipBar({
  context,
  action,
  className,
}: {
  context?: AgentEmptyContext | null;
  action?: ReactNode;
  className?: string;
}) {
  const hasStudy = Boolean(context?.studyId);
  const hasWorkspace = Boolean(context?.workspaceId);
  const primaryLabel = hasStudy
    ? context?.studyTitle || context?.label || '当前研究'
    : hasWorkspace
      ? `型号工作区：${context?.modelLabel || context?.label || '当前型号'}`
      : '未绑定研究';
  const runLabel = formatContextRunLabel(context ?? undefined);

  return (
    <header
      data-slot="context-chip-bar"
      aria-label="当前上下文摘要"
      className={cn(
        'flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3 py-1',
        className,
      )}
    >
      <Popover>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="min-w-0 max-w-full justify-start gap-2 rounded-field px-2 text-ink"
              aria-label="查看当前上下文与权限详情"
            />
          }
        >
          <span
            aria-hidden="true"
            className={cn(
              'size-2 shrink-0 rounded-full',
              context?.isHistorical
                ? 'bg-attention'
                : context?.runId
                  ? 'bg-success'
                  : 'bg-ink-3',
            )}
          />
          <span className="min-w-0 truncate font-medium text-ink" title={primaryLabel}>
            {primaryLabel}
          </span>
          {hasStudy && (
            <Badge variant={context?.isHistorical ? 'attention' : 'secondary'}>
              {runLabel}
            </Badge>
          )}
          <Icon name="action/chevron-down" className="text-ink-3" />
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80">
          <PopoverHeader>
            <PopoverTitle>当前上下文</PopoverTitle>
            <PopoverDescription>
              {hasStudy
                ? '对话自动关联当前研究与选中运行。'
                : hasWorkspace
                  ? '对话关联当前型号工作区；研究与运行上下文尚未指定。'
                  : '未绑定研究，可直接在工作台研究页打开 Agent。'}
            </PopoverDescription>
          </PopoverHeader>
          {hasStudy ? (
            <dl className="m-0 grid grid-cols-label gap-x-3 gap-y-2 text-xs">
              <dt className="text-ink-2">研究</dt>
              <dd className="m-0 min-w-0 break-words text-ink">
                {context?.studyTitle || context?.label || '当前研究'}
              </dd>
              <dt className="text-ink-2">型号</dt>
              <dd className="m-0 min-w-0 break-words text-ink">{context?.modelLabel || '—'}</dd>
              <dt className="text-ink-2">运行</dt>
              <dd className="m-0 min-w-0 text-ink">{runLabel}</dd>
              <dt className="text-ink-2">工况</dt>
              <dd className="m-0 min-w-0 break-words text-ink">{context?.caseLabel || '—'}</dd>
            </dl>
          ) : hasWorkspace ? (
            <dl className="m-0 grid grid-cols-label gap-x-3 gap-y-2 text-xs">
              <dt className="text-ink-2">型号工作区</dt>
              <dd className="m-0 min-w-0 break-words text-ink">{context?.modelLabel || context?.label || '当前型号'}</dd>
            </dl>
          ) : null}
          <div className="flex flex-wrap gap-1 border-t border-line pt-2" aria-label="Agent 权限">
            <Badge variant="outline">只读查询：自动执行</Badge>
            <Badge variant="secondary">写入 / 重算 / 批准：需你确认</Badge>
          </div>
        </PopoverContent>
      </Popover>
      {action && <div className="flex shrink-0 items-center gap-1">{action}</div>}
    </header>
  );
}
