import type { ReactNode } from 'react';
export function Toolbar({ children, label = '结果工具栏', className = '' }: { children: ReactNode; label?: string; className?: string }) {
  return <div className={['toolbar', className].filter(Boolean).join(' ')} role="group" aria-label={label}>{children}</div>;
}
