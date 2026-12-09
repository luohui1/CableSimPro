import { ThreadPrimitive } from '@assistant-ui/react';
import { ArrowDownIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function ScrollAnchor() {
  return <ThreadPrimitive.ScrollToBottom render={<Button variant="outline" size="icon-sm" aria-label="回到最新" title="回到最新" className="absolute right-6 bottom-full z-10 mb-2 disabled:hidden" data-slot="scroll-anchor" />}>
    <ArrowDownIcon />
  </ThreadPrimitive.ScrollToBottom>;
}
