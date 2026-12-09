import type { ReactNode } from 'react';
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from './ui/breadcrumb';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { FieldGroup } from './ui/field';
import { Item, ItemActions, ItemContent } from './ui/item';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from './ui/sheet';
import { cn } from '@/lib/cn';
import './workbench-page.css';

// shadcn dashboard-01 SiteHeader + sidebar-07 SidebarInset. Navigation is supplied by ShellLayout.
export function WorkbenchPage({ title, path, status, actions, children, detail, detailTitle, closeDetail }: {
  title: string; path?: ReactNode; status?: ReactNode; actions?: ReactNode; children: ReactNode;
  detail?: ReactNode; detailTitle?: string; closeDetail?: () => void;
}) {
  return <main data-slot="sidebar-inset" className="wb-inset relative flex min-w-0 flex-1 flex-col bg-background">
    <Item asChild className="wb-site-header"><header>
      <ItemContent><Breadcrumb aria-label="当前位置"><BreadcrumbList>
        {path && <><BreadcrumbItem>{path}</BreadcrumbItem><BreadcrumbSeparator /></>}
        <BreadcrumbItem><h1><BreadcrumbPage>{title}</BreadcrumbPage></h1></BreadcrumbItem>
      </BreadcrumbList></Breadcrumb></ItemContent>
      {status}{actions && <ItemActions>{actions}</ItemActions>}
    </header></Item>
    <FieldGroup className="wb-page @container/main">{children}</FieldGroup>
    {detail && closeDetail && <Sheet open onOpenChange={open => { if (!open) closeDetail(); }}>
      <SheetContent aria-describedby={undefined} className="wb-detail sm:max-w-xl">
        <SheetHeader><SheetTitle>{detailTitle || '详情'}</SheetTitle></SheetHeader>{detail}
      </SheetContent>
    </Sheet>}
  </main>;
}

// The dashboard-01 DataTable region uses the host's shadcn DataTable or EngineeringGrid.
export function DirectoryCard({ label, toolbar, children, footer }: {
  label: string; toolbar?: ReactNode; children: ReactNode; footer?: ReactNode;
}) {
  return <Card className="wb-directory" aria-label={label}>
    {toolbar && <CardHeader className="wb-controls">{toolbar}</CardHeader>}
    <CardContent className={cn('min-w-0', !toolbar && 'pt-4')}>{children}</CardContent>
    {footer}
  </Card>;
}

// dashboard-01 SectionCards bound to the selected verified run.
export function SectionCards({ items }: { items: { id: string; label: string; value: string; unit: string }[] }) {
  return <FieldGroup aria-label="选中研究的保存结论" className="wb-metrics">{items.map(item =>
    <Card key={item.id} className="@container/card"><CardHeader>
      <CardDescription>{item.label}</CardDescription>
      <CardTitle className="wb-value tabular-nums">{item.value} <small>{item.unit}</small></CardTitle>
    </CardHeader></Card>)}</FieldGroup>;
}
