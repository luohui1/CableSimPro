import { ActionBarPrimitive, AuiIf } from '@assistant-ui/react';
import { CheckIcon, CopyIcon, RefreshCwIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function MessageActions({ canResend }: { canResend: boolean }) {
  return <ActionBarPrimitive.Root data-slot="message-actions" hideWhenRunning autohide="not-last">
    <ActionBarPrimitive.Copy render={<Button size="sm" variant="ghost" aria-label="复制回答" />}>
      <AuiIf condition={state => state.message.isCopied}><CheckIcon /></AuiIf>
      <AuiIf condition={state => !state.message.isCopied}><CopyIcon /></AuiIf>
    </ActionBarPrimitive.Copy>
    {canResend && <ActionBarPrimitive.Reload render={<Button size="sm" variant="ghost" />}>
      <RefreshCwIcon />重新发送此问题
    </ActionBarPrimitive.Reload>}
  </ActionBarPrimitive.Root>;
}
