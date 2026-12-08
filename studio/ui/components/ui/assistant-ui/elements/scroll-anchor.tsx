import { ThreadPrimitive } from '@assistant-ui/react';
import { ArrowDownIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function ScrollAnchor() {
  return <ThreadPrimitive.ScrollToBottom render={<Button variant="outline" size="sm" className="self-end disabled:hidden" data-slot="scroll-anchor" />}>
    <ArrowDownIcon />回到最新
  </ThreadPrimitive.ScrollToBottom>;
}
