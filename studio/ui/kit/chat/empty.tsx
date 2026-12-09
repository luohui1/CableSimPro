// A conversation with nothing in it yet: what can be handed over, in one sentence; the composer; and real tasks to start
// from, grouped by the two things the product does. Each group is a tile with the product's own drawing of it (the section
// of a cable, a cable in the warmth of its soil) and what the library holds; a task is a button: one click sends it.
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon, ProductMark } from '../icon';
import { formatContextRunLabel, formatObjectKind } from './context-chip-bar';

export type AgentEmptyContext = {
  workspaceId?: string;
  studyId?: string;
  label?: string;
  studyTitle?: string;
  modelLabel?: string;
  runId?: string;
  sequence?: number;
  caseId?: string;
  caseLabel?: string;
  isHistorical?: boolean;
  /** Which object the host opened the page on. Absent means the host did not say — never guessed from the shape of the binding. */
  objectKind?: 'project' | 'type' | 'study';
  /** That object's own name, as the host names it. */
  objectTitle?: string;
};

export function AgentEmpty({ title, lead, composer, groups, notice, context, className, compact = false }: {
  title?: string;
  lead?: string;
  composer?: ReactNode;
  groups: { label: string; icon: string; tasks: ReactNode; figure?: ReactNode; facts?: ReactNode }[];
  /** Something that stops the Agent from working (no model configured), above the composer. */
  notice?: ReactNode;
  context?: AgentEmptyContext;
  className?: string;
  compact?: boolean;
}) {
  const hasStudy = !!context?.studyId;
  const hasWorkspace = !!context?.workspaceId;
  const run = formatContextRunLabel(context);
  return <div className={cn('mx-auto my-auto flex w-full max-w-thread flex-col gap-4', compact ? 'px-3' : 'px-6', className)}>
    {context ? (compact
      ? <div className="flex flex-wrap items-center gap-2" aria-label="Agent 权限">
        <Badge variant="outline">只读查询：自动执行</Badge>
        <Badge variant="secondary">写入 / 重算 / 批准：需你确认</Badge>
      </div>
      : <section className="flex min-w-0 flex-col gap-3 rounded-card border border-line bg-surface p-4 text-left" aria-label="当前上下文">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="m-0 text-base font-semibold text-ink">当前上下文</h1>
          <div className="flex flex-wrap gap-2" aria-label="Agent 权限">
            <Badge variant="outline">只读查询：自动执行</Badge>
            <Badge variant="secondary">写入 / 重算 / 批准：需你确认</Badge>
          </div>
        </div>
        {hasStudy ? <dl className="m-0 grid min-w-0 grid-cols-label gap-x-4 gap-y-2 text-sm">
          <dt className="text-ink-2">研究</dt><dd className="m-0 min-w-0 line-clamp-2 break-words text-ink wrap-anywhere" title={context.studyTitle || context.label}>{context.studyTitle || context.label || "当前研究"}</dd>
          <dt className="text-ink-2">型号</dt><dd className="m-0 min-w-0 line-clamp-2 break-words text-ink wrap-anywhere" title={context.modelLabel}>{context.modelLabel || "—"}</dd>
          <dt className="text-ink-2">运行</dt><dd className="m-0 min-w-0 text-ink">{run}</dd>
          <dt className="text-ink-2">工况</dt><dd className="m-0 min-w-0 line-clamp-2 break-words text-ink wrap-anywhere" title={context.caseLabel}>{context.caseLabel || "—"}</dd>
        </dl> : hasWorkspace ? <dl className="m-0 grid min-w-0 grid-cols-label gap-x-4 gap-y-2 text-sm">
          {/* Only a workspace is known here: the object type is said to be unchecked instead of guessed as 型号工作区. */}
          <dt className="text-ink-2">对象类型</dt><dd className="m-0 min-w-0 text-ink">{formatObjectKind(context.objectKind)}</dd>
          <dt className="text-ink-2">名称</dt><dd className="m-0 min-w-0 line-clamp-2 break-words text-ink wrap-anywhere" title={context.objectTitle || context.modelLabel}>{context.objectTitle || context.modelLabel || context.label || "—"}</dd>
          <dt className="text-ink-2">运行</dt><dd className="m-0 min-w-0 text-ink">{run}</dd>
        </dl> : <p className="m-0 text-sm text-ink-2">未绑定工作对象，可从下方任务开始，或在工程、型号、研究页打开 Agent</p>}
      </section>) : (title || lead) && <div className={cn('flex flex-col gap-3', compact ? 'items-start text-left' : 'items-center text-center')}>
      <ProductMark className="hidden size-10 2xl:block" />
      {title && <h1 className={cn('m-0 text-ink', compact ? 'text-xl font-semibold' : 'text-display')}>{title}</h1>}
      {lead && <p className="m-0 text-prose text-balance text-ink-2">{lead}</p>}
    </div>}
    {(notice || composer) && <div className="flex flex-col gap-3">
      {notice}
      {composer}
    </div>}
    <div className={cn('grid gap-3', compact ? 'grid-cols-1' : 'grid-cols-2')}>
      {groups.map(group => group.figure
        ? <section key={group.label} className="flex min-w-0 flex-col overflow-hidden rounded-card border border-line bg-surface" aria-label={group.label}>
          <header className="relative flex h-24 items-center overflow-hidden border-b border-line bg-canvas">
            <div aria-hidden="true" className="absolute inset-y-0 right-0 w-48 fade-start">{group.figure}</div>
            <div className="relative flex min-w-0 flex-col gap-2 px-4">
              <h2 className="m-0 flex items-center gap-2 text-h3 text-ink"><Icon name={group.icon} className="text-ink-2" />{group.label}</h2>
              {group.facts && <div className="flex flex-col gap-1 text-sm text-ink-2">{group.facts}</div>}
            </div>
          </header>
          <div className="flex flex-col gap-1 p-2">{group.tasks}</div>
        </section>
        : <section key={group.label} className="flex min-w-0 flex-col overflow-hidden rounded-card border border-line bg-surface" aria-label={group.label}>
          <header className="flex items-center gap-2 border-b border-line bg-subtle px-3 py-2">
            <Icon name={group.icon} className="text-ink-2" />
            <h2 className="m-0 text-xs font-semibold text-ink">{group.label}</h2>
          </header>
          <div className="flex flex-col gap-1 p-2">{group.tasks}</div>
        </section>)}
    </div>
  </div>;
}

