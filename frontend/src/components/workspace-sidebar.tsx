import { useId, type ComponentProps, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { Icon } from './icon';
import { StatusMark, type StatusKind } from './status-mark';
import { Button } from './ui/button';
import { Tooltip } from './ui/tooltip';

export type WorkspaceSidebarStatusKind = StatusKind | 'stale' | 'idle';

export function WorkspaceSidebarStatus({ kind, label, reason }: { kind: WorkspaceSidebarStatusKind; label?: string; reason?: string }) {
  const stale = kind === 'stale' || kind === 'historical';
  const idle = kind === 'idle' || kind === 'unknown';
  const statusKind: StatusKind = stale ? 'historical' : idle ? 'unknown' : kind as StatusKind;
  const statusLabel = stale ? '已过期' : idle ? '未运行' : kind === 'current' ? '当前' : label;
  const mark = <span className={`workspace-sidebar-status-mark workspace-sidebar-status-${stale ? 'stale' : idle ? 'idle' : kind}`} title={reason} aria-label={statusLabel}>
    <StatusMark kind={statusKind} label={statusLabel} />
  </span>;
  return reason ? <Tooltip content={reason}>{mark}</Tooltip> : mark;
}

type WorkspaceSidebarRowProps = Omit<ComponentProps<typeof Button>, 'size' | 'variant'> & {
  noStatus?: boolean;
  twoLine?: boolean;
};

export function WorkspaceSidebarRow({ className, children, asChild, type, noStatus, twoLine, ...props }: WorkspaceSidebarRowProps) {
  return <Button {...props} asChild={asChild} type={asChild ? undefined : type || 'button'} size="compact" variant="ghost" className={cn('workspace-sidebar-row', noStatus && 'workspace-sidebar-row-no-status', twoLine && 'workspace-sidebar-row-two-line', className)}>{children}</Button>;
}

export function WorkspaceSidebarRowContent({ icon, title, subtitle, status }: { icon?: string; title: string; subtitle?: string; status?: ReactNode }) {
  const hasStatus = status !== undefined && status !== null && status !== false;
  return <>
    {icon ? <Icon name={icon} className="workspace-sidebar-row-icon" /> : <span className="workspace-sidebar-row-icon-placeholder" aria-hidden="true" />}
    <b className="workspace-sidebar-row-title" title={title}>{title}</b>
    {hasStatus && <span className="workspace-sidebar-row-status">{status}</span>}
    {subtitle && <span className="workspace-sidebar-row-subtitle" title={subtitle}>{subtitle}</span>}
  </>;
}

export function WorkspaceSidebarGroup({ title, count, children, expanded, onToggle, action }: {
  title: string;
  count?: number;
  children: ReactNode;
  expanded?: boolean;
  onToggle?: () => void;
  action?: { label: string; onClick: () => void };
}) {
  const contentId = useId();
  const isExpanded = expanded ?? true;
  return <section className="workspace-sidebar-group" aria-label={title}>
    <div className="workspace-sidebar-group-header">
      <span className="workspace-sidebar-group-icon-placeholder" aria-hidden="true" />
      <h3 className="workspace-sidebar-group-heading" title={title}>
        {onToggle
          ? <button type="button" className="workspace-sidebar-group-toggle" aria-expanded={isExpanded} aria-controls={contentId} aria-label={`${isExpanded ? '收起' : '展开'}${title}`} onClick={onToggle}>{title}</button>
          : <span>{title}</span>}
        {count !== undefined && count > 0 && <span className="workspace-sidebar-group-count">{count}</span>}
      </h3>
      <span className="workspace-sidebar-group-action">
        {action && <Tooltip content={action.label}><Button type="button" size="compact" variant="ghost" className="workspace-sidebar-group-add" aria-label={action.label} onClick={action.onClick}><Icon name="action/add" /></Button></Tooltip>}
      </span>
    </div>
    <div id={contentId} className="workspace-sidebar-items">{children}</div>
  </section>;
}
