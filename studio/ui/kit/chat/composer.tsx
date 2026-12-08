// The composer: one field that floats above the conversation (the only shadow on the page), attachments above the text, attach on
// the left, send or stop on the right with their verb written out. The field itself is the shared InputGroup in its `composer`
// variant, so the surface, the focus ring and the drop state come from one place; the text inside it is InputGroupTextarea in the
// same variant, reached through ComposerPrimitive.Input's own composition so the DOM holds a single text area. Every part takes any
// props, so assistant-ui's ComposerPrimitive can render them (render={<ComposerSend />}).
import type { ComponentProps, ReactNode } from 'react';
import { Attachment, AttachmentAction, AttachmentActions, AttachmentContent, AttachmentDescription, AttachmentMedia, AttachmentTitle } from '@/components/ui/attachment';
import { Button } from '@/components/ui/button';
import { InputGroup } from '@/components/ui/input-group';
import { cn } from '@/lib/utils';
import { Icon, Spinner } from '../icon';

/**
 * The conversation's input surface: the shared composer field, and the drop target of the thread. The drop zone hands its drag
 * state to it as `data-dragging`; the field's own `dragging` prop draws it, and frozen callers may pass it directly.
 */
export function ComposerFrame({ dragging, 'data-dragging': dropped, className, ...props }:
  { dragging?: boolean; 'data-dragging'?: string } & ComponentProps<'div'>) {
  return <InputGroup variant="composer" dragging={dragging ?? dropped === 'true'} className={cn('shadow-composer', className)} {...props} />;
}

export const composerInputClass = 'max-h-48 min-h-12 w-full resize-none bg-transparent px-3 pt-2 text-prose text-ink outline-none placeholder:text-ink-3';

/** A plain text area, for the gallery's static examples; a live composer puts InputGroupTextarea in ComposerFrame instead. */
export function ComposerInput({ className, ...props }: ComponentProps<'textarea'>) {
  return <textarea rows={1} aria-label="给 Agent 的消息" className={cn(composerInputClass, className)} {...props} />;
}

export function ComposerBar({ start, end }: { start?: ReactNode; end?: ReactNode }) {
  return <div className="flex items-center justify-between gap-2">
    <div className="flex items-center gap-1">{start}</div>
    <div className="flex items-center gap-2">{end}</div>
  </div>;
}

export function ComposerAttach(props: ComponentProps<typeof Button>) {
  return <Button variant="ghost" size="sm" aria-label="附上结构表" title="附上 CSV / XLSX 结构表；每条消息最多 4 份、合计 1 MiB" {...props}>
    <Icon name="agent/attach" data-icon="inline-start" />附上结构表
  </Button>;
}

export function ComposerSend(props: ComponentProps<typeof Button>) {
  return <Button variant={props.disabled ? 'secondary' : 'default'} size="sm" aria-label="发送" title="发送；任务进行中发送会在当前一步做完后插话" {...props}>
    <Icon name="action/arrow-up" data-icon="inline-start" />发送
  </Button>;
}

/** Stopping keeps what is already written and saved; what was still queued behind the current step is dropped. */
export function ComposerStop(props: ComponentProps<typeof Button>) {
  return <Button variant="outline" size="sm" aria-label="停止" title="停止：保留已经写出的回答和保存记录，清空尚未处理的排队消息" {...props}>
    <Icon name="run/stop" className="size-3.5 fill-current" data-icon="inline-start" />停止
  </Button>;
}

/** A structure table attached to a message: uploading, ready, or refused (wrong type, too large). */
export function FileChip({ name, detail, state = 'done', onRemove }: { name: string; detail?: string; state?: 'uploading' | 'done' | 'error'; onRemove?: () => void }) {
  return <Attachment state={state} size="sm" className="max-w-64 bg-surface">
    <AttachmentMedia>{state === 'uploading' ? <Spinner /> : <Icon name={state === 'error' ? 'status/error' : 'result/table'} />}</AttachmentMedia>
    <AttachmentContent>
      <AttachmentTitle>{name}</AttachmentTitle>
      {detail && <AttachmentDescription>{detail}</AttachmentDescription>}
    </AttachmentContent>
    {onRemove && <AttachmentActions><AttachmentAction aria-label={`移除 ${name}`} onClick={onRemove}><Icon name="action/close" /></AttachmentAction></AttachmentActions>}
  </Attachment>;
}
