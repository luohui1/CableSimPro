import { formatNumber } from '@/lib/format';
import { DataTable } from './data-table';
import { Progress } from './ui/progress';

export type BreakdownItem = { id: string; label: string; value: number | null; note?: string | null };

export function StudyBreakdownTable({ label, items, unit, digits }: {
  label: string; items: BreakdownItem[]; unit: string; digits: number;
}) {
  const subtotal = items.reduce((sum, item) => sum + (item.value ?? 0), 0);
  return <DataTable label={label} groups={[{ id: label, label, rows: items }]}
    showGroups={false} rowLabel={item => item.label} columns={[
      { id: 'name', label: '分项', wrap: true, render: item => item.label },
      { id: 'value', label: '数值', unit, numeric: true,
        render: item => item.value === null ? '未输出' : formatNumber(item.value, digits) },
      { id: 'share', label: '占已知分项', render: item => {
        if (item.value === null || subtotal <= 0) return '—';
        const share = item.value * 100 / subtotal;
        const caption = formatNumber(share, 1) + '%';
        return <Progress value={Math.max(0, Math.min(100, share))} aria-label={item.label + '占比'}
          aria-valuetext={caption} title={[caption, item.note].filter(Boolean).join(' · ')} />;
      } },
    ]} />;
}