/**
 * The line at the foot of the empty conversation: what the work stands on (the standards, what the library holds, the
 * methods and their versions), each a label and its value, the last one giving way when the line is short.
 */
export function EmptyStatus({ facts }: { facts: { label: string; value: ReactNode }[] }) {
  return <dl className="m-0 flex h-10 shrink-0 items-center gap-6 overflow-hidden border-t border-line px-6 text-sm whitespace-nowrap">
    {facts.map(fact => <div key={fact.label} className="flex min-w-0 shrink-0 items-center gap-2 last:shrink">
      <dt className="shrink-0 text-ink-2">{fact.label}</dt>
      <dd className="m-0 truncate text-ink" title={typeof fact.value === 'string' ? fact.value : undefined}>{fact.value}</dd>
    </div>)}
  </dl>;
}

/** A fact in a tile: the number in ink, the words around it in the secondary colour (10 个系列, 最近一次校核 458.7 A). */
export function TileFact({ value, before, children }: { value: ReactNode; before?: ReactNode; children?: ReactNode }) {
  return <span>{before && <>{before} </>}<span className="font-semibold text-ink tabular-nums">{value}</span>{children && <> {children}</>}</span>;
}

/** One task to start from: an icon, what it asks for, and what comes back. */
export function TaskStarter({ icon, title, result, className, ...props }: { icon: string; title: string; result: string } & ComponentProps<typeof Button>) {
  return <Button type="button" variant="ghost"
    className={cn('group flex h-auto w-full min-w-0 items-center justify-start gap-3 rounded-card px-3 py-2 text-left font-normal whitespace-normal hover:bg-subtle', className)}
    {...props}>
    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-2 transition-colors duration-fast group-hover:text-ink"><Icon name={icon} /></span>
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate text-sm font-medium text-ink">{title}</span>
      <span className="line-clamp-2 whitespace-normal break-words text-sm text-ink-2" title={result}>{result}</span>
    </span>
    <Icon name="action/arrow-right" className="text-ink-3 opacity-0 transition-opacity duration-fast group-hover:opacity-100" />
  </Button>;
}

/** A notice in the conversation column: no model configured, a run that cannot start. */
export function ChatNotice({ tone = 'attention', children }: { tone?: 'attention' | 'error'; children: ReactNode }) {
  return <div role="alert" className={cn('flex items-start gap-2 rounded-lg px-3 py-2 text-sm text-ink', tone === 'error' ? 'bg-error-fill' : 'bg-attention-fill')}>
    <Icon name={tone === 'error' ? 'status/error' : 'status/warning'} className={cn('mt-1', tone === 'error' ? 'text-error' : 'text-attention')} />
    <div className="min-w-0">{children}</div>
  </div>;
}
