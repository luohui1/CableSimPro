import { ThreadPrimitive } from '@assistant-ui/react';
import type { ComponentType, ReactNode } from 'react';
import { CardFooter } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ThreadColumn, threadViewportClass } from '@/kit/chat/messages';

/** The registry Thread root, viewport, message and composer slots, bound to the loaded 8100 session. */
export function Thread({ welcome, pinned, failure, message: Message, beforeMessages, footer, compact }: {
  welcome?: ReactNode;
  pinned?: ReactNode;
  failure?: ReactNode;
  message: ComponentType;
  beforeMessages?: ReactNode;
  footer: ReactNode;
  compact: boolean;
}) {
  return <ThreadPrimitive.Root className="aui-thread-root flex min-h-0 min-w-0 flex-1 flex-col">
    {pinned}
    {welcome ? <ThreadPrimitive.Viewport className="flex min-h-0 flex-1 flex-col justify-center overflow-auto">{welcome}</ThreadPrimitive.Viewport>
      : failure ? <ScrollArea className="min-h-0 flex-1">{failure}</ScrollArea>
      : <ThreadPrimitive.Viewport data-slot="aui_thread-viewport" turnAnchor="bottom"
          scrollToBottomOnInitialize={false} scrollToBottomOnThreadSwitch={false} className={threadViewportClass}>
          <ThreadColumn className={compact ? 'max-w-3xl px-3 pb-6' : 'max-w-3xl pb-6'}>
            {beforeMessages}
            <ThreadPrimitive.Messages>{() => <Message />}</ThreadPrimitive.Messages>
          </ThreadColumn>
        </ThreadPrimitive.Viewport>}
    {footer && <CardFooter className="shrink-0 rounded-none bg-surface py-3">
      <ThreadColumn className={compact ? 'relative max-w-3xl gap-3 px-3' : 'relative max-w-3xl gap-3'}>{footer}</ThreadColumn>
    </CardFooter>}
  </ThreadPrimitive.Root>;
}
