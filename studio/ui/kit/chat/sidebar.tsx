// The conversation list of Agent mode: a new conversation, a search, and the conversations grouped by when they were last
// used (今天, 昨天, 近 7 天, 更早). Parts take any props, so assistant-ui's list primitives can render them.
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { Children, type ComponentProps, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { cn } from '@/lib/utils';
import { Icon, Spinner } from '../icon';

export function ChatSidebar({ header, children, className }: { header: ReactNode; children: ReactNode; className?: string }) {
  return <nav aria-label="对话" className={cn('flex h-full min-h-0 flex-col', className)}>
    <div className="flex flex-col gap-2 px-3 pt-1 pb-3">{header}</div>
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pb-4">{children}</div>
  </nav>;
}

export function NewChatButton(props: ComponentProps<typeof Button>) {
  return <Button variant="outline" className="h-9 w-full justify-start rounded-field border-line bg-surface" {...props}>
    <Icon name="action/add" data-icon="inline-start" />新对话
  </Button>;
}

export function ChatSearch({ className, ...props }: ComponentProps<'input'>) {
  return <InputGroup className={cn('h-9 rounded-field border-line bg-surface', className)}>
    <InputGroupAddon><Icon name="action/search" /></InputGroupAddon>
    <InputGroupInput type="search" placeholder="搜索对话" aria-label="搜索对话" {...props} />
  </InputGroup>;
}

export function ChatGroup({ label, children }: { label: string; children: ReactNode }) {
  return <section className="flex flex-col gap-1" aria-label={label}>
    <h2 className="m-0 px-3 py-1 text-xs font-medium text-ink-2">{label}</h2>
    <ul className="m-0 flex list-none flex-col gap-1 p-0">{Children.map(children, child => <li className="list-none">{child}</li>)}</ul>
  </section>;
}

/** No conversation yet: where they will appear. */
export const ChatListEmpty = () => <p className="m-0 px-3 py-2 text-sm text-ink-2">还没有对话。交办第一件事后，它会出现在这里。</p>;

/** One conversation: a button, or a link through `render`; its two-line title and last-used time distinguish the history. */
export function ChatItem({ title, updatedLabel, active, running, className, render, ...props }: { title: string; updatedLabel?: string; active?: boolean; running?: boolean } & useRender.ComponentProps<'button'>) {
  return useRender({
    defaultTagName: 'button',
    render,
    props: mergeProps<'button'>({
      type: render ? undefined : 'button',
      title,
      'aria-current': active ? 'page' : undefined,
      className: cn('flex min-h-12 w-full min-w-0 items-center gap-2 rounded-nav px-3 py-2 text-left text-sm text-ink no-underline transition-colors duration-fast outline-none hover:bg-hover focus-visible:ring-3 focus-visible:ring-ring aria-[current=page]:bg-copper-fill aria-[current=page]:font-medium', className),
      children: <>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="line-clamp-2 break-words text-sm leading-5" title={title}>{title}</span>
          {updatedLabel && <span className="text-xs text-ink-3">{updatedLabel}</span>}
        </span>
        {running && <Spinner className="shrink-0 text-ink-2" />}
      </>,
    }, props),
  });
}
